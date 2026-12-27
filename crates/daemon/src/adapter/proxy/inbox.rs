//! The checks on the inbox pages a session reads over HTTP.
//!
//! A page gets the checks the daemon runs on its own ones (spec section 8.5,
//! [`crate::receipts::check_page`]) before the session sees it, so the answer
//! to a request that holds an `inbox` call is held while it is read: a JSON
//! body whole, an SSE stream one event at a time. What passes goes on byte
//! for byte. A page that fails, or an answer that cannot be read, becomes a
//! JSON-RPC error. A page that passes is read for ended leases first
//! ([`end_lost_leases`]). An answer that cannot be read while a write in it is still
//! unanswered breaks off instead, as on any other request.
//!
//! The answer is read as strictly as an envelope is: one that another parser
//! could read otherwise, such as one with a repeated member name, is refused,
//! since the session is given the bytes and not what was read from them.
//!
//! A page is closed (spec section 15.1), so the answer to an argument that a
//! later home offers could be a page this daemon refuses. A call with such an
//! argument is refused before it is sent ([`unknown_argument`]).

use std::sync::Arc;

use bytes::Bytes;
use futures::stream;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::Frame;
use hyper::{Response, StatusCode, header};
use serde_json::{Value, json};

use super::{
    BOM, Body, BoxError, ClaimLog, HOLD_LIMIT, Pending, Route, Scan, UNRECORDED, accepted,
    answer_headers, end_lost_leases, json_response, plain, record, same_id,
};
use crate::adapter::log_text;
use crate::api::{InboxPage, Refusal};
use crate::federation::mcp;
use crate::json;
use crate::receipts::{check_page, noted};
use crate::store::StoreError;

/// The messages in a JSON-RPC value: one, or a batch.
fn messages(v: &Value) -> &[Value] {
    match v {
        Value::Array(batch) => batch,
        m => std::slice::from_ref(m),
    }
}

/// Whether `m` is a request for the `inbox` tool.
pub(super) fn is_call(m: &Value) -> bool {
    m["method"].as_str() == Some("tools/call") && m["params"]["name"].as_str() == Some("inbox")
}

/// The answer to a request in which an `inbox` call has an argument this
/// daemon does not know: the refusal of a home that does not know it either.
/// Nothing of the request is sent then, so the rest of a batch gets an error.
/// `None` when there is no such call.
pub(super) fn unknown_argument(asked: &Value) -> Option<Response<Body>> {
    let refusal = |m: &Value| {
        // Arguments that are no object are the home's to refuse.
        let args = m["params"]["arguments"]
            .as_object()
            .filter(|_| is_call(m))?;
        mcp::unknown_argument("inbox", args)
    };
    let all = messages(asked);
    if !all.iter().any(|m| refusal(m).is_some()) {
        return None;
    }
    let answers: Vec<Value> = all
        .iter()
        .filter(|m| m.get("method").is_some())
        .filter_map(|m| {
            let mut answer = json!({ "jsonrpc": "2.0", "id": m.get("id")? });
            match refusal(m) {
                Some(refused) => answer["result"] = mcp::tool_result(refused, true),
                None => {
                    answer["error"] = json!({
                        "code": -32600,
                        "message": "not sent: an inbox call in this batch has an unknown argument",
                    });
                }
            }
            Some(answer)
        })
        .collect();
    Some(if answers.is_empty() {
        accepted()
    } else if asked.is_array() {
        json_response(StatusCode::OK, &Value::Array(answers))
    } else {
        in_place(answers)
    })
}

/// Check one answer that has a result: a refusal, or a page that passes
/// every check, told the same way in each of its parts. The leases such a page
/// shows are gone are dealt with. `noted` is from before it was asked for.
async fn check(
    result: &Value,
    noted: Option<(String, i64)>,
    route: &Arc<Route>,
    log: &ClaimLog,
) -> Result<(), String> {
    let blocks = match result.get("content") {
        None => &[][..],
        Some(Value::Array(blocks)) => blocks,
        Some(_) => return Err("its content is not a list".into()),
    };
    let texts = blocks
        .iter()
        .map(|b| match b["type"].as_str() {
            Some("text") => b["text"].as_str(),
            _ => None,
        })
        .collect::<Option<Vec<&str>>>()
        .ok_or("its content is not only text")?;
    let structured = result.get("structuredContent").filter(|v| !v.is_null());
    if result.get("isError") == Some(&Value::Bool(true)) {
        let told = texts.iter().filter_map(|t| json::from_str(t).ok());
        return if structured
            .cloned()
            .into_iter()
            .chain(told)
            .all(|v| Refusal::from_value(&v).is_some())
        {
            Ok(())
        } else {
            Err("it is marked as an error but holds something else".into())
        };
    }
    let mut parts = texts
        .iter()
        .map(|t| json::plain(t.as_bytes()))
        .collect::<Option<Vec<Value>>>()
        .ok_or("its text is not a page")?;
    parts.extend(structured.cloned());
    let page = parts.pop().ok_or("it holds no page")?;
    if parts.iter().any(|p| *p != page) {
        return Err("its text is not the page it carries".into());
    }
    let page = check_page(
        &page,
        Some(&log.store),
        noted,
        &log.board,
        &log.board_key,
        &log.agent,
    )
    .await?;
    end_lost_leases(route.clone(), page.items).await
}

/// The answer to an `inbox` call on a local route, whose handler has checked
/// the page in it, once the leases the page shows are gone are dealt with. An
/// error in its place when they could not be.
pub(super) async fn checked(answer: Value, route: &Arc<Route>) -> Value {
    let page = answer.pointer("/result/structuredContent").cloned();
    // Anything else is a refusal or an error.
    let (Some(log), Some(Ok(page))) = (&route.claims, page.map(InboxPage::from_value)) else {
        return answer;
    };
    match end_lost_leases(route.clone(), page.items).await {
        Ok(()) => answer,
        Err(why) => error(answer["id"].clone(), &why, route, log),
    }
}

/// The error a session gets for the request `id`, which is logged.
fn error(id: Value, why: &str, route: &Route, log: &ClaimLog) -> Value {
    tracing::error!(
        board = %log.board,
        agent = %log.agent,
        session = %route.session(),
        error = ?log_text(why),
        "mcp proxy: kept an inbox answer from the session"
    );
    json!({ "jsonrpc": "2.0", "id": id, "error": {
        "code": -32603,
        "message": format!("board host failed: the board's home did not answer properly: {why}"),
    }})
}

/// The requests of a body that holds an `inbox` call, or may hold one.
#[derive(Default)]
pub(super) struct Inbox {
    /// The ids of the requests that are not `inbox` calls.
    others: Vec<Value>,
    /// The ids of every request not answered yet.
    waiting: Vec<Value>,
    /// How far the agent's deliveries were known when the request left.
    noted: Option<(String, i64)>,
}

impl Inbox {
    /// `None` when `body` holds no `inbox` call. One that cannot be read may
    /// hold one: the home's parser may take what this one does not.
    pub(super) fn of(body: &[u8]) -> Option<Inbox> {
        let Ok(v) = json::from_slice(body) else {
            return Some(Inbox::default());
        };
        let (calls, others): (Vec<&Value>, Vec<&Value>) = messages(&v)
            .iter()
            .filter(|m| m.get("method").is_some())
            .partition(|m| is_call(m));
        if calls.is_empty() {
            return None;
        }
        let ids = |ms: &[&Value]| -> Vec<Value> {
            ms.iter()
                .filter_map(|m| m.get("id").filter(|i| !i.is_null()).cloned())
                .collect()
        };
        let (calls, mut others) = (ids(&calls), ids(&others));
        // An id used twice is an `inbox` call's.
        others.retain(|i| !calls.iter().any(|c| same_id(c, i)));
        let waiting = calls.into_iter().chain(others.iter().cloned()).collect();
        Some(Inbox {
            others,
            waiting,
            noted: None,
        })
    }

    /// Note how far the agent's deliveries are known, before the request
    /// leaves.
    pub(super) async fn note(&mut self, log: &ClaimLog) -> Result<(), StoreError> {
        self.noted = noted(&log.store, &log.board, &log.agent).await?;
        Ok(())
    }

    /// The answer in place of a home's, for the reason `why`: an error for each
    /// request.
    pub(super) fn refused(&mut self, why: &str, route: &Route, log: &ClaimLog) -> Response<Body> {
        in_place(self.errors(why, route, log))
    }

    /// An error for each request not answered yet, or one that names none.
    fn errors(&mut self, why: &str, route: &Route, log: &ClaimLog) -> Vec<Value> {
        let mut ids = std::mem::take(&mut self.waiting);
        if ids.is_empty() {
            ids.push(Value::Null);
        }
        ids.into_iter()
            .map(|id| error(id, why, route, log))
            .collect()
    }

    /// Check a JSON-RPC value from the answer. `Some` is what the session
    /// gets in its place. Every result counts as a page, except one for a
    /// request known to be another.
    async fn judge(&mut self, v: &Value, route: &Arc<Route>, log: &ClaimLog) -> Option<Value> {
        let mut out = Vec::with_capacity(messages(v).len());
        let mut replaced = false;
        for m in messages(v) {
            let id = m.get("id").cloned().unwrap_or(Value::Null);
            self.waiting.retain(|w| !same_id(w, &id));
            let result = m.get("result").filter(|r| !r.is_null());
            let failed = match result {
                Some(r) if !self.others.iter().any(|o| same_id(o, &id)) => {
                    check(r, self.noted.clone(), route, log).await.err()
                }
                _ => None,
            };
            out.push(match failed {
                Some(why) => {
                    replaced = true;
                    error(id, &why, route, log)
                }
                None => m.clone(),
            });
        }
        replaced.then(|| match v {
            Value::Array(_) => Value::Array(out),
            _ => out.remove(0),
        })
    }
}

/// Everything about the request an answer is for.
struct Asked {
    inbox: Inbox,
    pending: Option<Pending>,
    route: Arc<Route>,
    log: ClaimLog,
}

impl Asked {
    /// Read one JSON-RPC value from the answer: record the writes it
    /// answers, then check it. `Ok(Some)` is what the session gets in its
    /// place, `Err` a write that could not be recorded.
    async fn read(&mut self, v: &Value) -> Result<Option<Value>, BoxError> {
        if let Some(pending) = self.pending.as_mut() {
            let found = pending.see(v, &self.route);
            if !found.is_empty() {
                record(self.route.clone(), found).await?;
            }
        }
        Ok(self.inbox.judge(v, &self.route, &self.log).await)
    }

    fn errors(&mut self, why: &str) -> Vec<Value> {
        self.inbox.errors(why, &self.route, &self.log)
    }

    /// Nothing more of the answer can be read, for the reason `why`. Err when
    /// a write in it is still unanswered.
    fn ended(&self, why: &str) -> Result<(), BoxError> {
        match &self.pending {
            Some(pending) => pending.ended(why, &self.route),
            None => Ok(()),
        }
    }

    /// The connection to the board broke in the middle of the answer.
    fn broke_off(&self, cause: &reqwest::Error) {
        if let Some(pending) = &self.pending {
            pending.broke_off(cause, &self.route);
        }
    }

    /// The answer in place of a JSON body that could not be read.
    fn unread(&mut self, why: &str) -> Response<Body> {
        match self.ended(why) {
            Ok(()) => in_place(self.errors(why)),
            Err(_) => plain(StatusCode::INTERNAL_SERVER_ERROR, UNRECORDED),
        }
    }
}

/// Pass on `upstream`, a home's successful answer to a request with an
/// `inbox` call, with every page in it checked.
pub(super) async fn answer(
    upstream: reqwest::Response,
    sse: bool,
    inbox: Inbox,
    pending: Option<Pending>,
    route: Arc<Route>,
    log: ClaimLog,
) -> Response<Body> {
    let mut asked = Asked {
        inbox,
        pending,
        route,
        log,
    };
    // The proxy asks for none: it does not decompress.
    let encoded = upstream
        .headers()
        .get_all(header::CONTENT_ENCODING)
        .iter()
        .any(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"));
    let mut response = Response::builder().status(upstream.status());
    if let Some(h) = response.headers_mut() {
        answer_headers(upstream.headers(), h);
        if encoded {
            h.remove(header::CONTENT_ENCODING);
        }
    }
    let body = if sse {
        events(upstream, asked, encoded)
    } else {
        let read = if encoded {
            Err("it is compressed")
        } else {
            match whole(upstream).await {
                Ok(read) => read,
                Err(e) => {
                    tracing::warn!(error = %e, "mcp proxy: the board's answer broke off");
                    asked.broke_off(&e);
                    return plain(StatusCode::BAD_GATEWAY, "the board did not answer");
                }
            }
        };
        match read {
            // An answer to notifications alone.
            Ok(bytes) if bytes.is_empty() => match asked.ended("it is empty") {
                Ok(()) => full(bytes),
                Err(_) => return plain(StatusCode::INTERNAL_SERVER_ERROR, UNRECORDED),
            },
            Ok(bytes) => match json::plain(bytes.strip_prefix(BOM).unwrap_or(&bytes)) {
                Some(v) => match asked.read(&v).await.and_then(|instead| {
                    asked.ended("it ended")?;
                    Ok(instead)
                }) {
                    Ok(None) => full(bytes),
                    Ok(Some(instead)) => full(instead.to_string().into()),
                    Err(_) => return plain(StatusCode::INTERNAL_SERVER_ERROR, UNRECORDED),
                },
                None => return asked.unread("it is not plain JSON"),
            },
            Err(why) => return asked.unread(why),
        }
    };
    response
        .body(body)
        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "bad upstream response"))
}

fn full(bytes: Bytes) -> Body {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

/// A JSON answer of `errors` alone.
fn in_place(mut errors: Vec<Value>) -> Response<Body> {
    let v = match errors.len() {
        1 => errors.remove(0),
        _ => Value::Array(errors),
    };
    json_response(StatusCode::OK, &v)
}

/// A JSON body, or why it cannot be held.
async fn whole(
    mut upstream: reqwest::Response,
) -> Result<Result<Bytes, &'static str>, reqwest::Error> {
    let mut held = Vec::new();
    while let Some(chunk) = upstream.chunk().await? {
        if held.len() + chunk.len() > HOLD_LIMIT {
            return Ok(Err("it is too large"));
        }
        held.extend_from_slice(&chunk);
    }
    Ok(Ok(held.into()))
}

/// An SSE stream being checked.
struct Events {
    upstream: reqwest::Response,
    asked: Asked,
    scan: Scan,
    /// The bytes of the event in progress, as they came.
    raw: Vec<u8>,
    /// The body is compressed, so nothing of it can be read.
    encoded: bool,
    /// The stream cannot be read on: nothing more of it is passed.
    ended: bool,
}

fn event(v: &Value) -> Vec<u8> {
    format!("event: message\ndata: {v}\n\n").into_bytes()
}

impl Events {
    /// End the stream with an error for each request still waiting, or break
    /// it off when one of them is a write.
    fn end(&mut self, why: &str, out: &mut Vec<u8>) -> Result<(), BoxError> {
        self.asked.ended(why)?;
        self.ended = true;
        self.raw.clear();
        for e in self.asked.errors(why) {
            out.extend(event(&e));
        }
        Ok(())
    }

    /// Read a chunk; what the session gets of it goes to `out`.
    async fn feed(&mut self, chunk: &[u8], out: &mut Vec<u8>) -> Result<(), BoxError> {
        // By line, so that at most one event ends in each piece.
        for piece in chunk.split_inclusive(|b| matches!(b, b'\r' | b'\n')) {
            self.raw.extend_from_slice(piece);
            let mut got = Vec::new();
            self.scan.feed(piece, &mut got);
            match got.pop() {
                Some(data) if !data.is_empty() => {
                    let Some(v) = json::plain(&data) else {
                        return self.end("it is not plain JSON", out);
                    };
                    if let Some(instead) = self.asked.read(&v).await? {
                        self.raw = event(&instead);
                    }
                    out.append(&mut self.raw);
                }
                // A whole line that belongs to no data yet, or an event
                // without any.
                _ if self.scan.held() == 0 => out.append(&mut self.raw),
                _ if self.raw.len() > HOLD_LIMIT => {
                    return self.end("it is too large", out);
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// `upstream`'s SSE stream, each event checked before it is passed on.
fn events(upstream: reqwest::Response, asked: Asked, encoded: bool) -> Body {
    let events = Events {
        upstream,
        asked,
        scan: Scan::new(true),
        raw: Vec::new(),
        encoded,
        ended: false,
    };
    let checked = stream::try_unfold(events, |mut events| async move {
        let mut out = Vec::new();
        while out.is_empty() && !events.ended {
            if events.encoded {
                events.end("it is compressed", &mut out)?;
                break;
            }
            let chunk = events.upstream.chunk().await;
            match chunk.inspect_err(|e| events.asked.broke_off(e))? {
                Some(chunk) => events.feed(&chunk, &mut out).await?,
                // An event the stream ends inside of is not one.
                None if events.raw.is_empty() => {
                    events.asked.ended("it ended")?;
                    events.ended = true;
                }
                None => events.end("it broke off", &mut out)?,
            }
        }
        Ok::<_, BoxError>((!out.is_empty()).then(|| (Frame::data(Bytes::from(out)), events)))
    });
    BodyExt::boxed(StreamBody::new(checked))
}
