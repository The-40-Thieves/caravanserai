//! A loopback MCP proxy for spawned sessions.
//!
//! A session the ACP adapter spawns gets the board's MCP server as an HTTP
//! server at `http://127.0.0.1:<port>/mcp`, with a random bearer secret of
//! its own. The proxy swaps that secret for the agent's board token, read
//! fresh on each request, and forwards the request to the board's home.
//! So:
//!
//! * The board token never reaches the agent process, its config or its
//!   transcript. Ending the session (dropping its [`Registration`]) revokes
//!   the secret.
//! * The daemon sees the agent connect. The proxy marks a registration
//!   connected when the board answers that session's `initialize` with a
//!   success. This is how the ACP adapter confirms the session reached the
//!   board, whatever the agent reports.
//!
//! * The daemon sees the session claim cards. A registration made with a
//!   [`ClaimLog`] reads each claim, made with the board's `claim` tool or
//!   its `send`, and the board's answer. When the answer carries a receipt
//!   that the ticket's board key signed for exactly that claim, the proxy
//!   records a pickup, as `caravanserai-daemon claim` does, before the answer
//!   reaches the session. So the pre-push guard (THE-1928) and stopping a run
//!   whose lease moved on (F-09) cover claims a session makes itself. A refusal,
//!   or an answer that cannot be read or checked, records nothing. A pickup
//!   that cannot be stored, after a few tries, breaks off the answer and
//!   marks the registration unrecorded, on which the ACP adapter ends the
//!   session: nothing would stop it once the lease goes. A claim whose loss
//!   the daemon read before the pickup was recorded is recorded as released,
//!   and ends the session in the same way when it was woken for that card,
//!   unless it holds the card again under a newer claim. A lease that goes, or
//!   is found gone in this way, while the session's next claim of that card is
//!   unanswered ends the session only when nothing comes of that claim
//!   ([`Claiming`]), and at the latest after [`WRITE_WAIT`], however many it
//!   makes.
//!
//! * The receipt of every write the session makes joins the receipts the
//!   daemon has seen for the board (section 8.5). One that contradicts them,
//!   or cannot be stored, is treated as such a pickup is: the session does
//!   not get it as good. So is an answer that ends, or cannot be read on,
//!   with a write in it unanswered.
//!
//! * A write is read and recorded in a task of its own ([`outlive`]), so
//!   that a session that hangs up on its answer does not cut it short.
//!
//! * An `inbox` call with an argument the daemon does not know is refused
//!   here, since the page that came back could be one the daemon refuses.
//!
//! * An inbox page a session reads gets the checks the daemon's own pages
//!   get (section 8.5) before it reaches the session. One that fails, or an
//!   answer that cannot be checked, becomes a JSON-RPC error ([`inbox`]). One
//!   that shows the lease of a card is gone releases the pickup and stops the
//!   agent's run on it first, as the daemon's own reads do.
//!
//! Request and response bodies pass through unchanged otherwise, responses
//! streamed, so Streamable HTTP's SSE answers work. Of an answer's headers
//! the session gets only the ones it needs ([`answer_headers`]), and never a
//! redirect, so no home sends it to a server the proxy does not see. Only
//! POST is served, as the homes are stateless. The proxy reads an
//! answer only while a request in it waits for one (`initialize`, a write),
//! one SSE event or JSON body at a time, and never changes it.
//!
//! A board with an iroh home has no HTTP server to forward to. Its sessions
//! get a local route instead ([`McpProxy::register_local`]): the proxy
//! answers each JSON-RPC message in process with a [`LocalMcp`], which
//! reaches the home over the daemon's own federation link, and checks the
//! inbox pages itself. Such a route holds no token at all. Its answers are
//! JSON.

mod inbox;

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use futures::stream;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderName};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::{TokioIo, TokioTimer};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, mpsc, oneshot, watch};
use tokio::time::Instant;

use super::{StopRun, log_text};
use crate::api::{InboxItem, Receipt};
use crate::config::TokenSource;
use crate::events::Event;
use crate::federation::mcp::LocalMcp;
use crate::http::Clients;
use crate::json;
use crate::pickup::{ClaimCall, RELEASED, WriteCall, claim_calls, claimed, write_calls, written};
use crate::receipts::check_own;
use crate::store::{Pickup, Recorded, Store, StoreError};
use crate::sync::stop_lost_runs;

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type Body = BoxBody<Bytes, BoxError>;

/// The largest request body forwarded.
const BODY_LIMIT: usize = 4 * 1024 * 1024;

/// The most connections open at once. Any user of the machine can connect
/// to the port, and each connection holds a file handle; further ones wait
/// until one ends. Far more than the sessions of one machine use.
const MAX_CONNECTIONS: usize = 256;

/// How long a connection may take to send a whole request header, counted
/// from its start or from the end of the request before. An idle connection
/// is closed too, which MCP clients answer by connecting again.
const HEADER_WAIT: Duration = Duration::from_secs(30);

/// How long the board may take over a request with a write in it, from
/// sending it to the end of its answer. Homes answer in seconds. A session that
/// lost its card waits no longer for its next claims in all.
const WRITE_WAIT: Duration = Duration::from_secs(120);

/// How long a session may leave a piece of the answer to a write untaken
/// before it counts as gone.
const TAKE_WAIT: Duration = Duration::from_secs(30);

/// The most requests with a write in them one session has open at once;
/// further ones wait. They may outlast their connections, so the limit on
/// those does not cover them.
const MAX_WRITES: usize = 16;

/// The waits before each further try of recording a write.
const RECORD_RETRY: [Duration; 3] = [
    Duration::from_millis(100),
    Duration::from_millis(300),
    Duration::from_millis(600),
];

/// Where a session's requests go.
enum Target {
    /// Forwarded to a board's `/mcp` URL with the agent's token.
    Http {
        upstream: String,
        token: TokenSource,
    },
    /// Answered in this process.
    Local(Arc<dyn LocalMcp>),
}

/// Where a route records the claims and other writes its session makes.
#[derive(Clone)]
pub struct ClaimLog {
    pub store: Store,
    /// The board and agent the route is for: a claim counts only on this
    /// board, as this agent.
    pub board: String,
    pub agent: String,
    /// The ticket's board key, which a claim's receipt must verify against.
    pub board_key: String,
}

impl std::fmt::Debug for ClaimLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClaimLog")
            .field("board", &self.board)
            .field("agent", &self.agent)
            .finish_non_exhaustive()
    }
}

/// The session a pickup names when a claim comes before the session's id
/// is known.
const UNKNOWN_SESSION: &str = "acp-session-unknown";

struct Route {
    target: Target,
    connected: watch::Sender<bool>,
    unrecorded: watch::Sender<bool>,
    claims: Option<ClaimLog>,
    /// One permit for each request with a write in it that may be open.
    writes: Arc<Semaphore>,
    /// The ACP session the route serves, once known.
    session: OnceLock<String>,
    /// The card the session was woken for, if it was for one.
    card: OnceLock<String>,
    /// Stops the agent's run on a card whose lease is gone.
    stop: OnceLock<StopRun>,
    claiming: Mutex<Claiming>,
    /// Signalled when no claim is unanswered any more.
    answered: tokio::sync::Notify,
}

/// The claims a session makes of the card it was woken for. The board may have
/// committed one it has not answered yet, so a lease that is gone does not say
/// that the session has lost the card.
#[derive(Default)]
struct Claiming {
    /// How many are unanswered ([`OpenClaim`]).
    open: usize,
    /// The newest one recorded as held, by the `seq` of its receipt.
    held: i64,
    /// The newest one found lost while others were unanswered. The session
    /// ends once all of those are answered, or [`WRITE_WAIT`] after it lost the
    /// card, unless it holds a newer one.
    lost: Option<Lost>,
}

/// A lost claim, by the `seq` of its receipt, and since when the session has
/// not held the card. Losing another claim does not change that, unless it held
/// the card in between.
#[derive(Clone, Copy)]
struct Lost {
    seq: i64,
    since: Instant,
}

/// A claim counted in [`Claiming::open`], until this is dropped: when the board
/// refused it, when its pickup is recorded, or when its answer is given up.
struct OpenClaim(Arc<Route>);

impl OpenClaim {
    /// `None` for a card other than the one the session was woken for, whose
    /// lease its run does not depend on.
    fn of(route: &Arc<Route>, card: &str) -> Option<OpenClaim> {
        if route.card.get().is_none_or(|c| c != card) {
            return None;
        }
        route.claiming().open += 1;
        Some(OpenClaim(route.clone()))
    }
}

impl Drop for OpenClaim {
    fn drop(&mut self) {
        let route = &self.0;
        let ends = {
            let mut c = route.claiming();
            c.open -= 1;
            let ends = c.open == 0 && c.lost.take().is_some_and(|lost| lost.seq >= c.held);
            if ends {
                // Before anyone can see that no claim is open.
                route.unrecorded.send_replace(true);
            }
            if c.open == 0 {
                route.answered.notify_waiters();
            }
            ends
        };
        if ends {
            tracing::warn!(
                board = route.board(),
                card = route.card.get(),
                session = %route.session(),
                "mcp proxy: the session lost the lease on its card, and no other claim of it is unanswered; ending the session"
            );
        }
    }
}

impl Route {
    fn claiming(&self) -> std::sync::MutexGuard<'_, Claiming> {
        self.claiming.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether the session goes on for now although the claim at `seq` of its
    /// card is lost: it holds a newer one, or may when the board answers. If it
    /// then does not, or `wait` passes first, it is ended.
    fn claims_again(self: &Arc<Route>, seq: i64, wait: Duration) -> bool {
        let mut c = self.claiming();
        if seq < c.held {
            return true;
        }
        if c.open == 0 {
            // It holds none now. A session between turns is not ended.
            c.held = 0;
            return false;
        }
        let held = c.held;
        match &mut c.lost {
            Some(lost) if lost.seq >= held => lost.seq = lost.seq.max(seq),
            lost => {
                let since = Instant::now();
                *lost = Some(Lost { seq, since });
                tokio::spawn(self.clone().stop_waiting(since, wait));
            }
        }
        true
    }

    /// End the session `wait` after it lost its card at `since`, unless it has
    /// won the card again by then. Without this a session whose claims overlap
    /// would never run out of unanswered ones.
    async fn stop_waiting(self: Arc<Route>, since: Instant, wait: Duration) {
        tokio::time::sleep_until(since + wait).await;
        // Another wait may have begun since.
        let lost = self.claiming().lost;
        let Some(lost) = lost.filter(|l| l.since == since) else {
            return;
        };
        // A claim whose pickup is stored counts, though `held` may not say so
        // yet. It no longer does when it was lost while the store was asked.
        let holds = holds_again(&self, lost.seq).await;
        let ends = {
            let mut c = self.claiming();
            let now = c.lost.take_if(|l| l.since == since);
            now.is_some_and(|l| l.seq >= c.held && !(holds && l.seq == lost.seq))
        };
        if ends {
            self.unrecorded.send_replace(true);
            tracing::warn!(
                board = self.board(),
                card = self.card.get(),
                session = %self.session(),
                after = ?wait,
                "mcp proxy: the session lost the lease on its card and has not won it back; ending the session"
            );
        }
    }

    fn session(&self) -> &str {
        self.session.get().map_or(UNKNOWN_SESSION, String::as_str)
    }

    /// The board, when the route records the writes on it.
    fn board(&self) -> Option<&str> {
        self.claims.as_ref().map(|log| log.board.as_str())
    }
}

type Routes = Arc<Mutex<HashMap<String, Arc<Route>>>>;

/// The proxy. Dropping it stops the listener and closes every connection.
pub struct McpProxy {
    addr: SocketAddr,
    routes: Routes,
    task: tokio::task::JoinHandle<()>,
}

impl std::fmt::Debug for McpProxy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpProxy")
            .field("addr", &self.addr)
            .finish()
    }
}

impl Drop for McpProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// One session's way in. Dropping it revokes the secret.
pub struct Registration {
    /// The URL to give the agent.
    pub url: String,
    /// The bearer secret to give the agent. Never log it.
    secret: String,
    /// Turns true once the board accepted this session's `initialize`.
    pub connected: watch::Receiver<bool>,
    /// Turns true when a write this session made could not be recorded, or
    /// its receipt contradicts one seen before, or it claimed the card it
    /// was woken for, the lease was gone before that was recorded, and it has
    /// not claimed the card again. Or when the lease went while its next claim
    /// was unanswered, and it did not win the card back within two minutes, or
    /// has no claim left that may.
    pub unrecorded: watch::Receiver<bool>,
    routes: Routes,
    route: Arc<Route>,
}

impl Registration {
    /// Name the session this way in is for: the pickups of the claims it
    /// makes name it. Only the first call counts.
    pub fn set_session(&self, session: &str) {
        let _ = self.route.session.set(session.to_owned());
    }

    /// Name the card the session was woken for: the session ends when it has
    /// lost its claim on that card. Only the first call counts.
    pub fn set_card(&self, card: &str) {
        let _ = self.route.card.set(card.to_owned());
    }

    /// Stop the agent's runs with `stop`, when an inbox page the session
    /// reads shows a lease is gone. Only the first call counts.
    pub fn set_stop(&self, stop: StopRun) {
        let _ = self.route.stop.set(stop);
    }

    /// Whether the session goes on for now although the lease of the claim at
    /// `seq` of its card is gone: it holds the card under a newer claim, or has
    /// made one and waits for the answer. It is ended
    /// ([`Registration::unrecorded`]) if nothing comes of that claim.
    pub fn claims_again(&self, seq: i64) -> bool {
        self.route.claims_again(seq, WRITE_WAIT)
    }

    /// Wait until the board has answered every claim the session made of its
    /// card, or [`WRITE_WAIT`] is over. If the session has lost the card by
    /// then, [`Registration::unrecorded`] is true.
    pub async fn claims_answered(&self) {
        let all = async {
            loop {
                let answered = self.route.answered.notified();
                if self.route.claiming().open == 0 {
                    return;
                }
                answered.await;
            }
        };
        let _ = tokio::time::timeout(WRITE_WAIT, all).await;
    }

    /// Whether the session has lost its card and waits for the answer to a
    /// newer claim of it.
    pub fn waits_for_its_card(&self) -> bool {
        let c = self.route.claiming();
        c.lost.is_some_and(|l| l.seq >= c.held)
    }

    /// The `Authorization` header value for the agent.
    pub fn authorization(&self) -> String {
        format!("Bearer {}", self.secret)
    }

    /// Wait until the board accepted this session's `initialize`, up to
    /// `limit`. True when it did.
    pub async fn wait_connected(&mut self, limit: Duration) -> bool {
        tokio::time::timeout(limit, self.connected.wait_for(|c| *c))
            .await
            .is_ok_and(|r| r.is_ok())
    }
}

impl std::fmt::Debug for Registration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Registration")
            .field("url", &self.url)
            .finish_non_exhaustive()
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.secret);
    }
}

impl McpProxy {
    /// Listen on a free loopback port.
    pub async fn start() -> Result<Arc<McpProxy>, String> {
        McpProxy::listen(MAX_CONNECTIONS, HEADER_WAIT).await
    }

    /// Listen, with at most `max` connections open (one or more) and
    /// `header_wait` for each request's header.
    async fn listen(max: usize, header_wait: Duration) -> Result<Arc<McpProxy>, String> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("mcp proxy: cannot listen on loopback: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("mcp proxy: {e}"))?;
        let clients = Clients::new(|b| {
            b.connect_timeout(Duration::from_secs(10))
                .redirect(reqwest::redirect::Policy::none())
        })
        .map_err(|e| format!("mcp proxy: {e}"))?;
        let routes: Routes = Arc::default();
        let state = (routes.clone(), clients);
        let task = tokio::spawn(async move {
            // The connections belong to this task: aborting it (dropping
            // the proxy) drops the set, which aborts every open connection.
            let mut conns = tokio::task::JoinSet::new();
            loop {
                // Reap finished connections as they end, not only when the
                // next one arrives.
                let accepted = tokio::select! {
                    Some(_) = conns.join_next(), if !conns.is_empty() => continue,
                    accepted = listener.accept(), if conns.len() < max => accepted,
                };
                let stream = match accepted {
                    Ok((stream, _)) => stream,
                    Err(e) => {
                        // Out of file handles, say: wait rather than spin.
                        tracing::warn!(error = %e, "mcp proxy: cannot accept a connection");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let (routes, clients) = state.clone();
                conns.spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        handle(routes.clone(), clients.clone(), req)
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(TokioTimer::new())
                        .header_read_timeout(header_wait)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Ok(Arc::new(McpProxy { addr, routes, task }))
    }

    /// The address it listens on.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// A new way in that forwards to `upstream` (a board's `/mcp` URL) with
    /// the token from `token`. With `claims`, the claims the session makes
    /// are recorded as pickups.
    pub fn register(
        &self,
        upstream: String,
        token: TokenSource,
        claims: Option<ClaimLog>,
    ) -> Result<Registration, String> {
        self.add(Target::Http { upstream, token }, claims)
    }

    /// A new way in that `handler` answers in this process. With `claims`,
    /// the claims the session makes are recorded as pickups.
    pub fn register_local(
        &self,
        handler: Arc<dyn LocalMcp>,
        claims: Option<ClaimLog>,
    ) -> Result<Registration, String> {
        self.add(Target::Local(handler), claims)
    }

    fn add(&self, target: Target, claims: Option<ClaimLog>) -> Result<Registration, String> {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|e| format!("mcp proxy: no randomness: {e}"))?;
        let secret: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let (connected, rx) = watch::channel(false);
        let (unrecorded, unrecorded_rx) = watch::channel(false);
        let route = Arc::new(Route {
            target,
            connected,
            unrecorded,
            claims,
            writes: Arc::new(Semaphore::new(MAX_WRITES)),
            session: OnceLock::new(),
            card: OnceLock::new(),
            stop: OnceLock::new(),
            claiming: Mutex::default(),
            answered: tokio::sync::Notify::new(),
        });
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(secret.clone(), route.clone());
        Ok(Registration {
            url: format!("http://{}/mcp", self.addr),
            secret,
            connected: rx,
            unrecorded: unrecorded_rx,
            routes: self.routes.clone(),
            route,
        })
    }
}

/// Request headers that are about one hop, plus the ones the proxy sets
/// itself.
fn skipped(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "host"
            | "authorization"
            | "connection"
            | "keep-alive"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "proxy-connection"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
            | "content-length"
    )
}

fn copy_headers(from: &HeaderMap, to: &mut HeaderMap) {
    for (name, value) in from {
        if !skipped(name) {
            to.append(name.clone(), value.clone());
        }
    }
}

/// Copy the headers of a home's answer that an MCP client needs: how to read
/// the body, the MCP session and when to try again. The rest stay here. Some
/// would lead the session to another server (`location`, `refresh`, `link`,
/// `alt-svc`, or a `www-authenticate` that names one), and a cookie would go
/// to every server on this host.
fn answer_headers(from: &HeaderMap, to: &mut HeaderMap) {
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_ENCODING,
        header::RETRY_AFTER,
        HeaderName::from_static("mcp-session-id"),
    ] {
        if let Some(value) = from.get(&name) {
            to.insert(name, value.clone());
        }
    }
}

fn plain(status: StatusCode, text: &'static str) -> Response<Body> {
    let mut r = Response::new(
        Full::new(Bytes::from_static(text.as_bytes()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *r.status_mut() = status;
    r.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("text/plain"),
    );
    r
}

/// The id of the `initialize` request in a JSON-RPC value (one message or
/// a batch), if it holds one.
fn initialize_id(v: &serde_json::Value) -> Option<serde_json::Value> {
    let init = |m: &serde_json::Value| {
        (m.get("method").and_then(|x| x.as_str()) == Some("initialize"))
            .then(|| m.get("id").cloned())
            .flatten()
    };
    match v {
        serde_json::Value::Array(batch) => batch.iter().find_map(init),
        m => init(m),
    }
}

/// Whether `a` and `b` are one JSON-RPC id. A home may give back an id
/// written as a float, 9.0, as the integer 9, as JavaScript does. Two
/// integers are never compared as floats, which hold large ones inexactly.
fn same_id(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    a == b || ((a.is_f64() || b.is_f64()) && a.as_f64().is_some() && a.as_f64() == b.as_f64())
}

/// The most of an answer held at once while it is read for the answer to
/// `initialize`: a JSON body, or one SSE event. Past it the proxy stops
/// reading (and the answer still passes through whole).
const SCAN_LIMIT: usize = 256 * 1024;

/// The same while the answer to a write or an `inbox` call is still to come.
/// Past it the answer breaks off. An inbox page stops at 1 MiB of envelopes,
/// and is in the answer twice, once as text.
const HOLD_LIMIT: usize = 16 * 1024 * 1024;

/// The outcome of the answer to the request with `id` in a JSON-RPC value
/// (one message or a batch): `Some(true)` for a result, `Some(false)` for
/// an error, `None` when it is not there.
fn init_outcome(v: &serde_json::Value, id: &serde_json::Value) -> Option<bool> {
    let one = |m: &serde_json::Value| {
        if !m.get("id").is_some_and(|i| same_id(i, id)) {
            return None;
        }
        let err = m.get("error").is_some_and(|e| !e.is_null());
        let ok = m.get("result").is_some_and(|r| !r.is_null());
        (err || ok).then_some(ok && !err)
    };
    match v {
        serde_json::Value::Array(batch) => batch.iter().find_map(one),
        m => one(m),
    }
}

/// A UTF-8 byte order mark.
const BOM: &[u8] = b"\xef\xbb\xbf";

/// Reads an answer as it streams through the proxy, looking at each byte
/// once, and hands out the bytes of each JSON-RPC value in it. An SSE stream is read
/// line by line (CR, LF or CRLF), its `data:` lines joined into one payload
/// per event, and what is read is dropped as it goes; a JSON body is
/// tracked by nesting until its top-level value closes.
/// Without an SSE content type, the first byte that is not white space
/// decides: `{` or `[` starts JSON, anything else an SSE stream.
pub(crate) struct Scan {
    /// `Some(true)` for SSE, `Some(false)` for JSON, `None` until known.
    sse: Option<bool>,
    buf: Vec<u8>,
    /// Bytes of `buf` already looked at.
    pos: usize,
    /// Start of the SSE line in progress, or of the JSON body.
    line: usize,
    /// No SSE line has ended yet.
    first_line: bool,
    /// The last line ended with CR, so an LF right after belongs to it.
    after_cr: bool,
    /// The data of the SSE event in progress.
    data: Option<Vec<u8>>,
    depth: usize,
    in_string: bool,
    escaped: bool,
    /// A JSON body was read to its end: nothing more is coming.
    done: bool,
}

impl Scan {
    pub(crate) fn new(sse: bool) -> Scan {
        Scan {
            sse: sse.then_some(true),
            buf: Vec::new(),
            pos: 0,
            line: 0,
            first_line: true,
            after_cr: false,
            data: None,
            depth: 0,
            in_string: false,
            escaped: false,
            done: false,
        }
    }

    /// How much is held: the JSON body so far, or the SSE event in
    /// progress.
    pub(crate) fn held(&self) -> usize {
        self.buf.len() + self.data.as_ref().map_or(0, Vec::len)
    }

    /// Add a chunk; the bytes of each JSON-RPC value it completes go to
    /// `out`, not parsed yet.
    pub(crate) fn feed(&mut self, chunk: &[u8], out: &mut Vec<Vec<u8>>) {
        if self.done {
            return;
        }
        self.buf.extend_from_slice(chunk);
        while self.pos < self.buf.len() {
            let (i, b) = (self.pos, self.buf[self.pos]);
            self.pos += 1;
            let sse = match self.sse {
                Some(sse) => sse,
                None if b.is_ascii_whitespace() => continue,
                // A UTF-8 BOM is skipped before the first byte decides the
                // kind, so a JSON body that opens with one is still JSON.
                None if b == 0xEF => {
                    let rest = &self.buf[i..];
                    if rest.len() < BOM.len() && BOM.starts_with(rest) {
                        self.pos = i; // wait for the rest of it
                        return;
                    }
                    if rest.starts_with(BOM) {
                        self.pos = i + BOM.len();
                        continue;
                    }
                    self.line = i;
                    *self.sse.insert(true)
                }
                None => {
                    // Leading white space before an untyped SSE stream is
                    // only blank lines: start the first line here.
                    self.line = i;
                    *self.sse.insert(b != b'{' && b != b'[')
                }
            };
            if sse {
                if let Some(v) = self.sse_byte(i, b) {
                    out.push(v);
                }
                continue;
            }
            if self.in_string {
                match b {
                    _ if self.escaped => self.escaped = false,
                    b'\\' => self.escaped = true,
                    b'"' => self.in_string = false,
                    _ => {}
                }
                continue;
            }
            match b {
                b'"' => self.in_string = true,
                b'{' | b'[' => self.depth += 1,
                b'}' | b']' => {
                    self.depth = self.depth.saturating_sub(1);
                    if self.depth == 0 {
                        // The whole answer is here. From the first byte
                        // that is not white space or a BOM, where the scan
                        // decided on JSON.
                        out.push(self.buf[self.line..=i].to_vec());
                        self.done = true;
                        self.buf = Vec::new();
                        return;
                    }
                }
                _ => {}
            }
        }
        if self.sse == Some(true) && self.line > 0 {
            // Lines already read are not needed again.
            self.buf.drain(..self.line);
            self.pos -= self.line;
            self.line = 0;
        }
    }

    /// One byte of an SSE stream at `i`: ends a line at CR, LF or CRLF, and
    /// an event at a blank line, whose joined data it returns.
    fn sse_byte(&mut self, i: usize, b: u8) -> Option<Vec<u8>> {
        if b != b'\r' && b != b'\n' {
            self.after_cr = false;
            return None;
        }
        if b == b'\n' && std::mem::take(&mut self.after_cr) {
            // The LF of a CRLF: the line already ended at the CR.
            self.line = i + 1;
            return None;
        }
        self.after_cr = b == b'\r';
        let mut line = &self.buf[self.line..i];
        if std::mem::take(&mut self.first_line) {
            // A stream may open with one UTF-8 BOM, which is not part of
            // the first field.
            line = line.strip_prefix(BOM).unwrap_or(line);
        }
        self.line = i + 1;
        if line.is_empty() {
            let mut data = self.data.take()?;
            data.pop(); // the LF after the last data line
            return Some(data);
        }
        let (field, value) = match line.iter().position(|&c| c == b':') {
            Some(0) => return None, // a comment
            Some(n) => (&line[..n], &line[n + 1..]),
            None => (line, &[][..]),
        };
        if field == b"data" {
            let value = value.strip_prefix(b" ").unwrap_or(value);
            let data = self.data.get_or_insert_with(Vec::new);
            data.extend_from_slice(value);
            data.push(b'\n');
        }
        None
    }
}

/// The requests in a body that wait for an answer the proxy reads: the
/// `initialize`, and the claims and every write when the route records them.
struct Pending {
    init: Option<serde_json::Value>,
    claims: Vec<(ClaimCall, Option<OpenClaim>)>,
    writes: Vec<WriteCall>,
}

/// What the answers a [`Pending`] saw committed.
#[derive(Default)]
struct Seen {
    /// The receipt of each write, a claim's included, once.
    receipts: Vec<Receipt>,
    pickups: Vec<Pickup>,
    events: Vec<Event>,
    /// The claims the pickups are from, unanswered until those are recorded.
    open: Vec<OpenClaim>,
}

impl Seen {
    fn is_empty(&self) -> bool {
        self.receipts.is_empty() && self.pickups.is_empty() && self.events.is_empty()
    }

    /// A claim is read as a claim and as a write, both times with the same
    /// receipt.
    fn receipt(&mut self, r: Receipt) {
        if !self.receipts.contains(&r) {
            self.receipts.push(r);
        }
    }

    fn extend(&mut self, other: Seen) {
        self.receipts.extend(other.receipts);
        self.pickups.extend(other.pickups);
        self.events.extend(other.events);
        self.open.extend(other.open);
    }
}

impl Pending {
    /// What `body` waits for on `route`, or `None` when nothing.
    fn of(v: &serde_json::Value, route: &Arc<Route>) -> Option<Pending> {
        let (claims, writes) = if route.claims.is_some() {
            (claim_calls(v), write_calls(v))
        } else {
            (Vec::new(), Vec::new())
        };
        let claims = claims.into_iter().map(|c| {
            let open = OpenClaim::of(route, &c.card);
            (c, open)
        });
        let p = Pending {
            init: initialize_id(v),
            claims: claims.collect(),
            writes,
        };
        (!p.is_empty()).then_some(p)
    }

    fn is_empty(&self) -> bool {
        self.init.is_none() && !self.writes()
    }

    /// Whether a write still waits for its answer.
    fn writes(&self) -> bool {
        !(self.claims.is_empty() && self.writes.is_empty())
    }

    /// Nothing more of the answer can be read, for the reason `why`. Err when
    /// a write in it is still unanswered: the board may have committed it, and
    /// the session may find in the answer what the proxy did not, so the
    /// route is marked unrecorded and the answer must not reach the session
    /// as good.
    fn ended(&self, why: &str, route: &Route) -> Result<(), BoxError> {
        if !self.writes() {
            return Ok(());
        }
        route.unrecorded.send_replace(true);
        tracing::error!(
            board = route.board(),
            session = %route.session(),
            error = %why,
            "mcp proxy: cannot find the answer to a write the session made in what the board sent; it is not recorded"
        );
        Err(UNRECORDED.into())
    }

    /// The connection to the board broke, for the reason `cause`. Logged when
    /// a write is still unanswered: the board may have committed it. The
    /// session sees its call fail and may repeat it, so the route is not
    /// marked.
    fn broke_off(&self, cause: &reqwest::Error, route: &Route) {
        if !self.writes() {
            return;
        }
        tracing::error!(
            board = route.board(),
            session = %route.session(),
            error = ?cause,
            "mcp proxy: the connection to the board broke before the answer to a write the session made; if the board committed it, it may not be recorded"
        );
    }

    /// Look at a JSON-RPC value from the answer (one message or a batch).
    /// Marks the route connected on a result for `initialize`, and returns
    /// the pickups of the claims the board committed, and the receipt and
    /// event of every write it committed.
    fn see(&mut self, v: &serde_json::Value, route: &Route) -> Seen {
        if let Some(id) = &self.init
            && let Some(ok) = init_outcome(v, id)
        {
            if ok {
                route.connected.send_replace(true);
            }
            self.init = None;
        }
        let mut found = Seen::default();
        let Some(log) = &route.claims else {
            return found;
        };
        let messages = match v {
            serde_json::Value::Array(batch) => batch.as_slice(),
            m => std::slice::from_ref(m),
        };
        for m in messages {
            let answers = |id: &serde_json::Value| m.get("id").is_some_and(|i| same_id(i, id));
            if let Some(at) = self.writes.iter().position(|c| answers(&c.id)) {
                let call = self.writes.swap_remove(at);
                match written(
                    m,
                    &call,
                    &log.agent,
                    &log.board,
                    &log.board_key,
                    route.session(),
                ) {
                    Ok(Some((e, r))) => {
                        found.receipt(r);
                        found.events.push(e);
                    }
                    Ok(None) => {}
                    Err(e) => tracing::warn!(
                        board = %log.board,
                        agent = %log.agent,
                        kind = ?log_text(&call.kind),
                        error = ?log_text(&e),
                        "mcp proxy: a write's answer did not check out; its receipt is not kept and no event logged"
                    ),
                }
            }
            let Some(at) = self.claims.iter().position(|(c, _)| answers(&c.id)) else {
                continue;
            };
            let (call, open) = self.claims.swap_remove(at);
            match claimed(
                m,
                &call,
                &log.agent,
                &log.board,
                &log.board_key,
                route.session(),
            ) {
                Ok(Some((p, r))) => {
                    found.receipt(r);
                    found.pickups.push(p);
                    found.open.extend(open);
                }
                Ok(None) => {}
                Err(e) => tracing::warn!(
                    board = %log.board,
                    agent = %log.agent,
                    card = ?log_text(&call.card),
                    error = ?log_text(&e),
                    "mcp proxy: a claim's answer did not check out; no pickup recorded"
                ),
            }
        }
        found
    }
}

/// What a session is told of a write the daemon could not record.
const UNRECORDED: &str = "the daemon could not record the write";

/// Record the writes a session made on `route`: each receipt joins the ones
/// seen before, then the pickups of its claims are stored and its events
/// logged. Err when a receipt contradicts one seen before, or when it or a
/// pickup could not be stored: the route is then marked unrecorded, and a
/// write whose receipt did not join leaves no pickup and no event. A claim
/// whose lease is known to be gone marks the route too, when the session was
/// woken for that card and neither holds it again nor waits for the answer to
/// another claim of it ([`Claiming`]), but the session gets the board's answer. It runs in a task of its own, so that giving up on
/// the answer it is from does not cut it short.
async fn record(route: Arc<Route>, seen: Seen) -> Result<(), BoxError> {
    let task = tokio::spawn(async move {
        let Some(log) = &route.claims else {
            return true;
        };
        let mut stored = true;
        let mut refused = HashSet::new();
        for r in &seen.receipts {
            if let Err(e) = join_receipt(log, r).await {
                stored = false;
                refused.insert(r.seq);
                route.unrecorded.send_replace(true);
                tracing::error!(
                    board = %log.board,
                    agent = %log.agent,
                    session = %route.session(),
                    seq = r.seq,
                    error = %e,
                    "mcp proxy: cannot trust the receipt of a write the session made"
                );
            }
        }
        let mut released = Vec::new();
        for p in seen.pickups.iter().filter(|p| !refused.contains(&p.seq)) {
            match store_pickup(log, p).await {
                // The session sent a claim again whose lease ended since.
                Ok(Recorded::Before { released: true, .. }) => {
                    let ends = lost_card(&route, p).await;
                    tracing::warn!(
                        board = %log.board,
                        agent = %log.agent,
                        card = %p.card,
                        lease_epoch = p.lease_epoch,
                        session = %route.session(),
                        reason = RELEASED,
                        "mcp proxy: the lease of a claim the session repeated is gone{}",
                        if ends { "; ending the session" } else { "" }
                    );
                }
                Ok(Recorded::Lost { at, why }) => {
                    let ends = lost_card(&route, p).await;
                    tracing::warn!(
                        board = %log.board,
                        agent = %log.agent,
                        card = %p.card,
                        lease_epoch = p.lease_epoch,
                        session = %p.session,
                        reason = %why,
                        "mcp proxy: the lease of a claim the session made is gone already; recorded the pickup as released{}",
                        if ends { " and ending the session" } else { "" }
                    );
                    released.push(Event::released(p, at, &why));
                }
                Ok(Recorded::New | Recorded::Before { .. }) => {
                    if route.card.get() == Some(&p.card) {
                        let mut c = route.claiming();
                        c.held = c.held.max(p.seq);
                    }
                    tracing::info!(
                        board = %log.board,
                        agent = %log.agent,
                        card = %p.card,
                        lease_epoch = p.lease_epoch,
                        session = %p.session,
                        "mcp proxy: the session claimed a card; recorded the pickup"
                    );
                }
                Err(e) => {
                    stored = false;
                    route.unrecorded.send_replace(true);
                    tracing::error!(
                        board = %log.board,
                        agent = %log.agent,
                        card = %p.card,
                        session = %p.session,
                        error = %e,
                        "mcp proxy: cannot record the pickup of a claim the session made"
                    );
                }
            }
        }
        // The claims count as unanswered until here. A session that lost its
        // card is told to end now, unless it waits for the answer to another.
        drop(seen.open);
        for e in &seen.events {
            if !e.seq.is_some_and(|seq| refused.contains(&seq)) {
                log.store.events().record(e);
            }
        }
        for e in &released {
            log.store.events().record(e);
        }
        stored
    });
    match task.await {
        Ok(true) => Ok(()),
        _ => Err(UNRECORDED.into()),
    }
}

/// Do for the deliveries `items`, on an inbox page that passed its checks, what
/// a sync does before it hands them on: release the pickups of the leases they
/// show are gone and stop the agent's runs on those cards. The session gets the
/// page after that, as it may ack a delivery the daemon has not read yet, which
/// no sync would then see. Err when the store failed: the page must not reach
/// the session. It runs in a task of its own, so that a session that hangs up
/// does not leave a run going whose pickup is released.
async fn end_lost_leases(route: Arc<Route>, items: Vec<InboxItem>) -> Result<(), String> {
    let task = tokio::spawn(async move {
        let Some(log) = &route.claims else {
            return Ok(());
        };
        let stop = |lost: &Pickup| {
            let stop = route.stop.get();
            stop.is_some_and(|stop| stop(&log.board, &log.agent, &lost.card, lost.seq))
        };
        stop_lost_runs(&log.store, &log.board, &log.agent, &items, &stop).await
    });
    match task.await {
        Ok(done) => done.map_err(|e| e.to_string()),
        Err(e) => Err(e.to_string()),
    }
}

/// Call the store with `attempt`, trying again after each wait in
/// [`RECORD_RETRY`]. The board has committed the write, so there is no
/// undoing it instead.
async fn keep_trying<T, F>(attempt: impl Fn() -> F) -> Result<T, String>
where
    F: Future<Output = Result<T, StoreError>>,
{
    let mut waits = RECORD_RETRY.into_iter();
    loop {
        let e = match attempt().await {
            Ok(done) => return Ok(done),
            Err(e) => e,
        };
        let Some(wait) = waits.next() else {
            return Err(e.to_string());
        };
        tracing::warn!(error = %e, retry_in = ?wait, "mcp proxy: cannot record a write yet");
        tokio::time::sleep(wait).await;
    }
}

/// Check the receipt of a write against the ones seen before, and keep it
/// with them.
async fn join_receipt(log: &ClaimLog, r: &Receipt) -> Result<(), String> {
    keep_trying(|| check_own(&log.store, &r.text, &log.board, &log.board_key))
        .await?
        .map_err(|bad| bad.to_string())
}

/// End the session if the claim of `p`, whose lease is gone, was how it held the
/// card it was woken for: it neither holds the card again nor waits for the
/// answer to another claim of it. Returns whether it ends.
async fn lost_card(route: &Arc<Route>, p: &Pickup) -> bool {
    let ends = route.card.get() == Some(&p.card)
        && !holds_again(route, p.seq).await
        && !route.claims_again(p.seq, WRITE_WAIT);
    if ends {
        route.unrecorded.send_replace(true);
    }
    ends
}

async fn store_pickup(log: &ClaimLog, p: &Pickup) -> Result<Recorded, String> {
    keep_trying(|| {
        let row = p.clone();
        log.store.call(move |s| s.record_pickup(&row))
    })
    .await
}

/// Whether the session has claimed its card again since the claim at `seq`, and
/// that pickup is open. A store that cannot say counts as no.
async fn holds_again(route: &Route, seq: i64) -> bool {
    let (Some(log), Some(card)) = (&route.claims, route.card.get().cloned()) else {
        return false;
    };
    let board = log.board.clone();
    let pickups = log.store.call(move |s| s.pickups_for_card(&board, &card));
    pickups.await.is_ok_and(|all| {
        all.iter().any(|p| {
            p.seq > seq
                && p.released_at.is_none()
                && p.agent == log.agent
                && p.session == route.session()
        })
    })
}

/// Whether an answer with these headers is an SSE stream.
pub(crate) fn is_sse(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.trim_start()
                .get(..17)
                .is_some_and(|t| t.eq_ignore_ascii_case("text/event-stream"))
        })
}

async fn handle(
    routes: Routes,
    clients: Clients,
    req: Request<Incoming>,
) -> Result<Response<Body>, Infallible> {
    if req.uri().path() != "/mcp" {
        return Ok(plain(StatusCode::NOT_FOUND, "not found"));
    }
    let route = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .and_then(|secret| {
            routes
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(secret)
                .cloned()
        });
    let Some(route) = route else {
        return Ok(plain(StatusCode::UNAUTHORIZED, "unauthorized"));
    };
    if req.method() != hyper::Method::POST {
        // Stateless, as the homes are: no SSE stream to open, on which an
        // answer could come apart from its request, and no session to end.
        let mut r = plain(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
        r.headers_mut()
            .insert(header::ALLOW, header::HeaderValue::from_static("POST"));
        return Ok(r);
    }
    let (parts, body) = req.into_parts();
    let body = match Limited::new(body, BODY_LIMIT).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return Ok(plain(StatusCode::PAYLOAD_TOO_LARGE, "request too large")),
    };
    let (upstream, token) = match &route.target {
        Target::Http { upstream, token } => (upstream.clone(), token.clone()),
        Target::Local(handler) => {
            return Ok(answer_locally(handler, &route, &body).await);
        }
    };
    // A home whose parser takes what this one does not could commit a write
    // that is not seen here.
    let Ok(asked) = json::from_slice(&body) else {
        return Ok(parse_error());
    };
    // Only a route with a claim log has its pages checked.
    if route.claims.is_some()
        && let Some(refused) = inbox::unknown_argument(&asked)
    {
        return Ok(refused);
    }
    let pending = Pending::of(&asked, &route);
    let writes = pending.as_ref().is_some_and(Pending::writes);
    let answer = forward(
        clients,
        route.clone(),
        upstream,
        token,
        parts.headers,
        body,
        pending,
    );
    Ok(if writes {
        outlive(route, WRITE_WAIT, TAKE_WAIT, answer).await
    } else {
        answer.await
    })
}

/// Give the session `answer`, an answer to a request with a write in it,
/// made in a task of its own: once the request is sent the board may commit
/// the write, so the answer is read and recorded even when the session hangs
/// up. The task holds one frame of the body for a session that is slow to
/// take it, and drops the rest of the body of one that is gone. It is given
/// up after `wait`, and a session that leaves a frame untaken for `take`
/// counts as gone.
async fn outlive(
    route: Arc<Route>,
    wait: Duration,
    take: Duration,
    answer: impl Future<Output = Response<Body>> + Send + 'static,
) -> Response<Body> {
    // Nothing is sent yet, so a session that goes while it waits here leaves
    // nothing to record.
    let slot = route.writes.clone().acquire_owned().await;
    let (head, headed) = oneshot::channel();
    // `None` is the end of the body. A channel that closes without it is a
    // body that broke off.
    let (tx, rx) = mpsc::channel::<Option<Result<Frame<Bytes>, BoxError>>>(1);
    tokio::spawn(async move {
        let _slot = slot;
        let work = async move {
            let (parts, mut body) = answer.await.into_parts();
            let _ = head.send(parts);
            let mut tx = Some(tx);
            loop {
                let frame = body.frame().await;
                let last = !matches!(frame, Some(Ok(_)));
                if let Some(to) = &tx
                    && !matches!(tokio::time::timeout(take, to.send(frame)).await, Ok(Ok(())))
                {
                    tx = None;
                }
                if last {
                    break;
                }
            }
        };
        if tokio::time::timeout(wait, work).await.is_err() {
            gave_up(&route, wait);
        }
    });
    let Ok(parts) = headed.await else {
        return plain(StatusCode::BAD_GATEWAY, "the board did not answer");
    };
    let body = stream::try_unfold(rx, |mut rx| async move {
        match rx.recv().await {
            Some(Some(frame)) => Ok(Some((frame?, rx))),
            Some(None) => Ok(None),
            None => Err(BoxError::from("the answer broke off")),
        }
    });
    Response::from_parts(parts, BodyExt::boxed(StreamBody::new(body)))
}

/// Log that the answer to a write did not come, or not end, within `after`.
fn gave_up(route: &Route, after: Duration) {
    tracing::error!(
        board = route.board(),
        session = %route.session(),
        ?after,
        "mcp proxy: gave up on the answer to a write the session made; if the board committed it, it may not be recorded"
    );
}

/// Send a request to the board at `upstream_url` with the token from
/// `token`, and read its answer as it passes.
async fn forward(
    clients: Clients,
    route: Arc<Route>,
    upstream_url: String,
    token: TokenSource,
    headers: HeaderMap,
    body: Bytes,
    pending: Option<Pending>,
) -> Response<Body> {
    let mut checked = route
        .claims
        .clone()
        .and_then(|log| Some((inbox::Inbox::of(&body)?, log)));
    let token = match token.read() {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "mcp proxy: cannot read the agent's board token");
            return plain(
                StatusCode::BAD_GATEWAY,
                "the daemon cannot read the board token",
            );
        }
    };
    if let Some((asked, log)) = &mut checked
        && let Err(e) = asked.note(log).await
    {
        return asked.refused(&e.to_string(), &route, log);
    }
    let mut asked = HeaderMap::new();
    copy_headers(&headers, &mut asked);
    // Answers must come back readable: the proxy reads the `initialize`,
    // `inbox` and write answers, and does not decompress.
    asked.remove(header::ACCEPT_ENCODING);
    let upstream = clients
        .for_url(&upstream_url)
        .post(&upstream_url)
        .headers(asked)
        .bearer_auth(token.secret())
        .body(body)
        .send()
        .await;
    let upstream = match upstream {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(upstream = %upstream_url, error = %e, "mcp proxy: the board did not answer");
            // Without a connection nothing was sent.
            if let Some(pending) = pending.filter(|_| !e.is_connect()) {
                pending.broke_off(&e, &route);
            }
            return plain(StatusCode::BAD_GATEWAY, "the board did not answer");
        }
    };
    let status = upstream.status();
    if status.is_redirection() {
        // A session that followed it would talk to a server whose answers
        // nothing checks.
        tracing::warn!(upstream = %upstream_url, %status, "mcp proxy: the board answered with a redirect; kept it from the session");
        return match checked {
            Some((mut asked, log)) => asked.refused("it answered with a redirect", &route, &log),
            None => plain(
                StatusCode::BAD_GATEWAY,
                "the board answered with a redirect",
            ),
        };
    }
    let sse = is_sse(upstream.headers());
    if status.is_success()
        && let Some((asked, log)) = checked
    {
        return inbox::answer(upstream, sse, asked, pending, route, log).await;
    }
    let mut response = Response::builder().status(status);
    if let Some(h) = response.headers_mut() {
        answer_headers(upstream.headers(), h);
    }
    // The session counts as connected once the board answers `initialize`
    // with a result, not on the HTTP status alone: a JSON-RPC error comes
    // with 200 too. A claim counts once the board answers it with a receipt.
    // The answer (JSON or an SSE stream) is read as it passes.
    let scan = pending
        .filter(|_| status.is_success())
        .map(|p| (Scan::new(sse), p));
    let stream = stream::try_unfold(
        (upstream, scan, route),
        |(mut upstream, mut scan, route)| async move {
            let chunk = upstream.chunk().await.inspect_err(|e| {
                if let Some((_, pending)) = &scan {
                    pending.broke_off(e, &route);
                }
            })?;
            let Some(chunk) = chunk else {
                if let Some((_, pending)) = &scan {
                    pending.ended("it ended", &route)?;
                }
                return Ok::<_, BoxError>(None);
            };
            if let Some((s, pending)) = scan.as_mut() {
                let mut values = Vec::new();
                s.feed(&chunk, &mut values);
                let mut found = Seen::default();
                let mut unread = false;
                for v in values.iter().filter(|v| !v.trim_ascii().is_empty()) {
                    match json::from_slice(v) {
                        Ok(v) => found.extend(pending.see(&v, &route)),
                        Err(_) => unread = true,
                    }
                }
                // The pickup is recorded before the chunk that carries the
                // receipt reaches the session, which gets no receipt without
                // it.
                if !found.is_empty() {
                    record(route.clone(), found).await?;
                }
                if unread {
                    pending.ended("it holds something that is not plain JSON", &route)?;
                }
                let limit = if pending.writes() {
                    HOLD_LIMIT
                } else {
                    SCAN_LIMIT
                };
                if s.done {
                    pending.ended("it ended", &route)?;
                    scan = None;
                } else if s.held() > limit {
                    pending.ended("it is too large", &route)?;
                    scan = None;
                } else if pending.is_empty() {
                    scan = None;
                }
            }
            Ok(Some((Frame::data(chunk), (upstream, scan, route))))
        },
    );
    response
        .body(BodyExt::boxed(StreamBody::new(stream)))
        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "bad upstream response"))
}

fn json_response(status: StatusCode, v: &serde_json::Value) -> Response<Body> {
    let mut r = Response::new(
        Full::new(Bytes::from(v.to_string()))
            .map_err(|never| match never {})
            .boxed(),
    );
    *r.status_mut() = status;
    r.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    r
}

/// The answer to a request that asks for none.
fn accepted() -> Response<Body> {
    let mut r = Response::new(
        Full::new(Bytes::new())
            .map_err(|never| match never {})
            .boxed(),
    );
    *r.status_mut() = StatusCode::ACCEPTED;
    r
}

/// The answer to a request body that is not JSON.
fn parse_error() -> Response<Body> {
    let error = serde_json::json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": {"code": -32700, "message": "parse error"},
    });
    json_response(StatusCode::BAD_REQUEST, &error)
}

/// The answer to one message on a local route, with the writes it answers
/// recorded, and what `pending` still waits for. Err when one could not be.
async fn one_locally(
    handler: Arc<dyn LocalMcp>,
    route: Arc<Route>,
    message: serde_json::Value,
    mut pending: Option<Pending>,
) -> Result<(Option<serde_json::Value>, Option<Pending>), BoxError> {
    let reads_inbox = inbox::is_call(&message);
    let mut answer = handler.message(message).await;
    if let (Some(a), Some(p)) = (&answer, pending.as_mut()) {
        let found = p.see(a, &route);
        if !found.is_empty() {
            record(route.clone(), found).await?;
        }
    }
    if reads_inbox && let Some(a) = answer {
        answer = Some(inbox::checked(a, &route).await);
    }
    Ok((answer, pending))
}

/// Answer a request on a local route: one JSON-RPC message or a batch,
/// answered in order. Marks the route connected when an `initialize` gets
/// a result, and records the writes the board committed.
async fn answer_locally(
    handler: &Arc<dyn LocalMcp>,
    route: &Arc<Route>,
    body: &[u8],
) -> Response<Body> {
    let Ok(parsed) = json::from_slice(body) else {
        return parse_error();
    };
    let mut pending = Pending::of(&parsed, route);
    let (messages, batch) = match parsed {
        serde_json::Value::Array(batch) if !batch.is_empty() => (batch, true),
        serde_json::Value::Array(_) => {
            let error = serde_json::json!({
                "jsonrpc": "2.0",
                "id": null,
                "error": {"code": -32600, "message": "an empty batch"},
            });
            return json_response(StatusCode::BAD_REQUEST, &error);
        }
        one => (vec![one], false),
    };
    let mut answers = Vec::new();
    for m in messages {
        let writes = pending.as_ref().is_some_and(Pending::writes);
        let one = one_locally(handler.clone(), route.clone(), m, pending.take());
        // The board may commit a write once it is sent, so its answer is
        // waited for and recorded in a task of its own, even when the session
        // hangs up. What comes after it in the batch is not sent then.
        let done = if writes {
            let Ok(slot) = route.writes.clone().acquire_owned().await else {
                return plain(StatusCode::BAD_GATEWAY, "the board did not answer");
            };
            let on = route.clone();
            let task = tokio::spawn(async move {
                let _slot = slot;
                let done = tokio::time::timeout(WRITE_WAIT, one).await;
                done.inspect_err(|_| gave_up(&on, WRITE_WAIT))
            });
            let Ok(Ok(done)) = task.await else {
                return plain(StatusCode::BAD_GATEWAY, "the board did not answer");
            };
            done
        } else {
            one.await
        };
        let Ok((answer, rest)) = done else {
            return plain(StatusCode::INTERNAL_SERVER_ERROR, UNRECORDED);
        };
        pending = rest;
        answers.extend(answer);
    }
    if let Some(p) = &pending
        && p.ended("it ended", route).is_err()
    {
        return plain(StatusCode::INTERNAL_SERVER_ERROR, UNRECORDED);
    }
    match (answers.len(), batch) {
        (0, _) => accepted(),
        (1, false) => json_response(StatusCode::OK, &answers[0]),
        _ => json_response(StatusCode::OK, &serde_json::Value::Array(answers)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init_id(body: &[u8]) -> Option<serde_json::Value> {
        initialize_id(&serde_json::from_slice(body).ok()?)
    }

    #[test]
    fn initialize_is_found_alone_or_in_a_batch() {
        assert_eq!(
            init_id(br#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#),
            Some(serde_json::json!(1))
        );
        assert_eq!(
            init_id(br#"[{"id":"p","method":"ping"},{"id":"i","method":"initialize"}]"#),
            Some(serde_json::json!("i"))
        );
        assert_eq!(init_id(br#"{"id":1,"method":"tools/list"}"#), None);
        assert_eq!(init_id(b"not json"), None);
    }

    #[test]
    fn an_id_is_the_same_as_an_integer_or_a_float() {
        let json = |t: &str| serde_json::from_str::<serde_json::Value>(t).unwrap();
        for (a, b, same) in [
            ("9", "9", true),
            ("9.0", "9", true),
            ("-9", "-9.0", true),
            ("9.0", "9.5", false),
            ("9.0", "\"9\"", false),
            ("null", "0.0", false),
            ("true", "1.0", false),
            // Past 2^53, where two integers are one float.
            ("9007199254740992", "9007199254740993", false),
        ] {
            assert_eq!(same_id(&json(a), &json(b)), same, "{a} {b}");
            assert_eq!(same_id(&json(b), &json(a)), same, "{b} {a}");
        }
    }

    /// Whether the proxy closes `s` within `limit`, sending nothing.
    async fn closes_in(s: &mut tokio::net::TcpStream, limit: Duration) -> bool {
        use tokio::io::AsyncReadExt;
        let mut buf = [0u8; 1];
        tokio::time::timeout(limit, s.read(&mut buf))
            .await
            .is_ok_and(|r| matches!(r, Ok(0) | Err(_)))
    }

    #[tokio::test]
    async fn a_connection_that_sends_no_whole_request_header_is_closed() {
        use tokio::io::AsyncWriteExt;
        let proxy = McpProxy::listen(8, Duration::from_millis(200))
            .await
            .unwrap();
        let mut silent = tokio::net::TcpStream::connect(proxy.addr()).await.unwrap();
        assert!(closes_in(&mut silent, LONG).await);
        let mut partial = tokio::net::TcpStream::connect(proxy.addr()).await.unwrap();
        partial
            .write_all(b"POST /mcp HTTP/1.1\r\nhost: x\r\n")
            .await
            .unwrap();
        assert!(closes_in(&mut partial, LONG).await);
    }

    #[tokio::test]
    async fn connections_past_the_limit_wait_for_an_open_one_to_end() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // The wait for a header is too long to be what frees a place here.
        let proxy = McpProxy::listen(2, 10 * LONG).await.unwrap();
        let connect = || tokio::net::TcpStream::connect(proxy.addr());
        let first = connect().await.unwrap();
        let _second = connect().await.unwrap();
        let mut third = connect().await.unwrap();
        third
            .write_all(b"GET /x HTTP/1.1\r\nhost: x\r\n\r\n")
            .await
            .unwrap();
        let mut buf = [0u8; 12];
        let early = tokio::time::timeout(Duration::from_millis(300), third.read(&mut buf)).await;
        assert!(early.is_err(), "answered past the limit");
        drop(first);
        tokio::time::timeout(LONG, third.read_exact(&mut buf))
            .await
            .expect("served once a connection ended")
            .unwrap();
        assert_eq!(&buf, b"HTTP/1.1 404");
    }

    async fn a_route() -> Arc<Route> {
        let proxy = McpProxy::start().await.unwrap();
        let token = TokenSource::Env("UNUSED".into());
        proxy
            .register("http://127.0.0.1:1".into(), token, None)
            .unwrap()
            .route
            .clone()
    }

    /// An answer that sends `frames` pieces and counts each one read, then
    /// ends, or never does.
    fn counted(frames: usize, ends: bool, read: watch::Sender<usize>) -> Response<Body> {
        let body = stream::unfold(0, move |n| {
            let read = read.clone();
            async move {
                if n == frames {
                    if !ends {
                        std::future::pending::<()>().await;
                    }
                    return None;
                }
                read.send_modify(|r| *r += 1);
                let frame = Frame::data(Bytes::from_static(b"x"));
                Some((Ok::<_, BoxError>(frame), n + 1))
            }
        });
        Response::new(BodyExt::boxed(StreamBody::new(body)))
    }

    const LONG: Duration = Duration::from_secs(60);
    const SHORT: Duration = Duration::from_millis(100);

    #[tokio::test]
    async fn the_answer_to_a_write_is_given_up_after_a_while() {
        let route = a_route().await;
        let never = std::future::pending();
        let r = outlive(route.clone(), SHORT, LONG, never).await;
        assert_eq!(r.status(), StatusCode::BAD_GATEWAY);

        // Once the body has begun it breaks off: the session must not take
        // what came for the whole of it.
        let (read, _seen) = watch::channel(0);
        let r = outlive(route.clone(), SHORT, LONG, async {
            counted(3, false, read)
        });
        let body = r.await.into_body().collect().await;
        assert!(body.is_err());
        assert_eq!(route.writes.available_permits(), MAX_WRITES);
    }

    const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

    /// A route that records claims, for a session woken for THE-1.
    async fn a_claiming_route(store: &Store) -> Arc<Route> {
        let proxy = McpProxy::start().await.unwrap();
        let log = ClaimLog {
            store: store.clone(),
            board: BOARD.into(),
            agent: "codex@cave".into(),
            board_key: "unused".into(),
        };
        let token = TokenSource::Env("UNUSED".into());
        let reg = proxy
            .register("http://127.0.0.1:1".into(), token, Some(log))
            .unwrap();
        reg.set_card("THE-1");
        reg.route.clone()
    }

    #[tokio::test]
    async fn a_session_that_lost_its_card_ends_when_its_next_claim_is_given_up() {
        let route = a_claiming_route(&Store::open_in_memory().unwrap()).await;
        let claim = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "claim",
                "arguments": { "board": BOARD, "message_id": "m", "card_id": "THE-1", "generation": 1 } }
        });
        let pending = Pending::of(&claim, &route).unwrap();
        assert!(route.claims_again(10, LONG));
        assert!(!*route.unrecorded.borrow());
        outlive(route.clone(), SHORT, LONG, async move {
            let _unanswered = pending;
            std::future::pending().await
        })
        .await;
        assert!(*route.unrecorded.borrow());
        assert!(!route.claims_again(10, LONG));
    }

    /// Claims an earlier session made, sent again by this one: one whose lease
    /// ended, and a later one that still holds the card.
    #[tokio::test]
    async fn a_session_goes_on_while_one_of_the_claims_it_repeats_holds_its_card() {
        let pickup = |seq| Pickup {
            board: BOARD.into(),
            card: "THE-1".into(),
            agent: "codex@cave".into(),
            session: "earlier".into(),
            lease_epoch: seq / 10,
            seq,
            claimed_at: seq,
            released_at: None,
        };
        let repeats = async |route: &Arc<Route>, seqs: &[i64]| {
            let open = seqs.iter().map(|_| OpenClaim::of(route, "THE-1"));
            let seen = Seen {
                receipts: Vec::new(),
                events: Vec::new(),
                open: open.map(Option::unwrap).collect(),
                pickups: seqs.iter().map(|&seq| pickup(seq)).collect(),
            };
            record(route.clone(), seen).await.unwrap();
            *route.unrecorded.borrow()
        };
        for (repeated, ends) in [([10].as_slice(), true), (&[10, 20], false), (&[20], false)] {
            let store = Store::open_in_memory().unwrap();
            for seq in [10, 20] {
                store.record_pickup(&pickup(seq)).unwrap();
            }
            assert_eq!(store.release(BOARD, "THE-1", 1, 15).unwrap(), 1);
            let route = a_claiming_route(&store).await;
            assert_eq!(repeats(&route, repeated).await, ends, "{repeated:?}");
            if ends {
                continue;
            }
            // Between turns it loses that one too: the old one no longer passes.
            assert_eq!(store.release(BOARD, "THE-1", 2, 25).unwrap(), 1);
            assert!(!route.claims_again(20, LONG));
            assert!(!*route.unrecorded.borrow());
            assert!(repeats(&route, &[10]).await, "{repeated:?}");
        }
    }

    /// Claims of its card that overlap, so that one is always unanswered.
    fn overlapping(route: &Arc<Route>) -> tokio::task::JoinHandle<()> {
        let mut open = OpenClaim::of(route, "THE-1");
        let route = route.clone();
        tokio::spawn(async move {
            loop {
                assert!(open.is_some());
                tokio::time::sleep(Duration::from_millis(5)).await;
                open = OpenClaim::of(&route, "THE-1");
            }
        })
    }

    async fn ends_within(route: &Route, limit: Duration) -> bool {
        let mut unrecorded = route.unrecorded.subscribe();
        let ended = unrecorded.wait_for(|u| *u);
        tokio::time::timeout(limit, ended).await.is_ok()
    }

    #[tokio::test]
    async fn a_session_that_lost_its_card_ends_after_a_while_however_often_it_claims_it() {
        let route = a_claiming_route(&Store::open_in_memory().unwrap()).await;
        let claims = overlapping(&route);
        let wait = 5 * SHORT;
        let lost = Instant::now();
        assert!(route.claims_again(10, wait));
        // Neither does losing another one in the meantime put it off.
        tokio::time::sleep(wait / 2).await;
        assert!(route.claims_again(20, LONG));
        assert!(ends_within(&route, LONG / 2).await);
        assert!(lost.elapsed() >= wait);
        assert!(!claims.is_finished());
        claims.abort();
    }

    /// The end of the wait finds that the session has won its card again, that
    /// this is stored but not noted on the route yet, or that it has lost the
    /// card once more since.
    #[tokio::test]
    async fn a_session_that_won_its_card_again_is_not_ended_after_the_wait() {
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Won {
            Noted,
            Stored,
            LostAgain,
        }
        for won in [Won::Noted, Won::Stored, Won::LostAgain] {
            let store = Store::open_in_memory().unwrap();
            let route = a_claiming_route(&store).await;
            let claims = overlapping(&route);
            assert!(route.claims_again(10, SHORT));
            if won == Won::Stored {
                let again = Pickup {
                    session: UNKNOWN_SESSION.into(),
                    seq: 30,
                    ..the_pickup()
                };
                store.record_pickup(&again).unwrap();
            } else {
                route.claiming().held = 30;
            }
            if won == Won::LostAgain {
                // Ended by the wait for this loss, not by the first one's.
                let lost = Instant::now();
                assert!(route.claims_again(30, 30 * SHORT));
                assert!(ends_within(&route, LONG).await);
                assert!(lost.elapsed() >= 30 * SHORT);
            } else {
                assert!(!ends_within(&route, 4 * SHORT).await, "{won:?}");
            }
            claims.abort();
        }
    }

    /// The later claim is found lost before the route notes it as held.
    #[tokio::test]
    async fn a_session_that_lost_a_later_claim_too_ends_when_the_last_one_is_answered() {
        let route = a_claiming_route(&Store::open_in_memory().unwrap()).await;
        let open = [(); 2].map(|()| OpenClaim::of(&route, "THE-1"));
        assert!(route.claims_again(10, LONG));
        assert!(route.claims_again(30, LONG));
        route.claiming().held = 30;
        assert!(!*route.unrecorded.borrow());
        drop(open);
        assert!(*route.unrecorded.borrow());
    }

    /// The store still says that the session holds the card, but the route
    /// learns that this claim is lost too before it acts on that.
    #[test]
    fn a_session_that_loses_its_card_again_as_the_wait_ends_is_ended() {
        use futures::FutureExt;
        // With its one blocking thread taken, the store answers when told to.
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        rt.block_on(async {
            let store = Store::open_in_memory().unwrap();
            let route = a_claiming_route(&store).await;
            let again = Pickup {
                session: UNKNOWN_SESSION.into(),
                seq: 30,
                ..the_pickup()
            };
            store.record_pickup(&again).unwrap();
            let _open = OpenClaim::of(&route, "THE-1");
            assert!(route.claims_again(10, LONG));
            let since = route.claiming().lost.unwrap().since;
            let (answer, told) = std::sync::mpsc::channel::<()>();
            tokio::task::spawn_blocking(move || told.recv());

            tokio::time::sleep(SHORT).await;
            let mut end = Box::pin(route.clone().stop_waiting(since, Duration::ZERO));
            assert!((&mut end).now_or_never().is_none());
            assert!(route.claims_again(30, LONG));
            answer.send(()).unwrap();
            end.await;
            assert!(*route.unrecorded.borrow());
        });
    }

    /// The session's pickup of THE-1: at seq 10, lease epoch 1.
    fn the_pickup() -> Pickup {
        Pickup {
            board: BOARD.into(),
            card: "THE-1".into(),
            agent: "codex@cave".into(),
            session: "s".into(),
            lease_epoch: 1,
            seq: 10,
            claimed_at: 1,
            released_at: None,
        }
    }

    /// The session hangs up as soon as the work on its inbox page has begun.
    #[tokio::test]
    async fn a_lost_lease_stops_the_run_when_the_session_that_read_it_hangs_up() {
        use futures::FutureExt;
        let store = Store::open_in_memory().unwrap();
        let route = a_claiming_route(&store).await;
        store.record_pickup(&the_pickup()).unwrap();
        let (stopped, mut stops) = mpsc::unbounded_channel();
        let stop: StopRun = Arc::new(move |_, _, card, _| stopped.send(card.to_owned()).is_ok());
        assert!(route.stop.set(stop).is_ok());
        let expiry = InboxItem {
            dseq: 1,
            envelope: serde_json::json!({
                "kind": "card.expire", "card": { "id": "THE-1" }, "payload": { "lease_epoch": 1 }
            }),
            receipt: serde_json::json!({ "seq": 20, "committed_at": 5 }),
        };
        // Polled once, then dropped.
        let read = end_lost_leases(route.clone(), vec![expiry]).now_or_never();
        assert!(read.is_none());
        let card = tokio::time::timeout(LONG, stops.recv()).await;
        assert_eq!(card.expect("the run is stopped").unwrap(), "THE-1");
        let all = store.pickups_for_card(BOARD, "THE-1").unwrap();
        assert_eq!(all[0].released_at, Some(5));
    }

    #[tokio::test]
    async fn the_answer_to_a_write_is_read_to_its_end_for_a_session_that_takes_none() {
        let route = a_route().await;
        let (read, mut seen) = watch::channel(0);
        let r = outlive(route.clone(), LONG, LONG, async {
            counted(500, true, read)
        });
        let whole = r.await.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(whole.len(), 500);
        assert_eq!(*seen.borrow_and_update(), 500);

        // One that holds on to the answer and never reads it, and one that
        // hangs up.
        for hang_up in [false, true] {
            let (read, mut seen) = watch::channel(0);
            let take = if hang_up { LONG } else { SHORT };
            let r = outlive(route.clone(), LONG, take, async {
                counted(500, true, read)
            });
            let r = r.await;
            let held = (!hang_up).then_some(r);
            tokio::time::timeout(LONG / 2, seen.wait_for(|n| *n == 500))
                .await
                .expect("read to its end")
                .unwrap();
            // What the session then reads does not pass for the whole.
            if let Some(r) = held {
                assert!(r.into_body().collect().await.is_err());
            }
        }
    }

    /// Feed `answer` to a scan `size` bytes at a time: the outcome of the
    /// request with `id`, `Some(false)` when a JSON body ended without it.
    fn scan_by(size: usize, id: serde_json::Value, sse: bool, answer: &[u8]) -> Option<bool> {
        let mut s = Scan::new(sse);
        for c in answer.chunks(size) {
            let mut out = Vec::new();
            s.feed(c, &mut out);
            if let Some(o) = out
                .iter()
                .find_map(|v| init_outcome(&serde_json::from_slice(v).ok()?, &id))
            {
                return Some(o);
            }
            if s.done {
                return Some(false);
            }
        }
        None
    }

    fn scan(id: serde_json::Value, sse: bool, answer: &[u8]) -> Option<bool> {
        scan_by(3, id, sse, answer)
    }

    #[test]
    fn an_sse_scan_holds_only_the_event_in_progress() {
        let mut s = Scan::new(true);
        let mut out = Vec::new();
        let event = b"event: message\ndata: {\"id\":7,\"result\":{}}\n\n";
        for _ in 0..1000 {
            s.feed(event, &mut out);
        }
        assert_eq!(out.len(), 1000);
        assert!(s.held() < event.len(), "held {}", s.held());
    }

    #[test]
    fn initialize_counts_as_answered_only_with_a_result_for_its_id() {
        let one = serde_json::json!(1);
        let ok = br#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"x","s":"}]\"{"}}"#;
        assert_eq!(scan(one.clone(), false, ok), Some(true));
        let err = br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"no"}}"#;
        assert_eq!(scan(one.clone(), false, err), Some(false));
        // In a batch only the answer to initialize counts.
        let batch = br#"[{"id":"p","result":{}},{"id":1,"error":{"code":1}}]"#;
        assert_eq!(scan(one.clone(), false, batch), Some(false));
        let batch_ok = br#"[{"id":"p","error":{"code":1}},{"id":1,"result":{}}]"#;
        assert_eq!(scan(one.clone(), false, batch_ok), Some(true));
        let sse = b"event: message\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{}}\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n";
        assert_eq!(scan(one.clone(), true, sse), Some(true));
        let sse_err = b"data: {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":1}}\n\n";
        assert_eq!(scan(one.clone(), true, sse_err), Some(false));
        assert_eq!(
            scan(one.clone(), false, br#"{"jsonrpc":"2.0","id":1,"res"#),
            None
        );
        assert_eq!(scan(one.clone(), true, b"data: {\"jsonrpc\""), None);

        // CR alone ends a line, and CRLF ends one line, not two.
        let cr = b"event: message\rdata: {\"id\":1,\"result\":{}}\r\r";
        assert_eq!(scan(one.clone(), true, cr), Some(true));
        // A leading BOM is not part of the first field, typed or not.
        let bom = b"\xef\xbb\xbfdata: {\"id\":1,\"result\":{}}\n\n";
        assert_eq!(scan(one.clone(), true, bom), Some(true));
        assert_eq!(scan(one.clone(), false, bom), Some(true));
        // An event's data lines are joined before parsing.
        let split = b": hi\ndata: {\"id\":1,\ndata:\"result\":{}}\n\n";
        assert_eq!(scan(one.clone(), true, split), Some(true));
        // SSE without an SSE content type is recognised by its first byte.
        let untyped = b"event: message\ndata: {\"id\":1,\"error\":{\"code\":1}}\n\n";
        assert_eq!(scan(one.clone(), false, untyped), Some(false));
        assert_eq!(
            scan(one.clone(), false, b"  \n{\"id\":1,\"result\":{}}"),
            Some(true)
        );
        // Untyped SSE after leading blank lines.
        // A BOM before a JSON body is skipped, even when split across chunks.
        let json_bom = b"\xef\xbb\xbf{\"id\":1,\"result\":{}}";
        assert_eq!(scan(one.clone(), false, json_bom), Some(true));
        assert_eq!(scan_by(1, one.clone(), false, json_bom), Some(true));
        let late = b"\r\n\ndata: {\"id\":1,\"result\":{}}\n\n";
        assert_eq!(scan(one, false, late), Some(true));
    }
}
