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
//! A peer over its frame rate, or with too many frames unfinished
//! ([`super::rate`]), has its streams dropped unread, before any of these.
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
use iroh::endpoint::{Connection, RecvStream, SendStream, presets};
use iroh::{Endpoint, EndpointAddr, PublicKey, RelayMode};
use tokio::task::JoinHandle;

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

/// A frame being read, counted against its peer until this is dropped.
struct Reading {
    federation: Arc<Federation>,
    peer: String,
}

impl Drop for Reading {
    fn drop(&mut self) {
        self.federation
            .rate
            .lock()
            .expect("rate lock")
            .read(&self.peer);
    }
}

/// One peer's cached connection, locked while it is dialed.
type PeerSlot = Arc<tokio::sync::Mutex<Option<Connection>>>;

/// This machine's iroh endpoint and the state its checks keep.
pub struct Federation {
    endpoint: Endpoint,
    machine: Arc<Machine>,
    seen: Mutex<Seen>,
    /// Frames each peer may still send. Asked for every stream a peer opens,
    /// not for the reply to a request this machine sent.
    rate: Mutex<FrameRate>,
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
            rate: Mutex::new(FrameRate::default()),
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
        *self.rate.lock().expect("rate lock") = rate;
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
                        continue;
                    }
                };
                let Some(incoming) = incoming else { break };
                let me = me.clone();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let conn = match incoming.await {
                        Ok(conn) => conn,
                        Err(e) => {
                            tracing::debug!(error = %e, "an incoming iroh connection failed");
                            return;
                        }
                    };
                    me.serve_connection(conn, handler).await;
                });
            }
        })
    }

    async fn serve_connection(self: Arc<Self>, conn: Connection, handler: Arc<dyn Handler>) {
        let remote = key_id_of(&conn.remote_id());
        loop {
            tokio::select! {
                bi = conn.accept_bi() => match bi {
                    Ok((send, recv)) => {
                        // Dropping both ends the stream with no reply.
                        let Some(reading) = self.allow(&remote) else {
                            continue;
                        };
                        tokio::spawn(self.clone().on_request(reading, send, recv, handler.clone()));
                    }
                    Err(_) => break,
                },
                uni = conn.accept_uni() => match uni {
                    Ok(recv) => {
                        let Some(reading) = self.allow(&remote) else {
                            continue;
                        };
                        tokio::spawn(self.clone().on_event(reading, recv, handler.clone()));
                    }
                    Err(_) => break,
                },
            }
        }
    }

    /// Admit another frame from `remote`, or `None` to drop it.
    fn allow(self: &Arc<Self>, remote: &str) -> Option<Reading> {
        let ok = self
            .rate
            .lock()
            .expect("rate lock")
            .allow(remote, Instant::now());
        if !ok {
            tracing::debug!(%remote, "dropped a frame: the peer is over its frame limits");
            return None;
        }
        Some(Reading {
            federation: self.clone(),
            peer: remote.to_owned(),
        })
    }

    /// Read an admitted frame to its end. `None` when the stream fails, is
    /// too long, or is not finished in the time its sender would wait.
    async fn read(&self, recv: &mut RecvStream, _reading: Reading) -> Option<Vec<u8>> {
        tokio::time::timeout(self.timeout, recv.read_to_end(READ_LIMIT))
            .await
            .ok()?
            .ok()
    }

    /// Forget what is kept for peers that went quiet.
    fn sweep(&self) {
        self.rate.lock().expect("rate lock").sweep(Instant::now());
        self.seen.lock().expect("seen lock").expire(crate::now_ms());
    }

    /// Checks 1 to 6 on a frame `remote` sent on a stream it opened.
    fn check(&self, bytes: &[u8], remote: &str) -> Result<Frame, String> {
        self.check_with(bytes, remote, Seen::insert)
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
        reading: Reading,
        mut send: SendStream,
        mut recv: RecvStream,
        handler: Arc<dyn Handler>,
    ) {
        let reply = async {
            let remote = reading.peer.clone();
            let bytes = self.read(&mut recv, reading).await?;
            let frame = match self.check(&bytes, &remote) {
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
            let body = handler.request(frame).await?;
            let id = ulid::Ulid::new().to_string();
            // Full path: the local `frame` is the request being answered.
            let unsigned =
                caravanserai_core::federation::frame(kind, self.key_id(), &to, &board, &id, body);
            Some(self.machine.signer().sign(unsigned))
        }
        .await;
        if let Some(text) = reply {
            let _ = send.write_all(text.as_bytes()).await;
        }
        // An empty finish is "no reply".
        let _ = send.finish();
        let _ = send.stopped().await;
    }

    async fn on_event(
        self: Arc<Self>,
        reading: Reading,
        mut recv: RecvStream,
        handler: Arc<dyn Handler>,
    ) {
        let remote = reading.peer.clone();
        let Some(bytes) = self.read(&mut recv, reading).await else {
            return;
        };
        match self.check(&bytes, &remote) {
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
        let home_query =
            kind == FrameType::Query && body_str(&body, "tool") == Some(QueryTool::Home.as_str());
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
            verify_reply(&reply, board_key, home_query)
                .map_err(|d| RequestError::Dropped(d.to_string()))?;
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
