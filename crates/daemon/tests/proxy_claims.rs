//! Claims a spawned session makes through the daemon's MCP proxy record a
//! pickup, so the pre-push guard and F-09 run stopping cover them.

mod common;

use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use caravanserai_daemon::adapter::acp::{AcpAdapter, Spawned, Spawner};
use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy, Registration};
use caravanserai_daemon::adapter::{Adapter, Router, Slots, Wake, wakes};
use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::config::{AcpWake, Permission, TokenSource};
use caravanserai_daemon::events::{EventLog, EventLogConfig};
use caravanserai_daemon::federation::mcp::LocalMcp;
use caravanserai_daemon::guard::{Binding, held_pickup};
use caravanserai_daemon::receipts::{self, Seen};
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{DispatchError, Dispatcher, Recipient, sync};
use caravanserai_daemon::{BoxFut, Endpoint};
use common::{B, board_key, h, other_prev, sign_receipt};
use futures::stream::{self, StreamExt};
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::watch;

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
                // As an object, or as JSON text.
                let mut envelope = match &args["envelope"] {
                    Value::String(s) => serde_json::from_str(s).unwrap(),
                    e => e.clone(),
                };
                envelope["sender"] = json!(AGENT);
                if envelope["kind"] == "card.claim" {
                    return Some(signed_answer(id, claim_receipt(&k, &key, &envelope)));
                }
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
            if tool == "claim" {
                return Some(signed_answer(id, claim_receipt(&k, &key, &envelope)));
            }
            sign_receipt(
                &k,
                &json!({
                    "v": 1, "board": B, "seq": 45, "sender": AGENT,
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

/// The receipt for the claim `envelope`: at seq 41, lease epoch 5.
fn claim_receipt(k: &ed25519_dalek::SigningKey, key: &str, envelope: &Value) -> Value {
    sign_receipt(
        k,
        &json!({
            "v": 1, "board": B, "seq": 41, "sender": AGENT,
            "message_id": envelope["message_id"], "envelope": h(envelope),
            "prev": other_prev(),
            "card": { "id": envelope["card"]["id"], "generation": 4, "lease_epoch": 5 },
            "committed_at": 1_797_035_468_174_i64, "key": key
        }),
    )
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
    common::write_token(&path, "board-token");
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

/// A claim made with the `send` tool, with the envelope as `form` gives it.
fn send_claim(id: i64, message_id: &str, generation: Value, form: fn(Value) -> Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {
        "name": "send",
        "arguments": { "envelope": form(json!({
            "v": 1, "board": B, "message_id": message_id, "recipient": "@board",
            "kind": "card.claim", "card": { "id": CARD, "generation": generation },
            "payload": { "lease_ms": 60_000 }
        })) }
    }})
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
        assert_eq!(held_pickup(&store, &binding, Some(AGENT)).unwrap(), *p);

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
async fn a_claim_in_a_batch_with_an_inbox_call_records() {
    for sse in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), sse).await;
        let inbox = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                            "params": { "name": "inbox", "arguments": { "board": B } } });
        let claim = claim_call(2, "m-2");
        let text = post(&reg, &json!([inbox, claim])).await;
        // The fake board's inbox answer holds no page; the claim's stands.
        assert!(text.contains("-32603"), "sse {sse}: {text}");
        let answer = answer(&claim, Reply::Signed(TICKET_KEY)).unwrap();
        assert!(text.contains(&answer.to_string()), "sse {sse}: {text}");
        assert_eq!(pickups(&store).len(), 1, "sse {sse}");

        // A receipt that cannot be recorded is not passed on.
        let store = Store::open_in_memory().unwrap();
        store
            .check_own_receipt(B, &another_receipt(41))
            .unwrap()
            .unwrap();
        let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), sse).await;
        assert_eq!(answered(&reg, &json!([inbox, claim])).await, None);
        assert!(*reg.unrecorded.borrow(), "sse {sse}");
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

/// A store that logs events to the file returned.
fn logged_store() -> (Store, PathBuf) {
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
    (store, path)
}

/// A route like [`http_route`], whose store logs events to the file returned.
async fn logged_route(
    proxy: &McpProxy,
    reply: Reply,
    sse: bool,
) -> (Registration, TempFile, Store, PathBuf) {
    let (store, path) = logged_store();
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

/// A store on disk whose pickups cannot be written until the returned
/// connection renames `away` back to `pickups`.
fn broken_store(name: &str) -> (Store, rusqlite::Connection) {
    let file = common::temp_dir(name).join("daemon.sqlite");
    let store = Store::open(&file).unwrap();
    let other = rusqlite::Connection::open(&file).unwrap();
    other
        .execute_batch("ALTER TABLE pickups RENAME TO away")
        .unwrap();
    (store, other)
}

fn mend(other: &rusqlite::Connection) {
    other
        .execute_batch("ALTER TABLE away RENAME TO pickups")
        .unwrap();
}

#[tokio::test]
async fn a_pickup_that_cannot_be_stored_at_first_is_tried_again() {
    let (store, other) = broken_store("claim-retry");
    let proxy = McpProxy::start().await.unwrap();
    let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), false).await;
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        mend(&other);
    });
    let call = claim_call(1, "m-1");
    let text = post(&reg, &call).await;
    assert_eq!(
        text,
        answer(&call, Reply::Signed(TICKET_KEY))
            .unwrap()
            .to_string()
    );
    assert_eq!(pickups(&store).len(), 1);
}

/// An ACP agent that makes `calls` through its MCP server when prompted and
/// never ends the turn. It keeps the answer each call got: the body, or `None`
/// when the answer broke off or was not a success.
fn calling_agent(calls: Vec<Value>, got: Arc<Mutex<Vec<Option<String>>>>) -> Spawner {
    prompted_agent(move |server| {
        let (calls, got) = (calls.clone(), got.clone());
        Box::pin(async move {
            for call in &calls {
                let sent = reqwest::Client::new()
                    .post(server["url"].as_str().unwrap())
                    .header(
                        "authorization",
                        server["headers"][0]["value"].as_str().unwrap(),
                    )
                    .json(call)
                    .send()
                    .await;
                let text = match sent {
                    Ok(r) if r.status().is_success() => r.text().await.ok(),
                    _ => None,
                };
                got.lock().unwrap().push(text);
            }
            false
        })
    })
}

/// An ACP agent that does `prompted` with its MCP server when prompted, which
/// says whether it then ends the turn.
fn prompted_agent<F>(prompted: F) -> Spawner
where
    F: Fn(Value) -> BoxFut<'static, bool> + Clone + Send + Sync + 'static,
{
    Arc::new(move |_cfg: &AcpWake, _wake: &Wake| {
        let (client_side, agent_side) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);
        let prompted = prompted.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            let mut server = Value::Null;
            while let Ok(Some(line)) = lines.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                match msg["method"].as_str() {
                    Some("session/new") => server = msg["params"]["mcpServers"][0].clone(),
                    Some("session/prompt") if !prompted(server.clone()).await => continue,
                    _ => {}
                }
                let reply = json!({ "jsonrpc": "2.0", "id": msg["id"], "result": {
                    "protocolVersion": 1, "sessionId": SESSION,
                    "agentCapabilities": { "mcpCapabilities": { "http": true } }
                }});
                agent_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        Ok(Spawned {
            reader: Box::new(client_read),
            writer: Box::new(client_write),
            child: None,
        })
    })
}

/// `agent`, and how many times it was started.
fn counted(agent: Spawner) -> (Spawner, Arc<AtomicUsize>) {
    let started = Arc::new(AtomicUsize::new(0));
    let count = started.clone();
    let agent: Spawner = Arc::new(move |cfg: &AcpWake, wake: &Wake| {
        count.fetch_add(1, Ordering::SeqCst);
        agent(cfg, wake)
    });
    (agent, started)
}

/// An adapter that starts agents that claim the card on a board that commits
/// their claims, and records them in `store`.
async fn claiming_adapter(
    store: &Store,
    token: TokenSource,
    got: Arc<Mutex<Vec<Option<String>>>>,
) -> AcpAdapter {
    let upstream = fake_board(Reply::Signed(TICKET_KEY), false).await;
    let agent = calling_agent(vec![claim_call(1, "m-1")], got);
    acp_adapter(store, token, upstream, agent).await
}

/// An adapter that starts sessions of `agent` on the board at `upstream`, and
/// records their claims in `store`.
async fn acp_adapter(
    store: &Store,
    token: TokenSource,
    upstream: String,
    agent: Spawner,
) -> AcpAdapter {
    limited_acp_adapter(store, token, upstream, agent, None).await
}

/// The same, with a limit on how long a turn may take.
async fn limited_acp_adapter(
    store: &Store,
    token: TokenSource,
    upstream: String,
    agent: Spawner,
    turn_timeout: Option<Duration>,
) -> AcpAdapter {
    AcpAdapter::with_spawner(
        AcpWake {
            program: "fake-agent".into(),
            args: vec![],
            cwd: std::env::temp_dir(),
            env: vec![],
            permission: Permission::Reject,
            connect_timeout: std::time::Duration::from_secs(5),
            idle_timeout: std::time::Duration::from_secs(60),
            turn_timeout,
            mcp_check: false,
        },
        McpProxy::start().await.unwrap(),
        Endpoint::new(move |_| upstream.trim_end_matches("/mcp").to_owned()),
        token,
        agent,
    )
    .record_claims(store.clone(), board_key(TICKET_KEY).1)
}

/// A wake for `card`.
fn wake_for(card: Option<&str>) -> Wake {
    let to = Recipient {
        board: B,
        agent: AGENT,
        epoch: common::EPOCH,
        home: "https://a.example/boards/x",
    };
    wakes(to, &[common::item(1, "assign", card)]).remove(0)
}

#[tokio::test]
async fn a_session_whose_claim_cannot_be_recorded_is_ended() {
    let (store, other) = broken_store("claim-lost");
    let (token, _file) = token_file();
    let got = Arc::new(Mutex::new(Vec::new()));
    let adapter = claiming_adapter(&store, token, got.clone()).await;
    let run = adapter.start(&wake_for(Some(CARD))).await.unwrap();
    // The agent never ends the turn, so only the daemon ends the run.
    tokio::time::timeout(std::time::Duration::from_secs(30), run)
        .await
        .expect("the run went on with a claim the daemon could not record");
    assert_eq!(adapter.sessions(), 0, "the session is not kept");
    // The run may end before the session has read its broken answer.
    eventually(|| !got.lock().unwrap().is_empty()).await;
    assert_eq!(
        *got.lock().unwrap(),
        [None],
        "the session did not get the claim's receipt"
    );
    mend(&other);
    assert!(pickups(&store).is_empty());
}

#[tokio::test]
async fn a_local_route_does_not_answer_a_claim_it_cannot_record() {
    let (store, _other) = broken_store("claim-local");
    let proxy = McpProxy::start().await.unwrap();
    let board = Arc::new(LocalBoard {
        reply: Reply::Signed(TICKET_KEY),
        seen: Mutex::new(0),
    });
    let reg = proxy.register_local(board, Some(log(&store))).unwrap();
    let response = reqwest::Client::new()
        .post(&reg.url)
        .header("authorization", reg.authorization())
        .json(&claim_call(1, "m-1"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 500);
}

/// Another receipt of the board at `seq` than the fake board's.
fn another_receipt(seq: i64) -> Seen {
    let (k, key) = board_key(TICKET_KEY);
    let text = sign_receipt(
        &k,
        &json!({
            "v": 1, "board": B, "seq": seq, "sender": "lead@cave", "message_id": "m-0",
            "envelope": h(&json!({})), "prev": other_prev(),
            "committed_at": 1_797_035_468_000_i64, "key": key
        }),
    )
    .to_string();
    receipts::own(&text, B, &board_key(TICKET_KEY).1).unwrap()
}

/// POST `call` as the session; the answer, or `None` when it broke off or
/// was not a success.
async fn answered(reg: &Registration, call: &Value) -> Option<String> {
    let response = reqwest::Client::new()
        .post(&reg.url)
        .header("authorization", reg.authorization())
        .json(call)
        .send()
        .await
        .ok()?;
    let ok = response.status().is_success();
    response.text().await.ok().filter(|_| ok)
}

#[tokio::test]
async fn a_write_whose_receipt_contradicts_one_seen_before_is_not_answered() {
    for sse in [false, true] {
        for (call, seq) in [
            (claim_call(1, "m-1"), 41),
            (send_call(1, "m-1"), 43),
            (transition_call(1, "m-1"), 45),
        ] {
            let proxy = McpProxy::start().await.unwrap();
            let (reg, _token, store, path) =
                logged_route(&proxy, Reply::Signed(TICKET_KEY), sse).await;
            store
                .check_own_receipt(B, &another_receipt(seq))
                .unwrap()
                .unwrap();
            assert_eq!(answered(&reg, &call).await, None, "sse {sse}: {call}");
            assert!(*reg.unrecorded.borrow(), "the session is to be ended");
            assert!(pickups(&store).is_empty());
            assert!(event_lines(&path).is_empty());
        }
    }
}

#[tokio::test]
async fn two_claims_answered_with_one_seq_leave_no_pickup() {
    // The fake board gives every claim seq 41.
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let (reg, _token) = http_route(&proxy, &store, Reply::Signed(TICKET_KEY), false).await;
    let batch = json!([claim_call(1, "m-1"), claim_call(2, "m-2")]);
    assert_eq!(answered(&reg, &batch).await, None);
    assert!(pickups(&store).is_empty());
}

#[tokio::test]
async fn a_local_route_does_not_answer_a_write_that_contradicts_a_receipt() {
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    store
        .check_own_receipt(B, &another_receipt(41))
        .unwrap()
        .unwrap();
    let board = Arc::new(LocalBoard {
        reply: Reply::Signed(TICKET_KEY),
        seen: Mutex::new(0),
    });
    let reg = proxy.register_local(board, Some(log(&store))).unwrap();
    assert_eq!(answered(&reg, &claim_call(1, "m-1")).await, None);
    assert!(*reg.unrecorded.borrow());
    assert!(pickups(&store).is_empty());
}

#[tokio::test]
async fn every_write_joins_the_receipts_seen_before() {
    // With no event log on.
    for local in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let reply = Reply::Signed(TICKET_KEY);
        let (http, _token) = http_route(&proxy, &store, reply, false).await;
        let board = Arc::new(LocalBoard {
            reply,
            seen: Mutex::new(0),
        });
        let reg = if local {
            proxy.register_local(board, Some(log(&store))).unwrap()
        } else {
            http
        };
        let batch = json!([
            claim_call(1, "m-1"),
            send_call(2, "m-2"),
            transition_call(3, "m-3")
        ]);
        assert!(answered(&reg, &batch).await.is_some());
        for seq in [41, 43, 45] {
            assert!(
                store
                    .check_own_receipt(B, &another_receipt(seq))
                    .unwrap()
                    .is_err(),
                "local {local}: the receipt at seq {seq} was not kept"
            );
        }
    }
}

#[tokio::test]
async fn a_claim_made_with_the_send_tool_records_a_pickup() {
    let object: fn(Value) -> Value = |e| e;
    let text: fn(Value) -> Value = |e| json!(e.to_string());
    let calls = [
        send_claim(1, "m-1", json!(3), object),
        send_claim(1, "m-1", json!(3), text),
        // 3.0 is the integer 3 (spec 3.1), in either tool.
        send_claim(1, "m-1", json!(3.0), object),
        send_claim(1, "m-1", json!(3.0), text),
        json!([send_call(2, "m-2"), send_claim(1, "m-1", json!(3), object)]),
        {
            let mut call = claim_call(1, "m-1");
            call["params"]["arguments"]["generation"] = json!(3.0);
            call
        },
    ];
    for local in [false, true] {
        for call in &calls {
            let proxy = McpProxy::start().await.unwrap();
            let store = Store::open_in_memory().unwrap();
            let reply = Reply::Signed(TICKET_KEY);
            let (http, _token) = http_route(&proxy, &store, reply, false).await;
            let board = Arc::new(LocalBoard {
                reply,
                seen: Mutex::new(0),
            });
            let reg = if local {
                let reg = proxy.register_local(board, Some(log(&store))).unwrap();
                reg.set_session(SESSION);
                reg
            } else {
                http
            };
            assert!(answered(&reg, call).await.is_some());
            let got = pickups(&store);
            assert_eq!(got.len(), 1, "local {local}: {call}");
            assert_eq!(
                (got[0].session.as_str(), got[0].lease_epoch, got[0].seq),
                (SESSION, 5, 41)
            );
        }
    }
}

#[tokio::test]
async fn a_request_the_daemon_cannot_read_does_not_reach_the_board() {
    let (upstream, asked) =
        board_saying("application/json", |m| vec![(Duration::ZERO, sent(m))]).await;
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let (reg, _token) = route_to(&proxy, &store, upstream);
    let call = claim_call(1, "m-1").to_string();
    // JSON.parse, say, reads the first three.
    for body in [
        call.replacen('{', "{\"n\":1e999,", 1),
        call.replacen('{', "{\"n\":\"\\ud800\",", 1),
        call.replacen(
            '{',
            &format!("{{\"n\":{}{},", "[".repeat(200), "]".repeat(200)),
            1,
        ),
        format!("{call}]"),
        String::new(),
    ] {
        let response = reqwest::Client::new()
            .post(&reg.url)
            .header("authorization", reg.authorization())
            .body(body.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 400, "{body:.80}");
        assert!(response.text().await.unwrap().contains("-32700"));
    }
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    // The call itself does.
    assert!(answered(&reg, &claim_call(1, "m-1")).await.is_some());
    assert_eq!(pickups(&store).len(), 1);
}

/// A piece of an answer's body, and the wait before it.
type Piece = (Duration, Vec<u8>);

/// A fake board's `/mcp` that answers a request with the pieces `say` gives
/// for it, as `kind`. The first one's wait comes before the status line. It
/// counts the requests it read whole.
async fn board_saying<F>(kind: &'static str, say: F) -> (String, Arc<AtomicUsize>)
where
    F: Fn(&Value) -> Vec<Piece> + Clone + Send + Sync + 'static,
{
    board_holding(kind, |_| Box::pin(async {}), say).await
}

/// A board like [`board_saying`]'s that answers a request it has counted only
/// once `held` is over.
async fn board_holding<H, F>(kind: &'static str, held: H, say: F) -> (String, Arc<AtomicUsize>)
where
    H: Fn(&Value) -> BoxFut<'static, ()> + Clone + Send + Sync + 'static,
    F: Fn(&Value) -> Vec<Piece> + Clone + Send + Sync + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    let count = asked.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (held, say, count) = (held.clone(), say.clone(), count.clone());
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (held, say, count) = (held.clone(), say.clone(), count.clone());
                    async move {
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let asked = serde_json::from_slice(&body).unwrap();
                        count.fetch_add(1, Ordering::SeqCst);
                        held(&asked).await;
                        let mut pieces = say(&asked);
                        tokio::time::sleep(std::mem::take(&mut pieces[0].0)).await;
                        let body = stream::iter(pieces).then(|(wait, bytes)| async move {
                            tokio::time::sleep(wait).await;
                            Ok::<_, Infallible>(Frame::data(Bytes::from(bytes)))
                        });
                        let mut r = Response::new(StreamBody::new(body));
                        r.headers_mut()
                            .insert("content-type", kind.parse().unwrap());
                        Ok::<_, Infallible>(r)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (format!("http://{addr}/mcp"), asked)
}

/// Wait until `opened` comes true, if there is one.
fn until(opened: Option<watch::Receiver<bool>>) -> BoxFut<'static, ()> {
    Box::pin(async move {
        if let Some(mut opened) = opened {
            opened.wait_for(|o| *o).await.unwrap();
        }
    })
}

/// A route to `upstream` that records in `store`.
fn route_to(proxy: &McpProxy, store: &Store, upstream: String) -> (Registration, TempFile) {
    let (token, file) = token_file();
    let reg = proxy.register(upstream, token, Some(log(store))).unwrap();
    reg.set_session(SESSION);
    (reg, file)
}

/// Whether `done` comes true within about 30 seconds.
async fn eventually(done: impl Fn() -> bool) -> bool {
    for _ in 0..3_000 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

/// POST `body` and close the connection once `gone` comes true, before the
/// whole answer has come.
async fn hang_up_when(reg: &Registration, body: &Value, gone: impl Fn() -> bool) {
    let mut response = Box::pin(answered(reg, body));
    tokio::select! {
        got = &mut response => panic!("answered: {got:?}"),
        gone = eventually(gone) => assert!(gone, "the request never got there"),
    }
}

fn sent(m: &Value) -> Vec<u8> {
    answer_body(m, Reply::Signed(TICKET_KEY))
        .to_string()
        .into_bytes()
}

const LATE: Duration = Duration::from_millis(500);

#[tokio::test]
async fn a_claim_is_recorded_when_the_session_hangs_up_before_the_answer() {
    let inbox = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                        "params": { "name": "inbox", "arguments": { "board": B } } });
    let claim = claim_call(1, "m-1");
    for body in [claim.clone(), json!([claim, inbox])] {
        // The whole answer comes late, or only its end does.
        for split in [0, 40] {
            let proxy = McpProxy::start().await.unwrap();
            let store = Store::open_in_memory().unwrap();
            let (upstream, asked) = board_saying("application/json", move |m| {
                let text = sent(m);
                match split {
                    0 => vec![(LATE, text)],
                    n => vec![
                        (Duration::ZERO, text[..n].to_vec()),
                        (LATE, text[n..].to_vec()),
                    ],
                }
            })
            .await;
            let (reg, _token) = route_to(&proxy, &store, upstream);
            hang_up_when(&reg, &body, || asked.load(Ordering::SeqCst) == 1).await;
            assert!(pickups(&store).is_empty(), "the answer was not late");
            assert!(
                eventually(|| pickups(&store).len() == 1).await,
                "split {split}: {body}"
            );
            assert!(!*reg.unrecorded.borrow());
        }
    }
}

/// The delivery `dseq`, committed at `seq`, that the lease at epoch 5 expired.
fn expiry(dseq: i64, seq: i64) -> InboxItem {
    let envelope = json!({
        "v": 1, "board": B, "message_id": "board.expire.x.5", "sender": "@board",
        "recipient": "@board", "kind": "card.expire", "card": { "id": CARD },
        "payload": { "lease_epoch": 5 }
    });
    let mut body = common::receipt_body(seq, &envelope, &other_prev());
    body["card"] = json!({ "id": CARD, "generation": 5, "lease_epoch": 5 });
    body["committed_at"] = json!(1_797_035_469_000_i64);
    InboxItem {
        dseq,
        receipt: sign_receipt(&board_key(TICKET_KEY).0, &body),
        envelope,
    }
}

/// Have the daemon read the agent's inbox on `board`.
async fn read_inbox(store: &Store, board: &common::FakeBoard, dispatcher: &dyn Dispatcher) {
    let key = board_key(TICKET_KEY).1;
    sync(store, board, dispatcher, B, &key, AGENT, "h")
        .await
        .unwrap();
}

/// Have the daemon read, before the claim at seq 41 is recorded, that its
/// lease expired at seq 50.
async fn read_the_expiry(store: &Store) {
    let board = common::FakeBoard::with_page(common::EPOCH, vec![expiry(1, 50)]);
    read_inbox(store, &board, &common::Recorder::default()).await;
}

#[tokio::test]
async fn a_claim_whose_loss_was_read_first_is_recorded_as_released() {
    let proxy = McpProxy::start().await.unwrap();
    let (reg, _token, store, path) = logged_route(&proxy, Reply::Signed(TICKET_KEY), false).await;
    read_the_expiry(&store).await;
    let before = event_lines(&path).len();
    // The claim did commit, so the session gets the board's answer.
    assert!(answered(&reg, &claim_call(1, "m-1")).await.is_some());
    let got = pickups(&store);
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].released_at, Some(1_797_035_469_000));
    let events: Vec<Value> = event_lines(&path).split_off(before);
    let names: Vec<_> = events.iter().map(|e| e["event"].as_str()).collect();
    assert_eq!(names, [Some("sent"), Some("released")]);
}

#[tokio::test]
async fn a_run_whose_claim_was_lost_before_it_was_recorded_is_stopped() {
    // Woken for the card, for another one, and for none.
    for (card, stopped) in [(Some(CARD), true), (Some("THE-1"), false), (None, false)] {
        let store = Store::open_in_memory().unwrap();
        read_the_expiry(&store).await;
        let (token, _file) = token_file();
        let got = Arc::new(Mutex::new(Vec::new()));
        let adapter = claiming_adapter(&store, token, got.clone()).await;
        let mut run = adapter.start(&wake_for(card)).await.unwrap();
        if stopped {
            tokio::time::timeout(std::time::Duration::from_secs(30), run)
                .await
                .expect("the run went on without its lease");
            assert_eq!(adapter.sessions(), 0, "the session is not kept");
        } else {
            while got.lock().unwrap().is_empty() {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            let wait = std::time::Duration::from_millis(100);
            assert!(tokio::time::timeout(wait, &mut run).await.is_err());
            assert_eq!(adapter.sessions(), 1);
        }
        let got = pickups(&store);
        assert_eq!(got.len(), 1);
        assert!(got[0].released_at.is_some());
    }
}

/// A session sends again a claim that was recorded for an earlier one, and the
/// board answers with the same receipt. The run goes on while the lease does,
/// and not once the daemon has read that it is gone.
#[tokio::test]
async fn a_run_that_repeats_a_claim_whose_lease_is_gone_is_stopped() {
    // Woken for the card, and for another one.
    for (card, lost, stopped) in [
        (CARD, true, true),
        (CARD, false, false),
        ("THE-1", true, false),
    ] {
        let store = Store::open_in_memory().unwrap();
        let (token, _file) = token_file();
        let got = Arc::new(Mutex::new(Vec::new()));
        let first = claiming_adapter(&store, token, got.clone()).await;
        let _run = first.start(&wake_for(Some(CARD))).await.unwrap();
        assert!(eventually(|| got.lock().unwrap().len() == 1).await);
        assert_eq!(pickups(&store)[0].released_at, None);
        if lost {
            read_the_expiry(&store).await;
            assert!(pickups(&store)[0].released_at.is_some());
        }
        let (token, _file) = token_file();
        let next = claiming_adapter(&store, token, got.clone()).await;
        let mut run = next.start(&wake_for(Some(card))).await.unwrap();
        let what = format!("card {card}, lost {lost}");
        if stopped {
            tokio::time::timeout(Duration::from_secs(30), run)
                .await
                .expect("the run went on without its lease");
            assert_eq!(next.sessions(), 0, "{what}");
        } else {
            assert!(eventually(|| got.lock().unwrap().len() == 2).await);
            let wait = Duration::from_millis(100);
            let ended = tokio::time::timeout(wait, &mut run).await;
            assert!(ended.is_err(), "{what}");
            assert_eq!(next.sessions(), 1, "{what}");
        }
        assert_eq!(pickups(&store).len(), 1, "{what}");
    }
}

/// The receipt for `call`, a claim made after the lease at epoch 5 expired:
/// at `seq`, lease epoch 6.
fn next_claim(call: &Value, seq: i64) -> Value {
    let (k, key) = board_key(TICKET_KEY);
    let args = &call["params"]["arguments"];
    let envelope = json!({
        "v": 1, "board": B, "message_id": args["message_id"], "sender": AGENT,
        "recipient": "@board", "kind": "card.claim",
        "card": { "id": CARD, "generation": args["generation"] }, "payload": {}
    });
    let mut receipt = claim_receipt(&k, &key, &envelope);
    receipt.as_object_mut().unwrap().remove("sig");
    receipt["seq"] = json!(seq);
    receipt["card"]["lease_epoch"] = json!(6);
    signed_answer(call["id"].clone(), sign_receipt(&k, &receipt))
}

#[tokio::test]
async fn a_late_answer_to_an_old_claim_ends_only_a_session_that_lost_the_card() {
    // The session that made the old claim holds the card again, or another
    // session of the agent does.
    for (holder, ends) in [(SESSION, false), ("acp-sess-2", true)] {
        let proxy = McpProxy::start().await.unwrap();
        let (store, events) = logged_store();
        let (open, opened) = watch::channel(false);
        let (upstream, asked) = board_holding(
            "application/json",
            move |m| {
                let late = m["params"]["arguments"]["message_id"] == "m-1";
                until(late.then(|| opened.clone()))
            },
            |m| {
                let late = m["params"]["arguments"]["message_id"] == "m-1";
                let next = || next_claim(m, 60).to_string().into_bytes();
                vec![(Duration::ZERO, if late { sent(m) } else { next() })]
            },
        )
        .await;
        let (reg, _token) = route_to(&proxy, &store, upstream.clone());
        reg.set_card(CARD);
        hang_up_when(&reg, &claim_call(1, "m-1"), || {
            asked.load(Ordering::SeqCst) == 1
        })
        .await;
        read_the_expiry(&store).await;

        let (token, _file) = token_file();
        let other = proxy.register(upstream, token, Some(log(&store))).unwrap();
        other.set_session(holder);
        let again = if ends { &other } else { &reg };
        assert!(answered(again, &claim_call(2, "m-2")).await.is_some());
        let held = |p: &caravanserai_daemon::store::Pickup| {
            (p.lease_epoch, p.session.as_str() == holder) == (6, true) && p.released_at.is_none()
        };
        assert!(pickups(&store).iter().any(held));

        open.send_replace(true);
        // Logged last, once the old claim is dealt with.
        let released = || {
            event_lines(&events)
                .iter()
                .any(|e| e["event"] == "released")
        };
        assert!(eventually(released).await);
        assert_eq!(*reg.unrecorded.borrow(), ends, "held by {holder}");
        let got = pickups(&store);
        assert!(got[0].released_at.is_some(), "{got:?}");
        assert!(held(&got[1]), "{got:?}");
    }
}

/// The lease of a claim ends before its answer comes, which then finds the
/// session waiting for the answer to the next one.
#[tokio::test]
async fn a_late_answer_to_a_lost_claim_leaves_a_session_that_waits_for_the_next() {
    for next in [Next::Won, Next::Refused] {
        let proxy = McpProxy::start().await.unwrap();
        let (store, events) = logged_store();
        let is_late = |m: &Value| m["params"]["arguments"]["message_id"] == "m-1";
        let gates = [watch::channel(false), watch::channel(false)];
        let [(open_late, late), (open_next, later)] = gates;
        let (upstream, asked) = board_holding(
            "application/json",
            move |m| until(Some(if is_late(m) { &late } else { &later }.clone())),
            move |m| {
                let next = || next.answer(m, 60).to_string().into_bytes();
                vec![(Duration::ZERO, if is_late(m) { sent(m) } else { next() })]
            },
        )
        .await;
        let (reg, _token) = route_to(&proxy, &store, upstream);
        reg.set_card(CARD);
        let calls = [claim_call(1, "m-1"), claim_call(2, "m-2")];
        let [first, second] = calls.each_ref().map(|c| answered(&reg, c));
        let steps = async {
            assert!(eventually(|| asked.load(Ordering::SeqCst) == 2).await);
            read_the_expiry(&store).await;
            open_late.send_replace(true);
            // Logged last, once the late answer is dealt with.
            let released = || {
                let logged = event_lines(&events);
                logged.iter().any(|e| e["event"] == "released")
            };
            assert!(eventually(released).await, "{next:?}");
            assert!(!*reg.unrecorded.borrow(), "{next:?}: ended before");
            open_next.send_replace(true);
        };
        tokio::join!(first, second, steps);
        let ends = next == Next::Refused;
        assert_eq!(*reg.unrecorded.borrow(), ends, "{next:?}");
        let open = pickups(&store)
            .iter()
            .filter(|p| p.released_at.is_none())
            .count();
        assert_eq!(open, usize::from(!ends), "{next:?}");
    }
}

fn tool_call(id: i64, name: &str, args: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": name, "arguments": args } })
}

/// The `inbox` tool's result for what `board` holds.
fn page_answer(id: Value, board: &common::FakeBoard) -> Value {
    let page = board.page.lock().unwrap().clone().unwrap();
    let items: Vec<Value> = page
        .items
        .iter()
        .map(|i| json!({ "dseq": i.dseq, "envelope": i.envelope, "receipt": i.receipt }))
        .collect();
    signed_answer(
        id,
        json!({ "epoch": page.epoch, "cursor": page.cursor, "items": items }),
    )
}

/// The daemon's next read of the inbox shows nothing of a delivery the
/// session has acked.
#[tokio::test]
async fn a_run_is_stopped_when_its_session_reads_the_end_of_its_lease_first() {
    let store = Store::open_in_memory().unwrap();
    let assign = common::item(1, "assign", Some(CARD));
    let board = common::FakeBoard::with_page(common::EPOCH, vec![assign.clone()]);
    let home = board.clone();
    let (upstream, _) = board_saying("application/json", move |m| {
        let answer = match m["params"]["name"].as_str() {
            Some("claim") => {
                // The lease ends right after the claim.
                home.set_page(common::EPOCH, vec![assign.clone(), expiry(2, 150)]);
                return vec![(Duration::ZERO, sent(m))];
            }
            Some("inbox") => page_answer(m["id"].clone(), &home),
            _ => {
                home.set_page(common::EPOCH, vec![]);
                signed_answer(
                    m["id"].clone(),
                    json!({ "epoch": common::EPOCH, "cursor": 2 }),
                )
            }
        };
        vec![(Duration::ZERO, answer.to_string().into_bytes())]
    })
    .await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let calls = vec![
        claim_call(1, "m-1"),
        tool_call(2, "inbox", json!({ "board": B })),
        tool_call(
            3,
            "ack",
            json!({ "board": B, "epoch": common::EPOCH, "through": 2 }),
        ),
    ];
    let (token, _file) = token_file();
    let adapter = acp_adapter(&store, token, upstream, calling_agent(calls, got.clone())).await;
    let slots = Arc::new(Slots::new(Arc::new(adapter)));
    let mut router = Router::new();
    router.route(B, AGENT, slots.clone());

    read_inbox(&store, &board, &router).await;
    assert_eq!(slots.busy(), 1);
    assert!(eventually(|| got.lock().unwrap().len() >= 3).await);
    // The ack, should the session have ended before it.
    board.set_page(common::EPOCH, vec![]);
    for _ in 0..3 {
        read_inbox(&store, &board, &router).await;
    }
    assert!(
        eventually(|| slots.busy() == 0).await,
        "the run goes on: {:?}",
        pickups(&store)
    );
    let released = pickups(&store)[0].released_at;
    assert_eq!(released, Some(1_797_035_469_000));
}

/// A board answered in process, that answers as this function does.
struct LocalHome<F>(F);

impl<F> LocalMcp for LocalHome<F>
where
    F: Fn(Value) -> BoxFut<'static, Option<Value>> + Send + Sync,
{
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>> {
        (self.0)(message)
    }
}

/// What the board answers to the claim a session makes once its lease expired.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Next {
    Won,
    Refused,
    /// With a receipt that another key signed.
    Unproven,
}

impl Next {
    /// The answer to `call`, committed at `seq`.
    fn answer(self, call: &Value, seq: i64) -> Value {
        match self {
            Next::Won => next_claim(call, seq),
            Next::Refused => answer(call, Reply::Refused).unwrap(),
            Next::Unproven => answer(call, Reply::Signed(9)).unwrap(),
        }
    }
}

/// The session claims its card again and reads that its old lease expired
/// before the board's answer to the claim is here.
#[tokio::test]
async fn a_session_that_claims_its_card_again_goes_on_until_that_claim_fails() {
    let cases = [Next::Won, Next::Refused, Next::Unproven]
        .into_iter()
        .flat_map(|next| {
            [
                (next, false, false),
                (next, true, false),
                (next, false, true),
            ]
        });
    for (next, local, hang_up) in cases {
        let what = format!("{next:?}, local {local}, hang up {hang_up}");
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (open, opened) = watch::channel(false);
        let is_next = |m: &Value| m["params"]["arguments"]["message_id"] == "m-2";
        let board = common::FakeBoard::with_page(common::EPOCH, vec![expiry(1, 50)]);
        let say = move |m: &Value| match m["params"]["name"].as_str() {
            Some("inbox") => page_answer(m["id"].clone(), &board),
            _ if is_next(m) => next.answer(m, 60),
            _ => answer(m, Reply::Signed(TICKET_KEY)).unwrap(),
        };
        let held = move |m: &Value| until(is_next(m).then(|| opened.clone()));
        let (reg, asked, _token) = if local {
            let asked = Arc::new(AtomicUsize::new(0));
            let count = asked.clone();
            let home = LocalHome(move |m: Value| {
                count.fetch_add(1, Ordering::SeqCst);
                let (held, say) = (held(&m), say.clone());
                Box::pin(async move {
                    held.await;
                    Some(say(&m))
                }) as BoxFut<'static, _>
            });
            let reg = proxy.register_local(Arc::new(home), Some(log(&store)));
            (reg.unwrap(), asked, None)
        } else {
            let (upstream, asked) = board_holding("application/json", held, move |m| {
                vec![(Duration::ZERO, say(m).to_string().into_bytes())]
            })
            .await;
            let (reg, token) = route_to(&proxy, &store, upstream);
            (reg, asked, Some(token))
        };
        reg.set_session(SESSION);
        reg.set_card(CARD);
        let reg = Arc::new(reg);
        let stops = Arc::new(AtomicUsize::new(0));
        let (own, count) = (Arc::downgrade(&reg), stops.clone());
        reg.set_stop(Arc::new(move |_, _, _, seq| {
            if own.upgrade().is_some_and(|r| r.claims_again(seq)) {
                return false;
            }
            count.fetch_add(1, Ordering::SeqCst);
            true
        }));
        let ended = || stops.load(Ordering::SeqCst) > 0 || *reg.unrecorded.borrow();

        assert!(answered(&reg, &claim_call(1, "m-1")).await.is_some());
        let (claim, inbox) = (
            claim_call(2, "m-2"),
            tool_call(3, "inbox", json!({ "board": B })),
        );
        let mut claiming = Box::pin(answered(&reg, &claim));
        tokio::select! {
            _ = &mut claiming => panic!("{what}: not held"),
            there = eventually(|| asked.load(Ordering::SeqCst) == 2) => assert!(there, "{what}"),
        }
        let claiming = (!hang_up).then_some(claiming);
        let page = answered(&reg, &inbox).await.unwrap();
        assert!(page.contains("card.expire"), "{what}: {page}");
        assert_eq!(
            pickups(&store)[0].released_at,
            Some(1_797_035_469_000),
            "{what}"
        );
        assert!(!ended(), "{what}: ended before the board answered");

        open.send_replace(true);
        if let Some(claiming) = claiming {
            assert!(claiming.await.is_some(), "{what}");
        }
        if next == Next::Won {
            assert!(eventually(|| pickups(&store).len() == 2).await, "{what}");
            answered(&reg, &inbox).await.unwrap();
            assert!(!ended(), "{what}: {:?}", pickups(&store));
            assert_eq!(pickups(&store)[1].released_at, None, "{what}");
        } else {
            assert!(eventually(ended).await, "{what}: goes on without a lease");
        }
    }
}

/// The same with a run, whose session or whose daemon reads the end of the
/// lease.
#[tokio::test]
async fn a_run_that_claims_its_card_again_is_stopped_only_when_that_claim_fails() {
    let cases = [Next::Won, Next::Refused].map(|n| [(n, false), (n, true)]);
    for (next, daemon_reads) in cases.into_iter().flatten() {
        let what = format!("{next:?}, the daemon reads {daemon_reads}");
        let store = Store::open_in_memory().unwrap();
        let (open, opened) = watch::channel(!daemon_reads);
        let assign = common::item(1, "assign", Some(CARD));
        let board = common::FakeBoard::with_page(common::EPOCH, vec![assign.clone()]);
        let expired = common::FakeBoard::with_page(common::EPOCH, vec![assign, expiry(2, 150)]);
        let home = expired.clone();
        let first = |m: &Value| m["params"]["arguments"]["message_id"] == "m-1";
        let (upstream, asked) = board_holding(
            "text/event-stream",
            move |m| until((!first(m)).then(|| opened.clone())),
            move |m| {
                let calls = m.as_array().map_or(std::slice::from_ref(m), Vec::as_slice);
                let events = calls.iter().map(|m| match m["params"]["name"].as_str() {
                    Some("inbox") => page_answer(m["id"].clone(), &home),
                    _ if first(m) => answer(m, Reply::Signed(TICKET_KEY)).unwrap(),
                    _ => next.answer(m, 160),
                });
                let events = events.map(|e| (Duration::ZERO, format!("data: {e}\n\n").into()));
                events.collect()
            },
        )
        .await;
        let again = claim_call(3, "m-2");
        let again = if daemon_reads {
            again
        } else {
            json!([tool_call(2, "inbox", json!({ "board": B })), again])
        };
        let got = Arc::new(Mutex::new(Vec::new()));
        let agent = calling_agent(vec![claim_call(1, "m-1"), again], got.clone());
        let (agent, started) = counted(agent);
        let (token, _file) = token_file();
        let adapter = acp_adapter(&store, token, upstream, agent).await;
        let slots = Arc::new(Slots::new(Arc::new(adapter)));
        let mut router = Router::new();
        router.route(B, AGENT, slots.clone());
        // The run ends, or another one takes its place.
        let ended = || slots.busy() == 0 || started.load(Ordering::SeqCst) > 1;

        read_inbox(&store, &board, &router).await;
        if daemon_reads {
            assert!(
                eventually(|| asked.load(Ordering::SeqCst) == 2).await,
                "{what}"
            );
            read_inbox(&store, &expired, &router).await;
            assert!(pickups(&store)[0].released_at.is_some(), "{what}");
            assert!(!ended(), "{what}: ended before the board answered");
            open.send_replace(true);
        }
        if next == Next::Won {
            assert!(
                eventually(|| got.lock().unwrap().len() == 2).await,
                "{what}"
            );
            let all = pickups(&store);
            assert!(all[0].released_at.is_some(), "{what}: {all:?}");
            assert_eq!((all[1].seq, all[1].released_at), (160, None), "{what}");
            // Time for the run to end, if anything ended it.
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(!ended(), "{what}: {all:?}");
        } else {
            assert!(eventually(ended).await, "{what}: goes on without a lease");
        }
    }
}

/// A board that answers the claim `m-1` at once, any other claim, which it
/// commits at seq 160, once `opened` comes true, and `inbox` with what `home`
/// holds.
async fn board_with_a_late_next_claim(
    opened: watch::Receiver<bool>,
    home: Arc<common::FakeBoard>,
) -> (String, Arc<AtomicUsize>) {
    let late = |m: &Value| {
        m["params"]["name"] == "claim" && m["params"]["arguments"]["message_id"] != "m-1"
    };
    let say = move |m: &Value| match m["params"]["name"].as_str() {
        Some("inbox") => page_answer(m["id"].clone(), &home),
        _ if late(m) => next_claim(m, 160),
        _ => answer(m, Reply::Signed(TICKET_KEY)).unwrap(),
    };
    board_holding(
        "application/json",
        move |m| until(late(m).then(|| opened.clone())),
        move |m| vec![(Duration::ZERO, say(m).to_string().into_bytes())],
    )
    .await
}

/// Passes what the daemon does on to a [`Router`], a stop only once `before`
/// is through.
struct StopsAfter<F>(Router, F);

impl<F: Fn() + Send + Sync> Dispatcher for StopsAfter<F> {
    fn deliver<'a>(
        &'a self,
        to: Recipient<'a>,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        self.0.deliver(to, items)
    }

    fn stop(&self, to: Recipient<'_>, card: &str, seq: i64) -> bool {
        (self.1)();
        self.0.stop(to, card, seq)
    }
}

/// The board answers the next claim once the daemon has found the old lease
/// gone, and that claim is recorded before the daemon stops the run.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_that_wins_its_card_again_just_before_the_daemon_stops_it_goes_on() {
    let store = Store::open_in_memory().unwrap();
    let (open, opened) = watch::channel(false);
    let assign = common::item(1, "assign", Some(CARD));
    let board = common::FakeBoard::with_page(common::EPOCH, vec![assign.clone()]);
    let (upstream, asked) = board_with_a_late_next_claim(opened, board.clone()).await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let calls = vec![claim_call(1, "m-1"), claim_call(2, "m-2")];
    let (agent, started) = counted(calling_agent(calls, got.clone()));
    let (token, _file) = token_file();
    let adapter = acp_adapter(&store, token, upstream, agent).await;
    let slots = Arc::new(Slots::new(Arc::new(adapter)));
    let mut router = Router::new();
    router.route(B, AGENT, slots.clone());
    let answers = got.clone();
    let dispatcher = StopsAfter(router, move || {
        open.send_replace(true);
        let answered = eventually(|| answers.lock().unwrap().len() == 2);
        let answered =
            tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(answered));
        assert!(answered, "no answer");
    });

    read_inbox(&store, &board, &dispatcher).await;
    assert!(eventually(|| asked.load(Ordering::SeqCst) == 2).await);
    board.set_page(common::EPOCH, vec![assign, expiry(2, 150)]);
    read_inbox(&store, &board, &dispatcher).await;
    let all = pickups(&store);
    assert!(all[0].released_at.is_some(), "{all:?}");
    assert_eq!((all[1].seq, all[1].released_at), (160, None));
    // Time for the run to end, if anything ended it.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(started.load(Ordering::SeqCst), 1, "another run took over");
}

/// The run on the card claims it again. Another session of the agent, whose own
/// turn is over, reads that the old lease is gone before the board answers.
#[tokio::test]
async fn a_page_another_session_reads_leaves_a_run_that_claims_its_card_again() {
    let store = Store::open_in_memory().unwrap();
    let (open, opened) = watch::channel(false);
    let assigned = [("THE-1", 1), (CARD, 2)].map(|(c, n)| common::item(n, "assign", Some(c)));
    let board = common::FakeBoard::with_page(common::EPOCH, assigned.to_vec());
    let home = common::FakeBoard::with_page(common::EPOCH, vec![expiry(3, 150)]);
    let (upstream, asked) = board_with_a_late_next_claim(opened, home).await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let server = Arc::new(Mutex::new(Value::Null));
    let to = server.clone();
    let idle = prompted_agent(move |server| {
        *to.lock().unwrap() = server;
        Box::pin(async { true })
    });
    let calls = vec![claim_call(1, "m-1"), claim_call(2, "m-2")];
    let claiming = calling_agent(calls, got.clone());
    let agent: Spawner = Arc::new(move |cfg: &AcpWake, wake: &Wake| {
        let on_card = wake.card.as_deref() == Some(CARD);
        let agent = if on_card { &claiming } else { &idle };
        agent(cfg, wake)
    });
    let (token, _file) = token_file();
    let adapter = acp_adapter(&store, token, upstream, agent).await;
    let slots = Arc::new(Slots::new(Arc::new(adapter)));
    let mut router = Router::new();
    router.route(B, AGENT, slots.clone());

    read_inbox(&store, &board, &router).await;
    assert!(eventually(|| asked.load(Ordering::SeqCst) == 2).await);
    let server = server.lock().unwrap().clone();
    let page = reqwest::Client::new()
        .post(server["url"].as_str().unwrap())
        .header(
            "authorization",
            server["headers"][0]["value"].as_str().unwrap(),
        )
        .json(&tool_call(3, "inbox", json!({ "board": B })))
        .send()
        .await
        .unwrap();
    assert!(page.text().await.unwrap().contains("card.expire"));
    assert!(pickups(&store)[0].released_at.is_some());
    // Time for the run to end, if anything ended it.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(slots.busy(), 1, "ended before the board answered");
    open.send_replace(true);
    assert!(eventually(|| got.lock().unwrap().len() == 2).await);
    let all = pickups(&store);
    assert_eq!((all[1].seq, all[1].released_at), (160, None));
    assert_eq!(slots.busy(), 1);
}

/// A session's turn ends while a claim of its card is unanswered, and the wake
/// that tells it its lease is over comes before the board answers. The wake goes
/// to that session if it wins the card, and to a new one if not.
#[tokio::test]
async fn a_wake_waits_for_the_claims_of_the_turn_before_it() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Late {
        /// The next claim, which the board refuses.
        Refused,
        /// The next claim, which the board commits.
        Won,
        /// The only claim, whose lease is over by then.
        Lost,
    }
    for late in [Late::Refused, Late::Won, Late::Lost] {
        let store = Store::open_in_memory().unwrap();
        let (open, opened) = watch::channel(false);
        let is_late = |m: &Value| m["params"]["arguments"]["message_id"] == "late";
        let (upstream, asked) = board_holding(
            "application/json",
            move |m| until(is_late(m).then(|| opened.clone())),
            move |m| {
                let answer = match late {
                    Late::Won if is_late(m) => next_claim(m, 160),
                    Late::Refused if is_late(m) => answer(m, Reply::Refused).unwrap(),
                    _ => answer(m, Reply::Signed(TICKET_KEY)).unwrap(),
                };
                vec![(Duration::ZERO, answer.to_string().into_bytes())]
            },
        )
        .await;
        let calls = match late {
            Late::Lost => vec![claim_call(1, "late")],
            _ => vec![claim_call(1, "m-1"), claim_call(2, "late")],
        };
        let claims = calls.len();
        let prompts = Arc::new(AtomicUsize::new(0));
        let (count, sent) = (prompts.clone(), asked.clone());
        let agent = prompted_agent(move |server| {
            let first = count.fetch_add(1, Ordering::SeqCst) == 0;
            let (asked, calls) = (asked.clone(), calls.clone());
            Box::pin(async move {
                if !first {
                    return false;
                }
                for (n, call) in calls.into_iter().enumerate() {
                    let request = reqwest::Client::new()
                        .post(server["url"].as_str().unwrap())
                        .header(
                            "authorization",
                            server["headers"][0]["value"].as_str().unwrap(),
                        )
                        .json(&call);
                    // It does not wait for the last answer.
                    let sent = tokio::spawn(async { request.send().await?.text().await });
                    if n + 1 < claims {
                        sent.await.unwrap().unwrap();
                    }
                }
                eventually(|| asked.load(Ordering::SeqCst) == claims).await
            })
        });
        let (agent, started) = counted(agent);
        let (token, _file) = token_file();
        let adapter = acp_adapter(&store, token, upstream, agent).await;
        let slots = Arc::new(Slots::new(Arc::new(adapter)));
        let mut router = Router::new();
        router.route(B, AGENT, slots.clone());
        let assign = common::item(1, "assign", Some(CARD));
        let board = common::FakeBoard::with_page(common::EPOCH, vec![assign.clone()]);

        read_inbox(&store, &board, &router).await;
        // The board has the last claim, and the one before is recorded.
        assert!(eventually(|| sent.load(Ordering::SeqCst) == claims).await);
        assert!(eventually(|| pickups(&store).len() == claims - 1).await);
        board.set_page(common::EPOCH, vec![assign, expiry(2, 150)]);
        read_inbox(&store, &board, &router).await;
        // Time for the wake to start, if it did not wait.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(prompts.load(Ordering::SeqCst), 1, "{late:?}");
        open.send_replace(true);
        assert!(
            eventually(|| prompts.load(Ordering::SeqCst) == 2).await,
            "{late:?}"
        );
        // Time for the run to end, if anything ended it.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let sessions = if late == Late::Won { 1 } else { 2 };
        let now = (started.load(Ordering::SeqCst), slots.busy());
        assert_eq!(now, (sessions, 1), "{late:?}");
        let held = pickups(&store).iter().any(|p| p.released_at.is_none());
        assert_eq!(held, late == Late::Won, "{late:?}");
    }
}

/// The agent ends its turn while the board has yet to answer its claim, and
/// then sends a write whose receipt cannot be trusted. The session ends at
/// once, not when the claim is answered.
#[tokio::test]
async fn a_session_that_must_end_does_not_wait_for_its_open_claims() {
    let store = Store::open_in_memory().unwrap();
    store
        .check_own_receipt(B, &another_receipt(43))
        .unwrap()
        .unwrap();
    let (_open, opened) = watch::channel(false);
    let (upstream, asked) = board_holding(
        "application/json",
        move |m| until((m["params"]["name"] == "claim").then(|| opened.clone())),
        |m| {
            let answer = answer(m, Reply::Signed(TICKET_KEY)).unwrap();
            vec![(Duration::ZERO, answer.to_string().into_bytes())]
        },
    )
    .await;
    let server = Arc::new(Mutex::new(Value::Null));
    let (seen, claimed) = (server.clone(), asked.clone());
    let agent = prompted_agent(move |server| {
        let asked = asked.clone();
        *seen.lock().unwrap() = server.clone();
        Box::pin(async move {
            tokio::spawn(call_with(server, claim_call(1, "m-1")));
            eventually(|| asked.load(Ordering::SeqCst) == 1).await
        })
    });
    let (token, _file) = token_file();
    let adapter = acp_adapter(&store, token, upstream, agent).await;
    let mut run = adapter.start(&wake_for(Some(CARD))).await.unwrap();
    assert!(eventually(|| claimed.load(Ordering::SeqCst) == 1).await);
    // Time for the turn to end.
    let early = tokio::time::timeout(Duration::from_millis(500), &mut run).await;
    assert!(early.is_err(), "the run did not wait for the claim");
    let server = server.lock().unwrap().clone();
    let write = tokio::spawn(call_with(server.clone(), send_call(2, "m-2")));
    tokio::time::timeout(Duration::from_secs(30), run)
        .await
        .expect("the run waited for the claim");
    assert_eq!(adapter.sessions(), 0, "the session is not kept");
    assert_ne!(write.await.unwrap(), Some(200));
    // Its secret no longer opens anything.
    assert_eq!(call_with(server, send_call(3, "m-3")).await, Some(401));
}

/// A turn runs into its limit while the board has yet to answer a claim made in
/// it. The run and its session end at once, and the claim is still recorded.
#[tokio::test]
async fn a_claim_open_when_its_turn_runs_too_long_is_still_recorded() {
    let store = Store::open_in_memory().unwrap();
    let (open, opened) = watch::channel(false);
    let (upstream, asked) = board_holding(
        "application/json",
        move |_| until(Some(opened.clone())),
        |m| {
            let answer = answer(m, Reply::Signed(TICKET_KEY)).unwrap();
            vec![(Duration::ZERO, answer.to_string().into_bytes())]
        },
    )
    .await;
    let agent = prompted_agent(|server| {
        Box::pin(async move {
            tokio::spawn(call_with(server, claim_call(1, "m-1")));
            false
        })
    });
    let (token, _file) = token_file();
    // Time for the claim to reach the board.
    let limit = Some(Duration::from_secs(10));
    let adapter = limited_acp_adapter(&store, token, upstream, agent, limit).await;
    let run = adapter.start(&wake_for(Some(CARD))).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), run)
        .await
        .expect("the run waited for the claim");
    assert_eq!(adapter.sessions(), 0, "the session is not kept");
    assert_eq!(asked.load(Ordering::SeqCst), 1, "the board has the claim");
    assert_eq!(pickups(&store).len(), 0);
    open.send_replace(true);
    assert!(eventually(|| pickups(&store).len() == 1).await);
}

/// POST `call` to the MCP server an agent was given; the status, or `None`
/// when the answer broke off.
async fn call_with(server: Value, call: Value) -> Option<u16> {
    let response = reqwest::Client::new()
        .post(server["url"].as_str().unwrap())
        .header(
            "authorization",
            server["headers"][0]["value"].as_str().unwrap(),
        )
        .json(&call)
        .send()
        .await
        .ok()?;
    let status = response.status().as_u16();
    response.text().await.ok().map(|_| status)
}

/// A session claims its card, gives it up and claims it again. Then the owner
/// cancels the card.
#[tokio::test]
async fn a_run_woken_with_the_loss_of_a_card_claimed_twice_goes_on() {
    let store = Store::open_in_memory().unwrap();
    let assign = common::item(1, "assign", Some(CARD));
    let mut envelope = common::envelope("card.transition", Some(CARD), "m-cancel");
    envelope["payload"] = json!({ "to": "canceled" });
    let mut body = common::receipt_body(170, &envelope, &other_prev());
    body["card"]["lease_epoch"] = json!(6);
    let cancel = InboxItem {
        dseq: 2,
        receipt: sign_receipt(&board_key(TICKET_KEY).0, &body),
        envelope,
    };
    let board = common::FakeBoard::with_page(common::EPOCH, vec![assign.clone()]);
    let home = board.clone();
    let (upstream, _) = board_saying("application/json", move |m| {
        let answer = match m["params"]["name"].as_str() {
            Some("inbox") => page_answer(m["id"].clone(), &home),
            _ if m["params"]["arguments"]["message_id"] == "m-3" => next_claim(m, 160),
            _ => answer(m, Reply::Signed(TICKET_KEY)).unwrap(),
        };
        vec![(Duration::ZERO, answer.to_string().into_bytes())]
    })
    .await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let calls = vec![
        claim_call(1, "m-1"),
        transition_call(2, "m-2"),
        claim_call(3, "m-3"),
    ];
    let first = calling_agent(calls, got.clone());
    let inbox = tool_call(1, "inbox", json!({ "board": B }));
    let next = calling_agent(vec![inbox], got.clone());
    let started = Arc::new(AtomicUsize::new(0));
    let count = started.clone();
    let agent: Spawner = Arc::new(move |cfg: &AcpWake, wake: &Wake| {
        let n = count.fetch_add(1, Ordering::SeqCst);
        let agent = if n == 0 { &first } else { &next };
        agent(cfg, wake)
    });
    let (token, _file) = token_file();
    let adapter = acp_adapter(&store, token, upstream, agent).await;
    let slots = Arc::new(Slots::new(Arc::new(adapter)));
    let mut router = Router::new();
    router.route(B, AGENT, slots.clone());

    read_inbox(&store, &board, &router).await;
    assert!(eventually(|| got.lock().unwrap().len() == 3).await);
    assert_eq!(pickups(&store).len(), 2);
    board.set_page(common::EPOCH, vec![assign, cancel]);
    read_inbox(&store, &board, &router).await;
    assert!(eventually(|| got.lock().unwrap().len() == 4).await);
    let page = got.lock().unwrap()[3].clone();
    assert!(page.is_some_and(|p| p.contains("canceled")));
    // Time for the run to end, if anything ended it.
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!((started.load(Ordering::SeqCst), slots.busy()), (2, 1));
    let all = pickups(&store);
    assert!(all.iter().all(|p| p.released_at.is_some()), "{all:?}");
}

/// A board answered in process, whose answers come late.
struct SlowLocalBoard(Arc<AtomicUsize>);

impl LocalMcp for SlowLocalBoard {
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            tokio::time::sleep(LATE).await;
            answer(&message, Reply::Signed(TICKET_KEY))
        })
    }
}

#[tokio::test]
async fn a_claim_on_a_local_route_is_recorded_when_the_session_hangs_up() {
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let asked = Arc::new(AtomicUsize::new(0));
    let board = Arc::new(SlowLocalBoard(asked.clone()));
    let reg = proxy.register_local(board, Some(log(&store))).unwrap();
    let batch = json!([claim_call(1, "m-1"), transition_call(2, "m-2")]);
    hang_up_when(&reg, &batch, || asked.load(Ordering::SeqCst) == 1).await;
    assert!(pickups(&store).is_empty(), "the answer was not late");
    assert!(eventually(|| pickups(&store).len() == 1).await);
    // The write not sent yet is not sent for a session that is gone.
    tokio::time::sleep(LATE).await;
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

/// A JavaScript home reads 9.0 as 9 and gives the id back so.
#[tokio::test]
async fn an_id_written_as_a_float_finds_its_answer() {
    for kind in ["application/json", "text/event-stream"] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (upstream, _) = board_saying(kind, move |m| {
            let mut m = m.clone();
            m["id"] = json!(m["id"].as_f64().unwrap() as i64);
            let text = String::from_utf8(sent(&m)).unwrap();
            let text = match kind {
                "application/json" => text,
                _ => format!("data: {text}\n\n"),
            };
            vec![(Duration::ZERO, text.into_bytes())]
        })
        .await;
        let (mut reg, _token) = route_to(&proxy, &store, upstream);
        let init = json!({ "jsonrpc": "2.0", "id": 8.0, "method": "initialize", "params": {} });
        assert!(answered(&reg, &init).await.is_some());
        assert!(reg.wait_connected(Duration::from_secs(1)).await, "{kind}");
        let mut call = claim_call(9, "m-1");
        call["id"] = json!(9.0);
        assert!(answered(&reg, &call).await.is_some(), "{kind}");
        assert_eq!(pickups(&store).len(), 1, "{kind}");
        assert!(!*reg.unrecorded.borrow(), "{kind}");
    }
}

fn ready_answer(id: i64, size: usize) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": { "filler": "x".repeat(size) } })
}

#[tokio::test]
async fn a_claim_in_a_batch_with_a_large_answer_is_recorded() {
    let ready = json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call",
                        "params": { "name": "ready", "arguments": {} } });
    for size in [600 << 10, 1 << 20, 8 << 20] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (upstream, _) = board_saying("application/json", move |m| {
            let claimed = answer(&m[0], Reply::Signed(TICKET_KEY)).unwrap();
            let text = json!([ready_answer(2, size), claimed]).to_string();
            vec![(Duration::ZERO, text.into_bytes())]
        })
        .await;
        let (reg, _token) = route_to(&proxy, &store, upstream);
        let text = answered(&reg, &json!([claim_call(1, "m-1"), ready])).await;
        assert!(text.unwrap().contains("message_id"), "size {size}");
        assert_eq!(pickups(&store).len(), 1, "size {size}");
        assert!(!*reg.unrecorded.borrow());
    }
}

#[tokio::test]
async fn an_answer_that_leaves_a_write_open_is_broken_off() {
    const JSON: &str = "application/json";
    const SSE: &str = "text/event-stream";
    type Say = fn(&Value) -> Vec<u8>;
    let cases: [(&str, &'static str, Say); 7] = [
        ("over 16 MiB", JSON, |m| {
            let claimed: Value = serde_json::from_slice(&sent(m)).unwrap();
            json!([ready_answer(2, 17 << 20), claimed])
                .to_string()
                .into_bytes()
        }),
        ("the answer to another request", JSON, |_| {
            ready_answer(2, 1).to_string().into_bytes()
        }),
        ("empty", JSON, |_| Vec::new()),
        ("no values", JSON, |_| b"[]".to_vec()),
        ("cut short", JSON, |m| {
            let text = sent(m);
            text[..text.len() - 1].to_vec()
        }),
        // JSON.parse, say, reads this number.
        ("not JSON to every parser", SSE, |m| {
            let text = String::from_utf8(sent(m)).unwrap();
            let text = text.replacen('{', "{\"n\":1e999,", 1);
            format!("data: {text}\n\n").into_bytes()
        }),
        ("an event with no end", SSE, |m| {
            [b"data: ".to_vec(), sent(m), b"\n".to_vec()].concat()
        }),
    ];
    let inbox = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                        "params": { "name": "inbox", "arguments": { "board": B } } });
    for (what, kind, say) in cases {
        // Alone, and beside an `inbox` call, whose answer is checked too.
        for with_inbox in [false, true] {
            let proxy = McpProxy::start().await.unwrap();
            let store = Store::open_in_memory().unwrap();
            let (upstream, _) = board_saying(kind, move |m| {
                let claim = if m.is_array() { &m[0] } else { m };
                vec![(Duration::ZERO, say(claim))]
            })
            .await;
            let (reg, _token) = route_to(&proxy, &store, upstream);
            let claim = claim_call(1, "m-1");
            let body = if with_inbox {
                json!([claim, inbox])
            } else {
                claim
            };
            let got = answered(&reg, &body).await;
            assert!(got.is_none(), "{what}, inbox {with_inbox}: answered");
            assert!(*reg.unrecorded.borrow(), "{what}, inbox {with_inbox}");
            assert!(pickups(&store).is_empty(), "{what}, inbox {with_inbox}");
        }
    }
}

#[tokio::test]
async fn an_event_without_data_does_not_break_off_a_claims_answer() {
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let (upstream, _) = board_saying("text/event-stream", |m| {
        let text = [
            b"id: 1\ndata: \n\ndata: ".to_vec(),
            sent(m),
            b"\n\n".to_vec(),
        ]
        .concat();
        vec![(Duration::ZERO, text)]
    })
    .await;
    let (reg, _token) = route_to(&proxy, &store, upstream);
    assert!(answered(&reg, &claim_call(1, "m-1")).await.is_some());
    assert_eq!(pickups(&store).len(), 1);
}

#[tokio::test]
async fn text_the_session_sent_does_not_break_a_log_line() {
    if !common::in_child("text_the_session_sent_does_not_break_a_log_line", |_| {}) {
        return;
    }
    let log = common::Log::keep();
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    // Answers that do not check out, which the proxy warns of.
    let (reg, _token) = http_route(&proxy, &store, Reply::Signed(9), false).await;
    let mut claim = claim_call(1, "m-1");
    claim["params"]["arguments"]["card_id"] = json!(format!("C\nwords-1{}", "x".repeat(100_000)));
    let mut send = send_call(2, "m-2");
    send["params"]["arguments"]["envelope"]["kind"] = json!("message\nwords-2");
    post(&reg, &json!([claim, send])).await;
    // And one whose receipt is good but names no card.
    let (upstream, _) = board_saying("application/json", |m| {
        let answer = answer(m, Reply::Signed(TICKET_KEY)).unwrap();
        let mut receipt = answer["result"]["structuredContent"].clone();
        for member in ["card", "sig"] {
            receipt.as_object_mut().unwrap().remove(member);
        }
        let receipt = sign_receipt(&board_key(TICKET_KEY).0, &receipt);
        let text = signed_answer(m["id"].clone(), receipt).to_string();
        vec![(Duration::ZERO, text.into_bytes())]
    })
    .await;
    let (reg, _token) = route_to(&proxy, &store, upstream);
    post(&reg, &claim).await;

    let text = log.text();
    for said in ["words-1", "words-2", "does not name card"] {
        assert!(text.contains(said), "{said} was not logged");
    }
    for line in text.lines() {
        assert!(!line.starts_with("words-"), "{line:.200}");
        assert!(line.len() < 200_000, "{} bytes", line.len());
    }
}

/// A board answered in process that answers once `opened` comes true. It
/// counts the messages it gets.
struct HeldLocalBoard {
    asked: Arc<AtomicUsize>,
    opened: watch::Receiver<bool>,
}

impl LocalMcp for HeldLocalBoard {
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let opened = until(Some(self.opened.clone()));
        Box::pin(async move {
            opened.await;
            answer(&message, Reply::Signed(TICKET_KEY))
        })
    }
}

#[tokio::test]
async fn a_session_has_at_most_16_writes_open_at_once() {
    for local in [false, true] {
        let proxy = McpProxy::start().await.unwrap();
        let store = Store::open_in_memory().unwrap();
        let (open, opened) = watch::channel(false);
        let held = opened.clone();
        let (upstream, asked) = board_holding(
            "application/json",
            move |_| until(Some(held.clone())),
            |m| vec![(Duration::ZERO, sent(m))],
        )
        .await;
        let (http, _token) = route_to(&proxy, &store, upstream);
        let reg = if local {
            let board = Arc::new(HeldLocalBoard {
                asked: asked.clone(),
                opened,
            });
            proxy.register_local(board, Some(log(&store))).unwrap()
        } else {
            http
        };
        let reg = Arc::new(reg);
        let calls: Vec<_> = (0..20)
            .map(|_| {
                let reg = reg.clone();
                tokio::spawn(async move { answered(&reg, &claim_call(1, "m-1")).await })
            })
            .collect();
        let asked = || asked.load(Ordering::SeqCst);
        assert!(eventually(|| asked() >= 16).await, "local {local}");
        // Time for one more to get there, if any could.
        tokio::time::sleep(LATE).await;
        assert_eq!(asked(), 16, "local {local}");

        open.send_replace(true);
        for call in calls {
            assert!(call.await.unwrap().is_some(), "local {local}");
        }
        assert_eq!(asked(), 20, "local {local}");
    }
}

/// A home that reads a request, sends `start` and closes the connection.
async fn home_breaking_after(start: String) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            let start = start.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(&mut stream).lines();
                let mut length = 0;
                while let Some(line) = lines.next_line().await.unwrap() {
                    let line = line.to_ascii_lowercase();
                    if let Some(n) = line.strip_prefix("content-length:") {
                        length = n.trim().parse().unwrap();
                    }
                    if line.is_empty() {
                        break;
                    }
                }
                let mut body = vec![0; length];
                lines.into_inner().read_exact(&mut body).await.unwrap();
                stream.write_all(start.as_bytes()).await.unwrap();
                stream.shutdown().await.unwrap();
            });
        }
    });
    format!("http://{addr}/mcp")
}

#[tokio::test]
async fn a_connection_that_breaks_before_the_answer_to_a_write_is_logged() {
    if !common::in_child(
        "a_connection_that_breaks_before_the_answer_to_a_write_is_logged",
        |_| {},
    ) {
        return;
    }
    let log = common::Log::keep();
    let proxy = McpProxy::start().await.unwrap();
    let store = Store::open_in_memory().unwrap();
    let inbox = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                        "params": { "name": "inbox", "arguments": { "board": B } } });
    let ready = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/call",
                        "params": { "name": "ready", "arguments": {} } });
    let claim = claim_call(1, "m-1");
    let started = |kind: &str| {
        // One chunk of a body that never ends.
        let head = "HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ncontent-type: ";
        format!("{head}{kind}\r\n\r\n6\r\ndata: \r\n")
    };
    let starts = [
        started("application/json"),
        started("text/event-stream"),
        // Before the answer began.
        String::new(),
    ];
    // Alone, and beside an `inbox` call, whose answer is read elsewhere.
    let writes = [claim.clone(), json!([claim, inbox])];
    let reads = [ready, inbox];
    let mut n = 0;
    for start in starts {
        let upstream = home_breaking_after(start.clone()).await;
        for (body, write) in writes
            .iter()
            .map(|w| (w, true))
            .chain(reads.iter().map(|r| (r, false)))
        {
            n += 1;
            let what = format!("{start:?}: {body}");
            let (token, _file) = token_file();
            let reg = proxy
                .register(upstream.clone(), token, Some(self::log(&store)))
                .unwrap();
            reg.set_session(&format!("sess-{n}"));
            assert_eq!(answered(&reg, body).await, None, "{what}");
            // The session may repeat the call: it is not ended.
            assert!(!*reg.unrecorded.borrow(), "{what}");
            let text = log.text();
            let errors: Vec<&str> = text
                .lines()
                .filter(|l| l.contains("ERROR") && l.contains(&format!("session=sess-{n} ")))
                .collect();
            assert_eq!(errors.len(), usize::from(write), "{what}: {errors:?}");
            for line in errors {
                assert!(line.contains(B), "{line}");
                // Why it broke, and nothing of what was sent.
                assert!(line.contains("hyper::Error"), "{line}");
                for hidden in ["m-1", CARD, "board-token"] {
                    assert!(!line.contains(hidden), "{hidden}: {line}");
                }
            }
        }
    }

    // A home that cannot be reached at all got no write.
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let upstream = format!("http://{}/mcp", listener.local_addr().unwrap());
    drop(listener);
    let (reg, _token) = route_to(&proxy, &store, upstream);
    assert_eq!(answered(&reg, &claim).await, None);
    let text = log.text();
    assert!(text.contains("the board did not answer"), "{text}");
    assert_eq!(text.matches("ERROR").count(), 6, "{text}");
}
