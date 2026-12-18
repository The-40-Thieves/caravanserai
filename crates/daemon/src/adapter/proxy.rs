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
//!   [`ClaimLog`] reads each call of the board's `claim` tool and the
//!   board's answer to it. When the answer carries a receipt that the
//!   ticket's board key signed for exactly that claim, the proxy records a
//!   pickup, as `caravanserai-daemon claim` does, before the answer reaches
//!   the session. So the pre-push guard (THE-1928) and stopping a run whose
//!   lease moved on (F-09) cover claims a session makes itself. A refusal,
//!   or an answer that cannot be read or checked, records nothing.
//!
//! Requests and responses pass through unchanged otherwise, response bodies
//! streamed, so Streamable HTTP's SSE answers work. The proxy reads an
//! answer only while a request in it waits for one (`initialize`, `claim`),
//! one SSE event or JSON body at a time, and never changes it.
//!
//! A board with an iroh home has no HTTP server to forward to. Its sessions
//! get a local route instead ([`McpProxy::register_local`]): the proxy
//! answers each JSON-RPC message in process with a [`LocalMcp`], which
//! reaches the home over the daemon's own federation link. Such a route
//! holds no token at all. It is stateless, like the home's own server: POST
//! only, JSON answers, no sessions.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use futures::TryStreamExt;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{self, HeaderMap, HeaderName};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use tokio::net::TcpListener;
use tokio::sync::watch;

use crate::config::TokenSource;
use crate::events::Event;
use crate::federation::mcp::LocalMcp;
use crate::pickup::{ClaimCall, WriteCall, claim_calls, claimed, write_calls, written};
use crate::store::{Pickup, Store};

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type Body = BoxBody<Bytes, BoxError>;

/// The largest request body forwarded.
const BODY_LIMIT: usize = 4 * 1024 * 1024;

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

/// Where a route records the claims its session makes.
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
    claims: Option<ClaimLog>,
    /// The ACP session the route serves, once known.
    session: OnceLock<String>,
}

impl Route {
    fn session(&self) -> &str {
        self.session.get().map_or(UNKNOWN_SESSION, String::as_str)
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
    routes: Routes,
    route: Arc<Route>,
}

impl Registration {
    /// Name the session this way in is for: the pickups of the claims it
    /// makes name it. Only the first call counts.
    pub fn set_session(&self, session: &str) {
        let _ = self.route.session.set(session.to_owned());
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
        crate::install_crypto();
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .map_err(|e| format!("mcp proxy: cannot listen on loopback: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("mcp proxy: {e}"))?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("mcp proxy: http client: {e}"))?;
        let routes: Routes = Arc::default();
        let state = (routes.clone(), client);
        let task = tokio::spawn(async move {
            // The connections belong to this task: aborting it (dropping
            // the proxy) drops the set, which aborts every open connection.
            let mut conns = tokio::task::JoinSet::new();
            loop {
                // Reap finished connections as they end, not only when the
                // next one arrives.
                let accepted = tokio::select! {
                    Some(_) = conns.join_next(), if !conns.is_empty() => continue,
                    accepted = listener.accept() => accepted,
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
                let (routes, client) = state.clone();
                conns.spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        handle(routes.clone(), client.clone(), req)
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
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
        let route = Arc::new(Route {
            target,
            connected,
            claims,
            session: OnceLock::new(),
        });
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(secret.clone(), route.clone());
        Ok(Registration {
            url: format!("http://{}/mcp", self.addr),
            secret,
            connected: rx,
            routes: self.routes.clone(),
            route,
        })
    }
}

/// Headers that are about one hop, plus the ones the proxy sets itself.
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

/// The most of an answer held at once while reading it: a JSON body, or
/// one SSE event. Past it the proxy stops reading (and the answer still
/// passes through whole).
const SCAN_LIMIT: usize = 256 * 1024;

/// The outcome of the answer to the request with `id` in a JSON-RPC value
/// (one message or a batch): `Some(true)` for a result, `Some(false)` for
/// an error, `None` when it is not there.
fn init_outcome(v: &serde_json::Value, id: &serde_json::Value) -> Option<bool> {
    let one = |m: &serde_json::Value| {
        if m.get("id") != Some(id) {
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
/// once, and hands out each JSON-RPC value in it. An SSE stream is read
/// line by line (CR, LF or CRLF), its `data:` lines joined into one payload
/// per event, and what is read is dropped as it goes; a JSON body is
/// tracked by nesting until its top-level value closes, then parsed once.
/// Without an SSE content type, the first byte that is not white space
/// decides: `{` or `[` starts JSON, anything else an SSE stream.
struct Scan {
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
    fn new(sse: bool) -> Scan {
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
    fn held(&self) -> usize {
        self.buf.len() + self.data.as_ref().map_or(0, Vec::len)
    }

    /// Add a chunk; each JSON-RPC value it completes goes to `out`. A value
    /// that does not parse is skipped.
    fn feed(&mut self, chunk: &[u8], out: &mut Vec<serde_json::Value>) {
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
                        if let Ok(v) = serde_json::from_slice(&self.buf[self.line..=i]) {
                            out.push(v);
                        }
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
    /// an event at a blank line, whose joined data is then parsed.
    fn sse_byte(&mut self, i: usize, b: u8) -> Option<serde_json::Value> {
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
            return serde_json::from_slice(&data).ok();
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
/// `initialize`, the `claim` calls when the route records them, and every
/// write when its store keeps an event log.
struct Pending {
    init: Option<serde_json::Value>,
    claims: Vec<ClaimCall>,
    writes: Vec<WriteCall>,
}

/// What the answers a [`Pending`] saw committed.
#[derive(Default)]
struct Seen {
    pickups: Vec<Pickup>,
    events: Vec<Event>,
}

impl Seen {
    fn is_empty(&self) -> bool {
        self.pickups.is_empty() && self.events.is_empty()
    }

    fn extend(&mut self, other: Seen) {
        self.pickups.extend(other.pickups);
        self.events.extend(other.events);
    }
}

impl Pending {
    /// What `body` waits for on `route`, or `None` when nothing.
    fn of(body: &[u8], route: &Route) -> Option<Pending> {
        let v = serde_json::from_slice::<serde_json::Value>(body).ok()?;
        let claims = if route.claims.is_some() {
            claim_calls(&v)
        } else {
            Vec::new()
        };
        let writes = if route
            .claims
            .as_ref()
            .is_some_and(|l| l.store.events().is_on())
        {
            write_calls(&v)
        } else {
            Vec::new()
        };
        let p = Pending {
            init: initialize_id(&v),
            claims,
            writes,
        };
        (!p.is_empty()).then_some(p)
    }

    fn is_empty(&self) -> bool {
        self.init.is_none() && self.claims.is_empty() && self.writes.is_empty()
    }

    /// Look at a JSON-RPC value from the answer (one message or a batch).
    /// Marks the route connected on a result for `initialize`, and returns
    /// the pickups of the claims the board committed and the events of
    /// every write it committed.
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
            if let Some(at) = self.writes.iter().position(|c| m.get("id") == Some(&c.id)) {
                let call = self.writes.swap_remove(at);
                match written(
                    m,
                    &call,
                    &log.agent,
                    &log.board,
                    &log.board_key,
                    route.session(),
                ) {
                    Ok(Some(e)) => found.events.push(e),
                    Ok(None) => {}
                    Err(e) => tracing::warn!(
                        board = %log.board,
                        agent = %log.agent,
                        kind = %call.kind,
                        error = %e,
                        "mcp proxy: a write's answer did not check out; no event logged"
                    ),
                }
            }
            let Some(at) = self.claims.iter().position(|c| m.get("id") == Some(&c.id)) else {
                continue;
            };
            let call = self.claims.swap_remove(at);
            match claimed(
                m,
                &call,
                &log.agent,
                &log.board,
                &log.board_key,
                route.session(),
            ) {
                Ok(Some(p)) => found.pickups.push(p),
                Ok(None) => {}
                Err(e) => tracing::warn!(
                    board = %log.board,
                    agent = %log.agent,
                    card = %call.card,
                    error = %e,
                    "mcp proxy: a claim's answer did not check out; no pickup recorded"
                ),
            }
        }
        found
    }
}

/// Record the pickups of claims a session made, then log its writes.
async fn record(log: &ClaimLog, seen: Seen) {
    for p in seen.pickups {
        let (card, epoch, session) = (p.card.clone(), p.lease_epoch, p.session.clone());
        match log.store.call(move |s| s.record_pickup(&p)).await {
            Ok(_) => tracing::info!(
                board = %log.board,
                agent = %log.agent,
                %card,
                lease_epoch = epoch,
                %session,
                "mcp proxy: the session claimed a card; recorded the pickup"
            ),
            Err(e) => tracing::warn!(
                board = %log.board,
                agent = %log.agent,
                %card,
                error = %e,
                "mcp proxy: cannot record the pickup of a claim the session made"
            ),
        }
    }
    for e in &seen.events {
        log.store.events().record(e);
    }
}

async fn handle(
    routes: Routes,
    client: reqwest::Client,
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
    let (parts, body) = req.into_parts();
    let body = match Limited::new(body, BODY_LIMIT).collect().await {
        Ok(b) => b.to_bytes(),
        Err(_) => return Ok(plain(StatusCode::PAYLOAD_TOO_LARGE, "request too large")),
    };
    let (upstream_url, token) = match &route.target {
        Target::Http { upstream, token } => (upstream, token),
        Target::Local(handler) => {
            return Ok(answer_locally(handler.as_ref(), &route, &parts.method, &body).await);
        }
    };
    let pending = (parts.method == hyper::Method::POST)
        .then(|| Pending::of(&body, &route))
        .flatten();
    let token = match token.read() {
        Ok(t) => t,
        Err(e) => {
            tracing::warn!(error = %e, "mcp proxy: cannot read the agent's board token");
            return Ok(plain(
                StatusCode::BAD_GATEWAY,
                "the daemon cannot read the board token",
            ));
        }
    };
    let mut headers = HeaderMap::new();
    copy_headers(&parts.headers, &mut headers);
    // Answers must come back readable: the proxy reads the `initialize`
    // and `claim` answers as they pass, and does not decompress.
    headers.remove(header::ACCEPT_ENCODING);
    let upstream = client
        .request(parts.method, upstream_url.as_str())
        .headers(headers)
        .bearer_auth(token.secret())
        .body(body)
        .send()
        .await;
    let upstream = match upstream {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(upstream = %upstream_url, error = %e, "mcp proxy: the board did not answer");
            return Ok(plain(StatusCode::BAD_GATEWAY, "the board did not answer"));
        }
    };
    let status = upstream.status();
    let mut response = Response::builder().status(status);
    if let Some(h) = response.headers_mut() {
        copy_headers(upstream.headers(), h);
    }
    // The session counts as connected once the board answers `initialize`
    // with a result, not on the HTTP status alone: a JSON-RPC error comes
    // with 200 too. A claim counts once the board answers it with a receipt.
    // The answer (JSON or an SSE stream) is read as it passes.
    let sse = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.trim_start()
                .get(..17)
                .is_some_and(|t| t.eq_ignore_ascii_case("text/event-stream"))
        });
    let scan = Arc::new(Mutex::new(
        pending
            .filter(|_| status.is_success())
            .map(|p| (Scan::new(sse), p)),
    ));
    let stream = upstream
        .bytes_stream()
        .map_err(|e| Box::new(e) as BoxError)
        .and_then(move |chunk| {
            let found = {
                let mut slot = scan.lock().unwrap_or_else(|e| e.into_inner());
                let mut found = Seen::default();
                if let Some((s, pending)) = slot.as_mut() {
                    let mut values = Vec::new();
                    s.feed(&chunk, &mut values);
                    for v in &values {
                        found.extend(pending.see(v, &route));
                    }
                    if pending.is_empty() || s.done || s.held() > SCAN_LIMIT {
                        *slot = None;
                    }
                }
                found
            };
            let route = route.clone();
            // The pickup is recorded before the chunk that carries the
            // receipt reaches the session.
            async move {
                if let Some(log) = route.claims.as_ref().filter(|_| !found.is_empty()) {
                    record(log, found).await;
                }
                Ok(Frame::data(chunk))
            }
        });
    let body = BodyExt::boxed(StreamBody::new(stream));
    Ok(response
        .body(body)
        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "bad upstream response")))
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

/// Answer a request on a local route: one JSON-RPC message or a batch,
/// answered in order. Marks the route connected when an `initialize` gets
/// a result, and records the claims the board committed.
async fn answer_locally(
    handler: &dyn LocalMcp,
    route: &Route,
    method: &hyper::Method,
    body: &[u8],
) -> Response<Body> {
    if method != hyper::Method::POST {
        // Stateless: no SSE stream to open and no session to end.
        let mut r = plain(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
        r.headers_mut()
            .insert(header::ALLOW, header::HeaderValue::from_static("POST"));
        return r;
    }
    let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(body) else {
        let error = serde_json::json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": {"code": -32700, "message": "parse error"},
        });
        return json_response(StatusCode::BAD_REQUEST, &error);
    };
    let pending = Pending::of(body, route);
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
    let mut pending = pending;
    for m in messages {
        let Some(a) = handler.message(m).await else {
            continue;
        };
        // Recorded as each answer comes, so the writes that committed are
        // recorded even if the session goes before the batch ends.
        if let Some(pending) = pending.as_mut() {
            let found = pending.see(&a, route);
            if let Some(log) = route.claims.as_ref().filter(|_| !found.is_empty()) {
                record(log, found).await;
            }
        }
        answers.push(a);
    }
    match (answers.len(), batch) {
        (0, _) => {
            let mut r = Response::new(
                Full::new(Bytes::new())
                    .map_err(|never| match never {})
                    .boxed(),
            );
            *r.status_mut() = StatusCode::ACCEPTED;
            r
        }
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

    /// Feed `answer` to a scan `size` bytes at a time: the outcome of the
    /// request with `id`, `Some(false)` when a JSON body ended without it.
    fn scan_by(size: usize, id: serde_json::Value, sse: bool, answer: &[u8]) -> Option<bool> {
        let mut s = Scan::new(sse);
        for c in answer.chunks(size) {
            let mut out = Vec::new();
            s.feed(c, &mut out);
            if let Some(o) = out.iter().find_map(|v| init_outcome(v, &id)) {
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
