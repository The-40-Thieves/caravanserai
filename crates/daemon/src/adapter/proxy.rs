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
//! Requests and responses pass through unchanged otherwise, response bodies
//! streamed, so Streamable HTTP's SSE answers work.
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
use std::sync::{Arc, Mutex};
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
use crate::federation::mcp::LocalMcp;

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

struct Route {
    target: Target,
    connected: watch::Sender<bool>,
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
}

impl Registration {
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
    /// the token from `token`.
    pub fn register(&self, upstream: String, token: TokenSource) -> Result<Registration, String> {
        self.add(Target::Http { upstream, token })
    }

    /// A new way in that `handler` answers in this process.
    pub fn register_local(&self, handler: Arc<dyn LocalMcp>) -> Result<Registration, String> {
        self.add(Target::Local(handler))
    }

    fn add(&self, target: Target) -> Result<Registration, String> {
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|e| format!("mcp proxy: no randomness: {e}"))?;
        let secret: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let (connected, rx) = watch::channel(false);
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(secret.clone(), Arc::new(Route { target, connected }));
        Ok(Registration {
            url: format!("http://{}/mcp", self.addr),
            secret,
            connected: rx,
            routes: self.routes.clone(),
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

/// The id of the `initialize` request in a JSON-RPC body (one message or a
/// batch), if it holds one.
fn initialize_id(body: &[u8]) -> Option<serde_json::Value> {
    let v = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    let init = |m: &serde_json::Value| {
        (m.get("method").and_then(|x| x.as_str()) == Some("initialize"))
            .then(|| m.get("id").cloned())
            .flatten()
    };
    match &v {
        serde_json::Value::Array(batch) => batch.iter().find_map(init),
        m => init(m),
    }
}

/// How much of an `initialize` answer is read looking for its outcome.
const INIT_SCAN_LIMIT: usize = 256 * 1024;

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

/// Reads an `initialize` answer as it streams through the proxy, looking at
/// each byte once. An SSE stream is read line by line (CR, LF or CRLF), its
/// `data:` lines joined into one payload per event; a JSON body is tracked
/// by nesting until its top-level value closes, then parsed once. Without
/// an SSE content type, the first byte that is not white space decides:
/// `{` or `[` starts JSON, anything else an SSE stream.
const BOM: &[u8] = b"\xef\xbb\xbf";

struct InitScan {
    id: serde_json::Value,
    /// `Some(true)` for SSE, `Some(false)` for JSON, `None` until known.
    sse: Option<bool>,
    buf: Vec<u8>,
    /// Bytes of `buf` already looked at.
    pos: usize,
    /// Start of the SSE line in progress.
    line: usize,
    /// The last line ended with CR, so an LF right after belongs to it.
    after_cr: bool,
    /// The data of the SSE event in progress.
    data: Option<Vec<u8>>,
    depth: usize,
    in_string: bool,
    escaped: bool,
}

impl InitScan {
    fn new(id: serde_json::Value, sse: bool) -> InitScan {
        InitScan {
            id,
            sse: sse.then_some(true),
            buf: Vec::new(),
            pos: 0,
            line: 0,
            after_cr: false,
            data: None,
            depth: 0,
            in_string: false,
            escaped: false,
        }
    }

    /// Add a chunk. `Some(outcome)` once the answer to `initialize` is
    /// read; `None` while it is still to come.
    fn feed(&mut self, chunk: &[u8]) -> Option<bool> {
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
                        return None;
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
                if let Some(o) = self.sse_byte(i, b) {
                    return Some(o);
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
                        // The whole answer is here: no result for initialize
                        // in it (or not JSON) is not a connection.
                        // From the first byte that is not white space or a
                        // BOM, where the scan decided on JSON.
                        let v = serde_json::from_slice(&self.buf[self.line..=i]).ok();
                        return Some(v.and_then(|v| init_outcome(&v, &self.id)).unwrap_or(false));
                    }
                }
                _ => {}
            }
        }
        None
    }

    /// One byte of an SSE stream at `i`: ends a line at CR, LF or CRLF, and
    /// an event at a blank line, when its joined data is checked.
    fn sse_byte(&mut self, i: usize, b: u8) -> Option<bool> {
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
        if self.line == 0 {
            // A stream may open with one UTF-8 BOM, which is not part of
            // the first field.
            line = line.strip_prefix(BOM).unwrap_or(line);
        }
        self.line = i + 1;
        if line.is_empty() {
            let mut data = self.data.take()?;
            data.pop(); // the LF after the last data line
            let v = serde_json::from_slice::<serde_json::Value>(&data).ok()?;
            return init_outcome(&v, &self.id);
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
            return Ok(
                answer_locally(handler.as_ref(), &route.connected, &parts.method, &body).await,
            );
        }
    };
    let init_id = (parts.method == hyper::Method::POST)
        .then(|| initialize_id(&body))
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
    // answer as it passes, and does not decompress.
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
    // with 200 too. The answer (JSON or an SSE stream) is read as it passes.
    let sse = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.trim_start()
                .get(..17)
                .is_some_and(|t| t.eq_ignore_ascii_case("text/event-stream"))
        });
    let mut scan = init_id
        .filter(|_| status.is_success())
        .map(|id| InitScan::new(id, sse));
    let connected = route.connected.clone();
    let stream = upstream
        .bytes_stream()
        .map_ok(move |chunk| {
            if let Some(s) = scan.as_mut() {
                match s.feed(&chunk) {
                    Some(ok) => {
                        if ok {
                            connected.send_replace(true);
                        }
                        scan = None;
                    }
                    None if s.buf.len() > INIT_SCAN_LIMIT => scan = None,
                    None => {}
                }
            }
            Frame::data(chunk)
        })
        .map_err(|e| Box::new(e) as BoxError);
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
/// a result.
async fn answer_locally(
    handler: &dyn LocalMcp,
    connected: &watch::Sender<bool>,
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
    let init_id = initialize_id(body);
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
        if let Some(a) = handler.message(m).await {
            answers.push(a);
        }
    }
    if let Some(id) = &init_id {
        let all = serde_json::Value::Array(answers.clone());
        if init_outcome(&all, id) == Some(true) {
            connected.send_replace(true);
        }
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

    #[test]
    fn initialize_is_found_alone_or_in_a_batch() {
        assert_eq!(
            initialize_id(br#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#),
            Some(serde_json::json!(1))
        );
        assert_eq!(
            initialize_id(br#"[{"id":"p","method":"ping"},{"id":"i","method":"initialize"}]"#),
            Some(serde_json::json!("i"))
        );
        assert_eq!(initialize_id(br#"{"id":1,"method":"tools/list"}"#), None);
        assert_eq!(initialize_id(b"not json"), None);
    }

    /// Feed `answer` to a scan a few bytes at a time.
    fn scan(id: serde_json::Value, sse: bool, answer: &[u8]) -> Option<bool> {
        let mut s = InitScan::new(id, sse);
        answer.chunks(3).find_map(|c| s.feed(c))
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
        let mut s = InitScan::new(one.clone(), false);
        assert_eq!(json_bom.chunks(1).find_map(|c| s.feed(c)), Some(true));
        let late = b"\r\n\ndata: {\"id\":1,\"result\":{}}\n\n";
        assert_eq!(scan(one, false, late), Some(true));
    }
}
