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

type BoxError = Box<dyn std::error::Error + Send + Sync>;
type Body = BoxBody<Bytes, BoxError>;

/// The largest request body forwarded.
const BODY_LIMIT: usize = 4 * 1024 * 1024;

struct Route {
    upstream: String,
    token: TokenSource,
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
        let mut raw = [0u8; 32];
        getrandom::fill(&mut raw).map_err(|e| format!("mcp proxy: no randomness: {e}"))?;
        let secret: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let (connected, rx) = watch::channel(false);
        self.routes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                secret.clone(),
                Arc::new(Route {
                    upstream,
                    token,
                    connected,
                }),
            );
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

/// True when a JSON-RPC body (one message or a batch) holds `initialize`.
fn is_initialize(body: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(body) else {
        return false;
    };
    let init =
        |m: &serde_json::Value| m.get("method").and_then(|x| x.as_str()) == Some("initialize");
    match &v {
        serde_json::Value::Array(batch) => batch.iter().any(init),
        m => init(m),
    }
}

/// How much of an `initialize` answer is read looking for its outcome.
const INIT_SCAN_LIMIT: usize = 256 * 1024;

/// The outcome of an `initialize` answer read so far, as a JSON body or as
/// SSE `data:` lines: `Some(true)` for a result, `Some(false)` for an error,
/// `None` while no complete message has arrived.
fn init_answer(buf: &[u8]) -> Option<bool> {
    fn outcome(v: &serde_json::Value) -> Option<bool> {
        let one = |m: &serde_json::Value| {
            let err = m.get("error").is_some_and(|e| !e.is_null());
            let ok = m.get("result").is_some_and(|r| !r.is_null());
            (err || ok).then_some(ok && !err)
        };
        match v {
            serde_json::Value::Array(batch) => batch.iter().find_map(one),
            m => one(m),
        }
    }
    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(buf) {
        return outcome(&v);
    }
    let text = match std::str::from_utf8(buf) {
        Ok(t) => t,
        // A chunk may end mid-character: read up to the last full one.
        Err(e) => std::str::from_utf8(&buf[..e.valid_up_to()]).ok()?,
    };
    text.lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .filter_map(|d| serde_json::from_str::<serde_json::Value>(d.trim()).ok())
        .find_map(|v| outcome(&v))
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
    let init = parts.method == hyper::Method::POST && is_initialize(&body);
    let token = match route.token.read() {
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
    let upstream = client
        .request(parts.method, route.upstream.as_str())
        .headers(headers)
        .bearer_auth(token.secret())
        .body(body)
        .send()
        .await;
    let upstream = match upstream {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(upstream = %route.upstream, error = %e, "mcp proxy: the board did not answer");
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
    let mut seen = (init && status.is_success()).then(Vec::new);
    let connected = route.connected.clone();
    let stream = upstream
        .bytes_stream()
        .map_ok(move |chunk| {
            if let Some(buf) = seen.as_mut() {
                buf.extend_from_slice(&chunk);
                match init_answer(buf) {
                    Some(ok) => {
                        if ok {
                            connected.send_replace(true);
                        }
                        seen = None;
                    }
                    None if buf.len() > INIT_SCAN_LIMIT => seen = None,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_is_found_alone_or_in_a_batch() {
        assert!(is_initialize(
            br#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#
        ));
        assert!(is_initialize(
            br#"[{"method":"ping"},{"method":"initialize"}]"#
        ));
        assert!(!is_initialize(br#"{"method":"tools/list"}"#));
        assert!(!is_initialize(b"not json"));
    }

    #[test]
    fn initialize_counts_as_answered_only_with_a_result() {
        assert_eq!(
            init_answer(br#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"x"}}"#),
            Some(true)
        );
        assert_eq!(
            init_answer(br#"{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"no"}}"#),
            Some(false)
        );
        let sse = b"event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}\n\n";
        assert_eq!(init_answer(sse), Some(true));
        let sse_err = b"data: {\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":1}}\n\n";
        assert_eq!(init_answer(sse_err), Some(false));
        assert_eq!(init_answer(br#"{"jsonrpc":"2.0","id":1,"res"#), None);
        assert_eq!(init_answer(b"data: {\"jsonrpc\""), None);
    }
}
