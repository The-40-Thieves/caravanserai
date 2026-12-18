//! Claims a spawned session makes through the daemon's MCP proxy record a
//! pickup, so the pre-push guard and F-09 run stopping cover them.

mod common;

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy, Registration};
use caravanserai_daemon::config::TokenSource;
use caravanserai_daemon::events::{EventLog, EventLogConfig};
use caravanserai_daemon::federation::mcp::LocalMcp;
use caravanserai_daemon::guard::{Binding, held_pickup};
use caravanserai_daemon::store::Store;
use common::{B, board_key, h, other_prev, sign_receipt};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::net::TcpListener;

const AGENT: &str = "codex@cave";
const CARD: &str = "THE-7";
const SESSION: &str = "acp-sess-1";
/// The seed of the ticket's board key.
const TICKET_KEY: u8 = 7;

/// How the fake board answers a `claim`.
#[derive(Clone, Copy, PartialEq)]
enum Reply {
    /// A receipt signed by the board key of this seed.
    Signed(u8),
    /// A `not_ready` refusal.
    Refused,
}

/// The board's answer to one JSON-RPC message.
fn answer(m: &Value, reply: Reply) -> Option<Value> {
    let id = m.get("id")?.clone();
    if m["method"] == "initialize" {
        return Some(json!({ "jsonrpc": "2.0", "id": id, "result": { "protocolVersion": "x" } }));
    }
    let tool = m["params"]["name"].as_str().unwrap_or("");
    if m["method"] != "tools/call" || !matches!(tool, "claim" | "transition" | "send") {
        return Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} }));
    }
    let args = &m["params"]["arguments"];
    let structured = match reply {
        Reply::Refused => {
            let body = json!({ "error": "not_ready", "message": "the card is not ready" });
            return Some(json!({ "jsonrpc": "2.0", "id": id, "result": {
                "content": [{ "type": "text", "text": body.to_string() }],
                "structuredContent": body, "isError": true
            }}));
        }
        Reply::Signed(seed) => {
            let (k, key) = board_key(seed);
            if tool == "send" {
                let mut envelope = args["envelope"].clone();
                envelope["sender"] = json!(AGENT);
                return Some(signed_answer(
                    id,
                    sign_receipt(
                        &k,
                        &json!({
                            "v": 1, "board": B, "seq": 43, "sender": AGENT,
                            "message_id": envelope["message_id"], "envelope": h(&envelope),
                            "prev": other_prev(),
                            "committed_at": 1_797_035_468_175_i64, "key": key
                        }),
                    ),
                ));
            }
            let envelope = json!({
                "v": 1, "board": args["board"], "message_id": args["message_id"],
                "sender": AGENT, "recipient": "@board", "kind": format!("card.{tool}"),
                "card": { "id": args["card_id"], "generation": args["generation"] },
                "payload": {}
            });
            sign_receipt(
                &k,
                &json!({
                    "v": 1, "board": B, "seq": 41, "sender": AGENT,
                    "message_id": args["message_id"], "envelope": h(&envelope),
                    "prev": other_prev(),
                    "card": { "id": args["card_id"], "generation": args["generation"], "lease_epoch": 5 },
                    "committed_at": 1_797_035_468_174_i64, "key": key
                }),
            )
        }
    };
    Some(signed_answer(id, structured))
}

/// A tool result carrying `structured`.
fn signed_answer(id: Value, structured: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": {
        "content": [{ "type": "text", "text": structured.to_string() }],
        "structuredContent": structured, "isError": false
    }})
}

/// The board's answer to a request body: one message or a batch.
fn answer_body(body: &Value, reply: Reply) -> Value {
    match body {
        Value::Array(batch) => {
            Value::Array(batch.iter().filter_map(|m| answer(m, reply)).collect())
        }
        m => answer(m, reply).unwrap_or(Value::Null),
    }
}

/// A fake board's `/mcp`: answers as JSON, or as an SSE stream with each
/// answer in its own event.
async fn fake_board(reply: Reply, sse: bool) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let service =
                    hyper::service::service_fn(move |req: Request<Incoming>| async move {
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let value: Value = serde_json::from_slice(&body).unwrap();
                        let answers = answer_body(&value, reply);
                        let (kind, text) = if sse {
                            let events: Vec<Value> = match answers {
                                Value::Array(a) => a,
                                one => vec![one],
                            };
                            let text: String = events
                                .iter()
                                .map(|e| format!("event: message\r\ndata: {e}\r\n\r\n"))
                                .collect();
                            ("text/event-stream", text)
                        } else {
                            ("application/json", answers.to_string())
                        };
                        let mut r = Response::new(Full::new(Bytes::from(text)));
                        r.headers_mut()
                            .insert("content-type", kind.parse().unwrap());
                        Ok::<_, Infallible>(r)
                    });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    format!("http://{addr}/mcp")
}

/// Removes its file on drop.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn token_file() -> (TokenSource, TempFile) {
    let path = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    std::fs::write(&path, "board-token").unwrap();
    (TokenSource::File(path.clone()), TempFile(path))
}

fn log(store: &Store) -> ClaimLog {
    ClaimLog {
        store: store.clone(),
        board: B.into(),
        agent: AGENT.into(),
        board_key: board_key(TICKET_KEY).1,
    }
}

fn claim_call(id: i64, message_id: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {
        "name": "claim",
        "arguments": { "board": B, "message_id": message_id, "card_id": CARD, "generation": 3 }
    }})
}

/// POST `body` as the session; the answer's bytes.
async fn post(reg: &Registration, body: &Value) -> String {
    reqwest::Client::new()
        .post(&reg.url)
        .header("authorization", reg.authorization())
        .header("accept", "application/json, text/event-stream")
        .json(body)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap()
}

/// The pickups of the card.
fn pickups(store: &Store) -> Vec<caravanserai_daemon::store::Pickup> {
    store.pickups_for_card(B, CARD).unwrap()
}

/// Register an HTTP route to a fake board answering with `reply`.
async fn http_route(
    proxy: &McpProxy,
    store: &Store,
    reply: Reply,
    sse: bool,
) -> (Registration, TempFile) {
    let upstream = fake_board(reply, sse).await;
    let (token, file) = token_file();
    let reg = proxy.register(upstream, token, Some(log(store))).unwrap();
    reg.set_session(SESSION);
    (reg, file)
}

#[tokio::test]
async fn a_signed_claim_through_the_proxy_records_one_pickup_json_or_sse() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), sse).await;

        let call = claim_call(1, "m-1");
        let text = post(&reg, &call).await;
        // The session gets the board's answer unchanged.
        let expected = answer(&call, Reply::Signed(TICKET_KEY)).unwrap();
        if sse {
            assert_eq!(text, format!("event: message\r\ndata: {expected}\r\n\r\n"));
        } else {
            assert_eq!(text, expected.to_string());
        }

        let got = pickups(&store);
        assert_eq!(got.len(), 1, "sse {sse}: {got:?}");
        let p = &got[0];
        assert_eq!(
            (p.agent.as_str(), p.session.as_str(), p.lease_epoch, p.seq),
            (AGENT, SESSION, 5, 41)
        );
        assert_eq!(p.claimed_at, 1_797_035_468_174);
        assert_eq!(p.released_at, None);
        // The pre-push guard finds the lease to check.
        let binding = Binding {
            board: B.into(),
            card: CARD.into(),
        };
        assert_eq!(held_pickup(&store, &binding).unwrap(), *p);

        // The same receipt again (a retried call) records nothing new.
        post(&reg, &call).await;
        assert_eq!(pickups(&store).len(), 1);
    }
}

#[tokio::test]
async fn a_claim_in_a_batch_with_initialize_records_and_connects() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (mut reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), sse).await;
        let batch = json!([
            { "jsonrpc": "2.0", "id": "i", "method": "initialize", "params": {} },
            { "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "ready", "arguments": {} } },
            claim_call(3, "m-3"),
        ]);
        post(&reg, &batch).await;
        assert!(
            reg.wait_connected(std::time::Duration::from_secs(1)).await,
            "sse {sse}"
        );
        assert_eq!(pickups(&store).len(), 1, "sse {sse}");
    }
}

#[tokio::test]
async fn a_refused_claim_records_nothing() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (reg, _token) = http_route(&proxy, &store, Reply::Refused, sse).await;
        let text = post(&reg, &claim_call(1, "m-1")).await;
        assert!(text.contains("not_ready"), "{text}");
        assert!(pickups(&store).is_empty(), "sse {sse}");
    }
}

#[tokio::test]
async fn a_receipt_signed_by_another_key_records_nothing() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (reg, _token) = http_route(&proxy, &store, Reply::Signed(9), sse).await;
        let text = post(&reg, &claim_call(1, "m-1")).await;
        // The session still gets the answer as the board sent it.
        assert!(text.contains("structuredContent"), "{text}");
        assert!(pickups(&store).is_empty(), "sse {sse}");
    }
}

#[tokio::test]
async fn a_claim_on_another_board_or_without_a_claim_log_records_nothing() {
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), false).await;
    let mut other = claim_call(1, "m-1");
    other["params"]["arguments"]["board"] = json!("01JF3Q2Z8X5V7W9Y0A1B2C3D4Z");
    post(&reg, &other).await;
    assert!(pickups(&store).is_empty());

    // A route registered without a claim log does not record.
    let upstream = fake_board(Reply::Signed(TICKET_KEY), false).await;
    let (token, _file) = token_file();
    let plain = proxy.register(upstream, token, None).unwrap();
    post(&plain, &claim_call(1, "m-2")).await;
    assert!(pickups(&store).is_empty());
}

/// A board answered in process, as the iroh route does.
struct LocalBoard {
    reply: Reply,
    seen: Mutex<usize>,
}

impl LocalMcp for LocalBoard {
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>> {
        *self.seen.lock().unwrap() += 1;
        let a = answer(&message, self.reply);
        Box::pin(async move { a })
    }
}

#[tokio::test]
async fn a_claim_on_a_local_route_records_a_pickup_only_when_signed() {
    for (reply, want) in [
        (Reply::Signed(TICKET_KEY), 1),
        (Reply::Signed(9), 0),
        (Reply::Refused, 0),
    ] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let board = Arc::new(LocalBoard {
            reply,
            seen: Mutex::new(0),
        });
        let reg = proxy
            .register_local(board.clone(), Some(log(&store)))
            .unwrap();
        reg.set_session(SESSION);
        let call = claim_call(1, "m-1");
        let text = post(&reg, &call).await;
        assert_eq!(text, answer(&call, reply).unwrap().to_string());
        assert_eq!(*board.seen.lock().unwrap(), 1);
        let got = pickups(&store);
        assert_eq!(got.len(), want, "{got:?}");
        if want == 1 {
            assert_eq!(got[0].session, SESSION);
            assert_eq!(got[0].lease_epoch, 5);
        }
    }
}

/// A route like [`http_route`], whose store logs events to the file returned.
async fn logged_route(
    proxy: &McpProxy,
    reply: Reply,
    sse: bool,
) -> (Registration, TempFile, Store, PathBuf) {
    let path = std::env::temp_dir()
        .join(format!("cvs-proxy-events-{}", ulid::Ulid::new()))
        .join("events.jsonl");
    let store = Store::open_in_memory()
        .unwrap()
        .with_events(EventLog::open(EventLogConfig {
            path: path.clone(),
            max_bytes: 1 << 20,
            keep: 1,
        }));
    let (reg, file) = http_route(proxy, &store, reply, sse).await;
    (reg, file, store, path)
}

fn event_lines(p: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(p)
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn transition_call(id: i64, message_id: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {
        "name": "transition",
        "arguments": { "board": B, "message_id": message_id, "card_id": CARD,
                       "generation": 3, "lease_epoch": 5, "to": "submitted", "reason": "done" }
    }})
}

fn send_call(id: i64, message_id: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {
        "name": "send",
        "arguments": { "envelope": {
            "v": 1, "board": B, "message_id": message_id, "recipient": "lead@cave",
            "kind": "message", "card": { "id": CARD },
            "payload": { "text": "a private note" }
        }}
    }})
}

#[tokio::test]
async fn every_signed_write_through_the_proxy_is_logged_as_sent() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let (reg, _token, _store, path) =
            logged_route(&proxy, Reply::Signed(TICKET_KEY), sse).await;
        let batch = json!([
            claim_call(1, "m-1"),
            transition_call(2, "m-2"),
            send_call(3, "m-3")
        ]);
        post(&reg, &batch).await;
        let mut got = event_lines(&path);
        got.sort_by_key(|e| e["message_id"].as_str().unwrap().to_owned());
        assert_eq!(got.len(), 3, "sse {sse}: {got:?}");
        let kinds: Vec<&str> = got.iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(
            kinds,
            ["card.claim", "card.transition", "message"],
            "sse {sse}"
        );
        for e in &got {
            assert_eq!(e["event"], "sent");
            assert_eq!(
                (e["agent"].as_str(), e["sender"].as_str()),
                (Some(AGENT), Some(AGENT))
            );
            assert_eq!(e["session"], SESSION);
        }
        assert_eq!(
            (got[1]["card"].as_str(), got[1]["lease_epoch"].as_i64()),
            (Some(CARD), Some(5))
        );
        assert_eq!(got[2]["recipient"], "lead@cave");
        // The receipt names no card for an agent kind; the envelope's is kept.
        assert_eq!(got[2]["card"], CARD);
        assert_eq!(got[0]["recipient"], "@board");
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(
            !text.contains("private note") && !text.contains("done"),
            "{text}"
        );
    }
}

#[tokio::test]
async fn refused_or_wrongly_signed_writes_are_not_logged() {
    for reply in [Reply::Refused, Reply::Signed(9)] {
        let proxy = McpProxy::start().await.unwrap();
        let (reg, _token, _store, path) = logged_route(&proxy, reply, false).await;
        post(
            &reg,
            &json!([transition_call(1, "m-1"), send_call(2, "m-2")]),
        )
        .await;
        assert!(event_lines(&path).is_empty());
    }
}

#[tokio::test]
async fn a_write_on_a_local_route_is_logged_when_signed() {
    let proxy = McpProxy::start().await.unwrap();
    let path = std::env::temp_dir()
        .join(format!("cvs-proxy-events-{}", ulid::Ulid::new()))
        .join("events.jsonl");
    let store = Store::open_in_memory()
        .unwrap()
        .with_events(EventLog::open(EventLogConfig {
            path: path.clone(),
            max_bytes: 1 << 20,
            keep: 1,
        }));
    let board = Arc::new(LocalBoard {
        reply: Reply::Signed(TICKET_KEY),
        seen: Mutex::new(0),
    });
    let reg = proxy.register_local(board, Some(log(&store))).unwrap();
    reg.set_session(SESSION);
    post(&reg, &transition_call(1, "m-1")).await;
    let got = event_lines(&path);
    assert_eq!(got.len(), 1, "{got:?}");
    assert_eq!(
        (got[0]["kind"].as_str(), got[0]["session"].as_str()),
        (Some("card.transition"), Some(SESSION))
    );
}
