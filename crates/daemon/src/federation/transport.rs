//! The iroh endpoint: frames in and out (spec/v1.md section 12.5).
//!
//! A `forward` or `query` travels on its own bidirectional QUIC stream:
//! the sender writes the signed frame and finishes, the receiver writes
//! the signed `result` or `answer` and finishes. A frame that fails a check
//! gets no reply: the receiver finishes the stream empty, and the sender
//! reads that as no answer, the same as an unreachable home. An `event`
//! travels on a unidirectional stream.
//!
//! Every frame received passes [`check_frame`] (checks 1, 3, 4, 5, the
//! board half of 7, and 9), then check 2 (`from` is the connection's iroh
//! endpoint) and check 6 (`(from, id)` not seen in the last 600 seconds).
//! Before any of these, [`super::admit`] decides whether the connection and
//! the frame are taken at all; a frame over a limit is dropped unread. A
//! frame counts as open until its reply was delivered or given up.
//! A reply also passes check 8 against the request it answers: from the
//! machine asked, `re` naming the request, and a receipt or home record
//! that verifies against the board key.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use caravanserai_core::federation::{
    Frame, FrameType, MAX_FRAME_BYTES, QueryTool, Seen, check_frame, frame, verify_reply,
};
use caravanserai_core::jcs;
use iroh::endpoint::{Connection, Incoming, RecvStream, SendStream, presets};
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayMode};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use super::admit::{Admission, Limits, Stats};
use super::handshakes::{Handshakes, Source};
use super::rate::FrameRate;
use super::{ALPN, Machine, endpoint_of, key_id_of};
use crate::BoxFut;

/// The most bytes read from one stream: [`check_frame`] refuses anything
/// over twice the federation limit before parsing it.
const READ_LIMIT: usize = 2 * MAX_FRAME_BYTES;

/// How long a request waits for its reply, connecting included.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// How often state kept for peers that went quiet is forgotten.
const SWEEP_EVERY: Duration = Duration::from_secs(60);

/// What this machine does with the frames it receives.
pub trait Handler: Send + Sync {
    /// A checked `forward` or `query`. The reply body, or `None` to send
    /// none (a frame that fails check 7 is dropped).
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>>;
    /// A checked `event`.
    fn event(&self, frame: Frame) -> BoxFut<'_, ()>;
    /// Called about once a minute, to forget what has expired.
    fn sweep(&self) {}
}

/// Why a request got no reply this machine accepts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RequestError {
    /// The home could not be reached, did not answer in time, or sent an
    /// empty answer: it dropped the frame, and does not say why.
    Unreachable(String),
    /// A reply came but failed a check; it is ignored.
    Dropped(String),
}

impl std::fmt::Display for RequestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            RequestError::Unreachable(e) => write!(f, "unreachable: {e}"),
            RequestError::Dropped(e) => write!(f, "reply dropped: {e}"),
        }
    }
}

/// How to bind the endpoint.
#[derive(Debug, Clone, Copy)]
pub struct BindOptions {
    /// Use iroh's public relays and address lookup, so machines behind NAT
    /// find each other. Off in tests, which dial direct addresses.
    pub relay: bool,
}

impl Default for BindOptions {
    fn default() -> Self {
        BindOptions { relay: true }
    }
}

/// An accepted connection, counted until this is dropped.
struct Accepted {
    federation: Arc<Federation>,
    id: u64,
    machine: String,
    evict: Arc<Notify>,
}

impl Drop for Accepted {
    fn drop(&mut self) {
        self.federation.admission().disconnect(self.id);
    }
}

/// An admitted frame, counted until this is dropped: when its reply was
/// delivered or given up, or at any earlier end.
struct Admitted {
    federation: Arc<Federation>,
    conn: u64,
    machine: String,
    known: bool,
}

impl Admitted {
    /// How long the machine may take to send the frame, or to take the
    /// reply. Asked again for the reply: the machine may be known by then.
    fn timeout(&self) -> Duration {
        let admission = self.federation.admission();
        if self.known || admission.is_known(&self.machine, Instant::now()) {
            self.federation.timeout
        } else {
            self.federation
                .timeout
                .min(admission.limits().unknown_frame_timeout)
        }
    }
}

impl Drop for Admitted {
    fn drop(&mut self) {
        self.federation
            .admission()
            .done(self.conn, &self.machine, self.known, Instant::now());
    }
}

/// One peer's cached connection, locked while it is dialed.
type PeerSlot = Arc<tokio::sync::Mutex<Option<Connection>>>;

/// This machine's iroh endpoint and the state its checks keep.
pub struct Federation {
    endpoint: Endpoint,
    machine: Arc<Machine>,
    seen: Mutex<Seen>,
    /// What peers may still open here: connections to this machine and the
    /// streams on them, not the reply to a request this machine sent.
    admission: Mutex<Admission>,
    handshakes: Mutex<Handshakes>,
    /// Open connections by remote endpoint, reused across requests. The
    /// map's lock is held only to find a peer's slot; a dial holds that
    /// peer's slot alone, so a slow or unreachable machine delays no other.
    conns: Mutex<HashMap<PublicKey, PeerSlot>>,
    /// Addresses learned out of band (tests, a configured dial address).
    addrs: Mutex<HashMap<PublicKey, EndpointAddr>>,
    timeout: Duration,
}

impl std::fmt::Debug for Federation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Federation")
            .field("key_id", &self.machine.key_id())
            .finish_non_exhaustive()
    }
}

impl Federation {
    /// Bind the endpoint with the machine key, accepting `caravanserai/1`.
    pub async fn bind(machine: Arc<Machine>, options: BindOptions) -> Result<Arc<Self>, String> {
        let builder = if options.relay {
            Endpoint::builder(presets::N0)
        } else {
            Endpoint::builder(presets::Minimal).relay_mode(RelayMode::Disabled)
        };
        let endpoint = builder
            .secret_key(machine.iroh_secret())
            .alpns(vec![ALPN.to_vec()])
            .bind()
            .await
            .map_err(|e| format!("cannot bind the iroh endpoint: {e}"))?;
        Ok(Arc::new(Federation {
            endpoint,
            machine,
            seen: Mutex::new(Seen::new()),
            admission: Mutex::new(Admission::new(Limits::default())),
            handshakes: Mutex::new(Handshakes::default()),
            conns: Mutex::new(HashMap::new()),
            addrs: Mutex::new(HashMap::new()),
            timeout: REQUEST_TIMEOUT,
        }))
    }

    /// A shorter reply timeout, for tests.
    pub fn with_timeout(self: Arc<Self>, timeout: Duration) -> Arc<Self> {
        match Arc::try_unwrap(self) {
            Ok(mut f) => {
                f.timeout = timeout;
                Arc::new(f)
            }
            Err(shared) => shared,
        }
    }

    /// Another frame rate per peer, for tests.
    #[doc(hidden)]
    pub fn set_frame_rate(&self, rate: FrameRate) {
        self.admission().set_rate(rate);
    }

    /// Other limits, for tests. Set them before [`Federation::serve`].
    #[doc(hidden)]
    pub fn set_limits(&self, limits: Limits) {
        *self.admission() = Admission::new(limits);
    }

    /// What is open now, for tests.
    #[doc(hidden)]
    pub fn stats(&self) -> Stats {
        self.admission().stats()
    }

    /// The handshakes in progress, for tests.
    #[doc(hidden)]
    pub fn handshakes(&self) -> usize {
        self.handshakes.lock().expect("handshakes lock").count()
    }

    fn admission(&self) -> std::sync::MutexGuard<'_, Admission> {
        self.admission.lock().expect("admission lock")
    }

    /// Another replay table, for tests.
    #[doc(hidden)]
    pub fn set_seen(&self, seen: Seen) {
        *self.seen.lock().expect("seen lock") = seen;
    }

    /// This machine's `key_id`.
    pub fn key_id(&self) -> &str {
        self.machine.key_id()
    }

    /// This endpoint's address, for a peer that cannot look it up.
    pub fn addr(&self) -> EndpointAddr {
        self.endpoint.addr()
    }

    /// Dial `addr` for its endpoint from now on.
    pub fn learn(&self, addr: EndpointAddr) {
        self.addrs.lock().expect("addrs lock").insert(addr.id, addr);
    }

    /// Accept frames until the endpoint closes, handing them to `handler`.
    pub fn serve(self: &Arc<Self>, handler: Arc<dyn Handler>) -> JoinHandle<()> {
        let me = self.clone();
        tokio::spawn(async move {
            let mut sweep = tokio::time::interval(SWEEP_EVERY);
            loop {
                let incoming = tokio::select! {
                    incoming = me.endpoint.accept() => incoming,
                    _ = sweep.tick() => {
                        me.sweep();
                        handler.sweep();
                        continue;
                    }
                };
                let Some(incoming) = incoming else { break };
                me.handshake(incoming, &handler);
            }
        })
    }

    /// Start one handshake, and serve the connection when it is done.
    fn handshake(self: &Arc<Self>, incoming: Incoming, handler: &Arc<dyn Handler>) {
        let (max, unvalidated, timeout) = {
            let admission = self.admission();
            let limits = admission.limits();
            (
                limits.handshakes,
                limits.unvalidated_handshakes,
                limits.handshake_timeout,
            )
        };
        let validated = incoming.remote_addr_validated();
        let source = Source::of(&incoming.remote_addr());
        let mut running = self.handshakes.lock().expect("handshakes lock");
        if !validated && running.count() >= unvalidated {
            // Costs nothing here until the sender comes back with the token.
            let _ = incoming.retry();
            return;
        }
        running.make_room(max, &source);
        let (me, handler) = (self.clone(), handler.clone());
        let task = tokio::spawn(async move {
            match tokio::time::timeout(timeout, incoming.into_future()).await {
                Ok(Ok(conn)) => {
                    tokio::spawn(me.serve_connection(conn, handler));
                }
                Ok(Err(e)) => tracing::debug!(error = %e, "an incoming iroh connection failed"),
                Err(_) => tracing::debug!("an incoming iroh connection took too long"),
            }
        });
        running.push(source, validated, task.abort_handle());
    }

    async fn serve_connection(self: Arc<Self>, conn: Connection, handler: Arc<dyn Handler>) {
        let Some(accepted) = self.accept(&conn) else {
            conn.close(0u32.into(), b"no room");
            return;
        };
        let idle = tokio::time::sleep(Duration::ZERO);
        tokio::pin!(idle);
        loop {
            tokio::select! {
                bi = conn.accept_bi() => match bi {
                    Ok((send, recv)) => {
                        // Dropping both ends the stream with no reply.
                        let Some(admitted) = self.admit(&accepted) else {
                            continue;
                        };
                        tokio::spawn(self.clone().on_request(admitted, send, recv, handler.clone()));
                    }
                    Err(_) => break,
                },
                uni = conn.accept_uni() => match uni {
                    Ok(recv) => {
                        let Some(admitted) = self.admit(&accepted) else {
                            continue;
                        };
                        tokio::spawn(self.clone().on_event(admitted, recv, handler.clone()));
                    }
                    Err(_) => break,
                },
                () = accepted.evict.notified() => break,
                () = &mut idle => {
                    let now = Instant::now();
                    match self.admission().idle(accepted.id, now) {
                        Some(left) => idle.as_mut().reset((now + left).into()),
                        None => break,
                    }
                }
            }
        }
        // The peer dials again when it has something to send.
        conn.close(0u32.into(), b"idle");
    }

    /// Count a new connection, or `None` when there is no room for it.
    fn accept(self: &Arc<Self>, conn: &Connection) -> Option<Accepted> {
        let machine = key_id_of(&conn.remote_id());
        let Some((id, evict)) = self.admission().connect(&machine, Instant::now()) else {
            tracing::debug!(remote = %machine, "refused a connection: too many are open");
            return None;
        };
        Some(Accepted {
            federation: self.clone(),
            id,
            machine,
            evict,
        })
    }

    /// Admit another frame on a connection, or `None` to drop it.
    fn admit(self: &Arc<Self>, on: &Accepted) -> Option<Admitted> {
        let Some(known) = self.admission().admit(on.id, Instant::now()) else {
            tracing::debug!(remote = %on.machine, "dropped a frame: over the frame limits");
            return None;
        };
        Some(Admitted {
            federation: self.clone(),
            conn: on.id,
            machine: on.machine.clone(),
            known,
        })
    }

    /// Read an admitted frame to its end. `None` when the stream fails, is
    /// too long, or is not finished in time.
    async fn read(&self, recv: &mut RecvStream, admitted: &Admitted) -> Option<Vec<u8>> {
        tokio::time::timeout(admitted.timeout(), recv.read_to_end(READ_LIMIT))
            .await
            .ok()?
            .ok()
    }

    /// Forget what is kept for peers that went quiet.
    fn sweep(&self) {
        self.admission().sweep(Instant::now());
        self.seen.lock().expect("seen lock").expire(crate::now_ms());
        // A slot only the map holds, with no open connection in it.
        self.conns.lock().expect("conns lock").retain(|_, slot| {
            Arc::strong_count(slot) > 1
                || slot
                    .try_lock()
                    .is_ok_and(|c| c.as_ref().is_some_and(|c| c.close_reason().is_none()))
        });
    }

    /// Checks 1 to 6 on a frame `remote` sent on a stream it opened.
    fn check(&self, bytes: &[u8], admitted: &Admitted) -> Result<Frame, String> {
        let insert = if admitted.known {
            Seen::insert
        } else {
            Seen::insert_unknown
        };
        self.check_with(bytes, &admitted.machine, insert)
    }

    /// Checks 1 to 6 on what `remote` sent back on a stream opened here.
    fn check_reply(&self, bytes: &[u8], remote: &str) -> Result<Frame, String> {
        self.check_with(bytes, remote, Seen::insert_reply)
    }

    fn check_with(
        &self,
        bytes: &[u8],
        remote: &str,
        insert: fn(&mut Seen, &str, &str, i64) -> bool,
    ) -> Result<Frame, String> {
        let now = crate::now_ms();
        let frame = check_frame(bytes, self.key_id(), now).map_err(|d| d.to_string())?;
        // 2. `from` is the connection's endpoint.
        if frame.from != remote {
            return Err("check 2: from is not the connection's endpoint".into());
        }
        // 6. not seen. Run last, so a frame failing another check never
        // takes an id.
        let mut seen = self.seen.lock().expect("seen lock");
        if !insert(&mut seen, &frame.from, &frame.id, now) {
            return Err(
                "check 6: (from, id) was seen in the last 600 seconds, or the peer's table is full"
                    .into(),
            );
        }
        Ok(frame)
    }

    async fn on_request(
        self: Arc<Self>,
        admitted: Admitted,
        mut send: SendStream,
        mut recv: RecvStream,
        handler: Arc<dyn Handler>,
    ) {
        let Some(text) = self.answer(&admitted, &mut recv, handler).await else {
            // An empty finish is "no reply". Nothing is kept for it here.
            drop(admitted);
            let _ = send.finish();
            return;
        };
        // The frame stays counted until the peer has the reply, so a peer
        // that does not read one cannot make replies pile up here.
        let sent = tokio::time::timeout(admitted.timeout(), async {
            let _ = send.write_all(text.as_bytes()).await;
            let _ = send.finish();
            let _ = send.stopped().await;
        })
        .await;
        if sent.is_err() {
            // Only a reset frees what is still unsent.
            let _ = send.reset(0u32.into());
        }
    }

    /// Read one request, check it and have it answered. `None`: no reply.
    async fn answer(
        &self,
        admitted: &Admitted,
        recv: &mut RecvStream,
        handler: Arc<dyn Handler>,
    ) -> Option<String> {
        let remote = admitted.machine.as_str();
        let bytes = self.read(recv, admitted).await?;
        let frame = match self.check(&bytes, admitted) {
            Ok(f) => f,
            Err(reason) => {
                tracing::debug!(%remote, %reason, "dropped a frame");
                return None;
            }
        };
        let kind = match frame.kind {
            FrameType::Forward => FrameType::Result,
            FrameType::Query => FrameType::Answer,
            other => {
                tracing::debug!(%remote, kind = other.as_str(), "dropped a frame that is not a request");
                return None;
            }
        };
        let (to, board) = (frame.from.clone(), frame.board.clone());
        // Any machine may ask for a home record, so an answer to that says
        // nothing about peer policy.
        let judged = frame.tool() != Some(QueryTool::Home);
        let body = handler.request(frame).await?;
        if judged && is_ok(&body) {
            self.admission().note_known(remote, Instant::now());
        }
        let id = ulid::Ulid::new().to_string();
        // Full path: the local `frame` is the request being answered.
        let unsigned =
            caravanserai_core::federation::frame(kind, self.key_id(), &to, &board, &id, body);
        Some(self.machine.signer().sign(unsigned))
    }

    async fn on_event(
        self: Arc<Self>,
        admitted: Admitted,
        mut recv: RecvStream,
        handler: Arc<dyn Handler>,
    ) {
        let remote = admitted.machine.as_str();
        let Some(bytes) = self.read(&mut recv, &admitted).await else {
            return;
        };
        match self.check(&bytes, &admitted) {
            Ok(frame) if frame.kind == FrameType::Event => handler.event(frame).await,
            Ok(frame) => {
                tracing::debug!(%remote, kind = frame.kind.as_str(), "dropped a frame on an event stream");
            }
            Err(reason) => tracing::debug!(%remote, %reason, "dropped an event frame"),
        }
    }

    /// A connection to `to`, reused if one is open.
    async fn connection(&self, to: PublicKey, fresh: bool) -> Result<Connection, String> {
        let slot = self
            .conns
            .lock()
            .expect("conns lock")
            .entry(to)
            .or_default()
            .clone();
        let mut cached = slot.lock().await;
        if fresh {
            *cached = None;
        } else if let Some(c) = cached.as_ref() {
            if c.close_reason().is_none() {
                return Ok(c.clone());
            }
            *cached = None;
        }
        let addr = self
            .addrs
            .lock()
            .expect("addrs lock")
            .get(&to)
            .cloned()
            .unwrap_or_else(|| EndpointAddr::from(to));
        let conn = self
            .endpoint
            .connect(addr, ALPN)
            .await
            .map_err(|e| format!("cannot connect: {e}"))?;
        *cached = Some(conn.clone());
        Ok(conn)
    }

    /// Send a `forward` or `query` to machine `to` and wait for its checked
    /// reply. `board_key` is the board key from the ticket, for check 8.
    /// A failed stream on a reused connection is tried once more on a new
    /// connection, as a new frame: the home's duplicate check makes a
    /// repeated forward return its first receipt.
    pub async fn request(
        &self,
        to: &str,
        board: &str,
        kind: FrameType,
        body: jcs::Value,
        board_key: &str,
    ) -> Result<Frame, RequestError> {
        let peer = endpoint_of(to)
            .ok_or_else(|| RequestError::Unreachable(format!("{to} is not a machine key_id")))?;
        // What the answer to a query must look like (check 8).
        let asked = match kind {
            FrameType::Query => body_str(&body, "tool").and_then(QueryTool::parse),
            _ => None,
        };
        let expected = match kind {
            FrameType::Forward => FrameType::Result,
            FrameType::Query => FrameType::Answer,
            other => {
                return Err(RequestError::Unreachable(format!(
                    "{} is not a request",
                    other.as_str()
                )));
            }
        };
        let mut last = String::new();
        for attempt in 0..2 {
            let id = ulid::Ulid::new().to_string();
            let unsigned = frame(kind, self.key_id(), to, board, &id, body.clone());
            let text = self.machine.signer().sign(unsigned);
            let exchange = async {
                let conn = self.connection(peer, attempt > 0).await?;
                let (mut send, mut recv) = conn
                    .open_bi()
                    .await
                    .map_err(|e| format!("cannot open a stream: {e}"))?;
                send.write_all(text.as_bytes())
                    .await
                    .map_err(|e| format!("cannot send: {e}"))?;
                send.finish().map_err(|e| format!("cannot send: {e}"))?;
                recv.read_to_end(READ_LIMIT)
                    .await
                    .map_err(|e| format!("no reply: {e}"))
            };
            let bytes = match tokio::time::timeout(self.timeout, exchange).await {
                Err(_) => return Err(RequestError::Unreachable("no reply in time".into())),
                Ok(Err(e)) => {
                    last = e;
                    continue;
                }
                Ok(Ok(bytes)) => bytes,
            };
            if bytes.is_empty() {
                return Err(RequestError::Unreachable(
                    "no answer: the receiver dropped the frame".into(),
                ));
            }
            let reply = self
                .check_reply(&bytes, to)
                .map_err(RequestError::Dropped)?;
            // 8. a reply to this request, verified against the board key.
            if reply.kind != expected || reply.re() != Some(id.as_str()) || reply.board != board {
                return Err(RequestError::Dropped(
                    "check 8: not the reply to this request".into(),
                ));
            }
            verify_reply(&reply, board_key, asked)
                .map_err(|d| RequestError::Dropped(d.to_string()))?;
            // This machine calls it, so its events are wanted: they must not
            // have to share an allowance with machines nobody here knows.
            self.admission().note_known(to, Instant::now());
            return Ok(reply);
        }
        Err(RequestError::Unreachable(last))
    }

    /// Send `text` as it is on one request stream to machine `to`, and
    /// return the reply's bytes unchecked: empty when the receiver dropped
    /// the frame. For tests of the receiver's checks, which need frames
    /// [`Federation::request`] never builds.
    #[doc(hidden)]
    pub async fn exchange_raw(&self, to: &str, text: &[u8]) -> Result<Vec<u8>, String> {
        let peer = endpoint_of(to).ok_or_else(|| format!("{to} is not a machine key_id"))?;
        let exchange = async {
            let conn = self.connection(peer, false).await?;
            let (mut send, mut recv) = conn
                .open_bi()
                .await
                .map_err(|e| format!("cannot open a stream: {e}"))?;
            send.write_all(text)
                .await
                .map_err(|e| format!("cannot send: {e}"))?;
            send.finish().map_err(|e| format!("cannot send: {e}"))?;
            recv.read_to_end(READ_LIMIT)
                .await
                .map_err(|e| format!("no reply: {e}"))
        };
        tokio::time::timeout(self.timeout, exchange)
            .await
            .map_err(|_| "no reply in time".to_owned())?
    }

    /// Send an `event` frame to machine `to`. No reply comes.
    pub async fn event(&self, to: &str, board: &str, body: jcs::Value) -> Result<(), String> {
        let peer = endpoint_of(to).ok_or_else(|| format!("{to} is not a machine key_id"))?;
        let id = ulid::Ulid::new().to_string();
        let text = self.machine.signer().sign(frame(
            FrameType::Event,
            self.key_id(),
            to,
            board,
            &id,
            body,
        ));
        let send = async {
            for attempt in 0..2 {
                let conn = self.connection(peer, attempt > 0).await?;
                let Ok(mut stream) = conn.open_uni().await else {
                    continue;
                };
                if stream.write_all(text.as_bytes()).await.is_err() || stream.finish().is_err() {
                    continue;
                }
                return Ok(());
            }
            Err("cannot open a stream".to_owned())
        };
        tokio::time::timeout(self.timeout, send)
            .await
            .map_err(|_| "timed out".to_owned())?
    }

    /// Close every connection and the endpoint.
    pub async fn close(&self) {
        self.endpoint.close().await;
    }
}

/// Whether a reply body carries an outcome, not an error.
fn is_ok(body: &jcs::Value) -> bool {
    matches!(body, jcs::Value::Object(m) if m.iter().any(|(k, _)| k == "receipt" || k == "result"))
}

fn body_str<'a>(body: &'a jcs::Value, name: &str) -> Option<&'a str> {
    match body {
        jcs::Value::Object(m) => m
            .iter()
            .find(|(k, _)| k == name)
            .and_then(|(_, v)| match v {
                jcs::Value::String(s) => Some(s.as_str()),
                _ => None,
            }),
        _ => None,
    }
}
