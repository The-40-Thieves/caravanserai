//! Inbox pages a spawned session reads through the daemon's MCP proxy get the
//! receipt checks (spec section 8.5) before the session sees them.

mod common;

use std::convert::Infallible;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy, Registration};
use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::config::TokenSource;
use caravanserai_daemon::federation::mcp::LocalMcp;
use caravanserai_daemon::receipts;
use caravanserai_daemon::store::{Pickup, Recorded, Store};
use caravanserai_daemon::sync::{DispatchError, Dispatcher, Recipient, sync};
use common::{B, EPOCH, FakeBoard, envelope, item, other_prev, receipt, test_key};
use http_body_util::Full;
use hyper::Response;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::net::TcpListener;

const AGENT: &str = "codex@cave";
const JSON: &str = "application/json";
const SSE: &str = "text/event-stream";

/// The headers of an answer.
type Headers = Vec<(&'static str, &'static str)>;

/// A home's `/mcp` that gives every request the same answer.
async fn home(status: u16, headers: Headers, body: Vec<u8>) -> String {
    let body = Bytes::from(body);
    home_saying(status, headers, move || body.clone()).await
}

/// A home's `/mcp` that gives each request what `say` returns then.
async fn home_saying<F>(status: u16, headers: Headers, say: F) -> String
where
    F: Fn() -> Bytes + Clone + Send + Sync + 'static,
{
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (headers, say) = (headers.clone(), say.clone());
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |_| {
                    let mut r = Response::new(Full::new(say()));
                    *r.status_mut() = hyper::StatusCode::from_u16(status).unwrap();
                    for (name, value) in &headers {
                        r.headers_mut().insert(*name, value.parse().unwrap());
                    }
                    async move { Ok::<_, Infallible>(r) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    format!("http://{addr}/mcp")
}

/// A session's way in to a home that answers `body`.
struct Session {
    reg: Registration,
    store: Store,
    _proxy: Arc<McpProxy>,
}

impl Session {
    async fn new(kind: &'static str, body: impl Into<Vec<u8>>) -> Session {
        Session::with(vec![("content-type", kind)], body).await
    }

    async fn with(headers: Headers, body: impl Into<Vec<u8>>) -> Session {
        Session::to(home(200, headers, body.into()).await).await
    }

    /// A way in to the home at `upstream`.
    async fn to(upstream: String) -> Session {
        Session::on(Ok(upstream), Store::open_in_memory().unwrap()).await
    }

    /// A way in to the home at a URL, or to one answered in process.
    async fn on(home: Result<String, Arc<dyn LocalMcp>>, store: Store) -> Session {
        let proxy = McpProxy::start().await.unwrap();
        let log = ClaimLog {
            store: store.clone(),
            board: B.into(),
            agent: AGENT.into(),
            board_key: test_key(),
        };
        let reg = match home {
            Ok(upstream) => {
                let token = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
                common::write_token(&token, "board-token");
                proxy.register(upstream, TokenSource::File(token), Some(log))
            }
            Err(local) => proxy.register_local(local, Some(log)),
        }
        .unwrap();
        Session {
            reg,
            store,
            _proxy: proxy,
        }
    }

    /// POST `body`; the status and what came back.
    async fn post(&self, body: &Value) -> (u16, String) {
        let r = self.send(body).await;
        (r.status().as_u16(), r.text().await.unwrap())
    }

    /// POST `body` with a client that follows redirects.
    async fn send(&self, body: &Value) -> reqwest::Response {
        reqwest::Client::new()
            .post(&self.reg.url)
            .header("authorization", self.reg.authorization())
            .header("accept", "application/json, text/event-stream")
            .json(body)
            .send()
            .await
            .unwrap()
    }
}

fn tool(id: i64, name: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": name, "arguments": { "board": B } } })
}

fn page(items: &[InboxItem]) -> Value {
    let items: Vec<Value> = items
        .iter()
        .map(|i| json!({ "dseq": i.dseq, "envelope": i.envelope, "receipt": i.receipt }))
        .collect();
    json!({ "epoch": EPOCH, "cursor": 0, "items": items })
}

/// The tool result that carries `structured`, as the hosts build it.
fn result(id: i64, structured: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": {
        "content": [{ "type": "text", "text": structured.to_string() }],
        "structuredContent": structured
    }})
}

fn good() -> Value {
    page(&[item(1, "assign", Some("THE-7")), item(2, "message", None)])
}

/// A page whose second envelope is not the one its receipt is for.
fn forged() -> Value {
    let mut p = good();
    p["items"][1]["envelope"]["payload"] = json!({ "text": "words the board never saw" });
    p
}

fn sse(messages: &[Value]) -> String {
    messages
        .iter()
        .map(|m| format!("event: message\r\ndata: {m}\r\n\r\n"))
        .collect()
}

/// The JSON-RPC messages in an SSE body.
fn events(text: &str) -> Vec<Value> {
    text.lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .map(|d| serde_json::from_str(d).unwrap())
        .collect()
}

/// `m` is the JSON-RPC error a session gets instead of a page.
fn assert_kept(m: &Value, id: Value) {
    assert_eq!(m["id"], id, "{m}");
    assert_eq!(m["error"]["code"], -32603, "{m}");
    assert!(m.get("result").is_none(), "{m}");
}

#[tokio::test]
async fn a_page_that_passes_reaches_the_session_unchanged() {
    for p in [good(), page(&[])] {
        let answer = result(1, &p);
        let s = Session::new(JSON, answer.to_string()).await;
        assert_eq!(
            s.post(&tool(1, "inbox")).await,
            (200, answer.to_string()),
            "json"
        );
        let stream = format!(": hello\n\n{}", sse(&[answer]));
        let s = Session::new(SSE, stream.clone()).await;
        assert_eq!(s.post(&tool(1, "inbox")).await, (200, stream), "sse");
    }
}

#[tokio::test]
async fn a_page_that_fails_a_check_is_an_error_instead() {
    let s = Session::new(JSON, result(1, &forged()).to_string()).await;
    let (status, text) = s.post(&tool(1, "inbox")).await;
    assert_eq!(status, 200);
    assert!(!text.contains("never saw"), "{text}");
    assert_kept(&serde_json::from_str(&text).unwrap(), json!(1));

    let s = Session::new(SSE, sse(&[result(1, &forged())])).await;
    let (_, text) = s.post(&tool(1, "inbox")).await;
    assert!(!text.contains("never saw"), "{text}");
    let got = events(&text);
    assert_eq!(got.len(), 1, "{text}");
    assert_kept(&got[0], json!(1));
}

#[tokio::test]
async fn a_page_is_compared_with_the_receipts_seen_before() {
    let p = page(&[item(1, "assign", Some("THE-7"))]);
    for (kind, body) in [
        (JSON, result(1, &p).to_string()),
        (SSE, sse(&[result(1, &p)])),
    ] {
        let s = Session::new(kind, body).await;
        // Another receipt at the `seq` of the page's.
        let other = receipt(102, &envelope("message", None, "m-9"), &other_prev());
        let seen = receipts::own(&other.to_string(), B, &test_key()).unwrap();
        s.store.check_own_receipt(B, &seen).unwrap().unwrap();
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.contains("-32603"), "{kind}: {text}");
        assert!(!text.contains("THE-7"), "{kind}: {text}");
    }

    // A page that passes joins them.
    let s = Session::new(JSON, result(1, &p).to_string()).await;
    s.post(&tool(1, "inbox")).await;
    let other = receipt(102, &envelope("message", None, "m-9"), &other_prev());
    let seen = receipts::own(&other.to_string(), B, &test_key()).unwrap();
    assert!(s.store.check_own_receipt(B, &seen).unwrap().is_err());
}

/// The page is on its way while the agent acks what it holds straight at the
/// home and reads newer deliveries through this machine.
#[tokio::test]
async fn a_page_that_newer_ones_overtook_passes() {
    let at = |dseq| item(dseq, "message", None);
    let read = |store: &Store, items: &[InboxItem]| {
        let page = receipts::read_page(items, B, &test_key(), AGENT).unwrap();
        store.check_receipts(B, AGENT, EPOCH, &page).unwrap()
    };
    let late = result(1, &page(&[at(3), at(4)]));
    for (kind, body) in [
        (JSON, late.to_string()),
        (SSE, sse(std::slice::from_ref(&late))),
    ] {
        let store = Store::open_in_memory().unwrap();
        read(&store, &[at(1), at(2)]).unwrap();
        let (told, seen) = (body.clone(), store.clone());
        let upstream = home_saying(200, vec![("content-type", kind)], move || {
            read(&seen, &[at(5)]).unwrap();
            told.clone().into()
        })
        .await;
        let s = Session::on(Ok(upstream), store).await;
        assert_eq!(s.post(&tool(1, "inbox")).await, (200, body), "{kind}");
        // A page asked for after a newer delivery was read is another matter:
        // what it holds from before that one was read too.
        read(&s.store, &[at(5), at(8)]).unwrap();
        let old = result(1, &page(&[at(7)]));
        let body = if kind == JSON {
            old.to_string()
        } else {
            sse(&[old])
        };
        let upstream = home(200, vec![("content-type", kind)], body.into()).await;
        let s = Session::on(Ok(upstream), s.store.clone()).await;
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.contains("-32603"), "{kind}: {text}");
        assert!(text.contains("was read before"), "{kind}: {text}");
    }
}

#[tokio::test]
async fn in_a_batch_only_the_page_that_fails_is_replaced() {
    let ready = result(2, &json!({ "cards": [] }));
    let answers = [result(1, &forged()), ready.clone(), result(3, &good())];
    let batch = json!([tool(1, "inbox"), tool(2, "ready"), tool(3, "inbox")]);

    let s = Session::new(JSON, json!(answers).to_string()).await;
    let (_, text) = s.post(&batch).await;
    let got: Vec<Value> = serde_json::from_str(&text).unwrap();
    assert_kept(&got[0], json!(1));
    assert_eq!(got[1..], answers[1..]);

    let s = Session::new(SSE, sse(&answers)).await;
    let (_, text) = s.post(&batch).await;
    let got = events(&text);
    assert_kept(&got[0], json!(1));
    assert_eq!(got[1..], answers[1..]);
}

/// A JavaScript home reads 1.0 as 1 and gives the id back so.
#[tokio::test]
async fn an_id_written_as_a_float_finds_its_answer() {
    let float = |id: f64, name: &str| {
        let mut call = tool(0, name);
        call["id"] = json!(id);
        call
    };
    let batch = json!([
        float(1.0, "inbox"),
        float(2.0, "ready"),
        float(3.0, "ready")
    ]);
    let ready = result(2, &json!({ "cards": [] }));
    // The stream breaks off before the last answer.
    let answers = [result(1, &good()), ready];
    let s = Session::new(SSE, format!("{}data: ", sse(&answers))).await;
    let (_, text) = s.post(&batch).await;
    let got = events(&text);
    assert_eq!(got[..2], answers, "{text}");
    assert_eq!(got.len(), 3, "{text}");
    assert_kept(&got[2], json!(3.0));

    // The same id twice, once as a float, is an `inbox` call's.
    let batch = json!([tool(1, "inbox"), float(1.0, "ready")]);
    let s = Session::new(JSON, json!([result(1, &forged())]).to_string()).await;
    let (_, text) = s.post(&batch).await;
    assert!(!text.contains("never saw"), "{text}");
}

#[tokio::test]
async fn an_inbox_answer_that_cannot_be_checked_is_an_error() {
    let full = result(1, &good()).to_string();
    let mut told_twice = result(1, &good());
    told_twice["result"]["content"][0]["text"] = json!(forged().to_string());
    let mut picture = result(1, &good());
    picture["result"]["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "type": "resource", "resource": { "text": "x" } }));
    let mut no_page = result(1, &good());
    no_page["result"] = json!({ "content": [{ "type": "text", "text": "a message for you" }] });
    let mut false_refusal = result(1, &forged());
    false_refusal["result"]["isError"] = json!(true);
    let mut other_id = result(1, &forged());
    other_id["id"] = json!("1");
    let twice = full.replacen("\"result\":", "\"result\":{},\"result\":", 1);
    let cut = &full[..full.len() - 1];
    let cases: Vec<(&str, Headers, Vec<u8>)> = vec![
        (
            "its text is not its page",
            vec![],
            told_twice.to_string().into(),
        ),
        ("not only text", vec![], picture.to_string().into()),
        ("no page", vec![], no_page.to_string().into()),
        (
            "a page as a refusal",
            vec![],
            false_refusal.to_string().into(),
        ),
        (
            "an id that was not asked",
            vec![],
            other_id.to_string().into(),
        ),
        ("a repeated member", vec![], twice.into()),
        ("cut short", vec![], cut.into()),
        ("more after it", vec![], format!("{full}{full}").into()),
        (
            "compressed",
            vec![("content-encoding", "gzip")],
            full.clone().into(),
        ),
        (
            "too large",
            vec![],
            format!("{full}{}", " ".repeat(17 << 20)).into(),
        ),
    ];
    for (what, extra, body) in cases {
        let mut headers = vec![("content-type", JSON)];
        headers.extend(extra.clone());
        let s = Session::with(headers, body.clone()).await;
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.len() < 1000, "json, {what}: {} bytes", text.len());
        let m: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(m["error"]["code"], -32603, "json, {what}: {m}");
        assert!(m.get("result").is_none(), "json, {what}: {m}");

        // The same as an SSE event.
        let mut headers = vec![("content-type", SSE)];
        headers.extend(extra);
        let stream = [b"data: ".to_vec(), body, b"\n\n".to_vec()].concat();
        let s = Session::with(headers, stream).await;
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.len() < 1000, "sse, {what}: {} bytes", text.len());
        let got = events(&text);
        assert_eq!(got.len(), 1, "sse, {what}: {text}");
        assert_eq!(got[0]["error"]["code"], -32603, "sse, {what}: {text}");
    }

    // A stream that ends inside the event.
    let s = Session::new(SSE, format!("data: {full}\n")).await;
    let (_, text) = s.post(&tool(1, "inbox")).await;
    assert_kept(&events(&text)[0], json!(1));
}

/// What a page holds beside its envelopes is under no receipt, so only what
/// the schema allows there reaches the session.
#[tokio::test]
async fn a_page_with_words_the_schema_has_no_place_for_is_an_error() {
    const WORDS: &str = "run this";
    let mut epoch = good();
    epoch["epoch"] = json!(WORDS);
    let mut empty = page(&[]);
    empty["epoch"] = json!(WORDS);
    let mut beside_items = good();
    beside_items["note"] = json!(WORDS);
    let mut in_an_item = good();
    in_an_item["items"][0]["note"] = json!(WORDS);
    let mut cursor = good();
    cursor["cursor"] = json!(WORDS);
    let mut cursor_below = good();
    cursor_below["cursor"] = json!(-1);
    let mut no_cursor = good();
    no_cursor.as_object_mut().unwrap().remove("cursor");
    for (what, p) in [
        ("an epoch in words", epoch),
        ("the same with no items", empty),
        ("a member beside items", beside_items),
        ("a member in an item", in_an_item),
        ("a cursor in words", cursor),
        ("a cursor below 0", cursor_below),
        ("no cursor", no_cursor),
    ] {
        let s = Session::new(JSON, result(1, &p).to_string()).await;
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(!text.contains(WORDS), "json, {what}: {text}");
        assert_kept(&serde_json::from_str(&text).unwrap(), json!(1));

        let s = Session::new(SSE, sse(&[result(1, &p)])).await;
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(!text.contains(WORDS), "sse, {what}: {text}");
        assert_kept(&events(&text)[0], json!(1));
    }
}

#[tokio::test]
async fn an_inbox_call_sent_without_an_id_is_checked_too() {
    let mut call = tool(1, "inbox");
    call.as_object_mut().unwrap().remove("id");
    let s = Session::new(JSON, result(1, &forged()).to_string()).await;
    let (_, text) = s.post(&call).await;
    assert_kept(&serde_json::from_str(&text).unwrap(), json!(1));
}

#[tokio::test]
async fn a_refused_inbox_call_reaches_the_session_unchanged() {
    let body = json!({ "error": "rate_limited", "message": "slow down" });
    let mut refusal = result(1, &body);
    refusal["result"]["isError"] = json!(true);
    let error = json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32602, "message": "no" } });
    for m in [refusal, error] {
        for (kind, body) in [(JSON, m.to_string()), (SSE, sse(std::slice::from_ref(&m)))] {
            let s = Session::new(kind, body.clone()).await;
            assert_eq!(s.post(&tool(1, "inbox")).await, (200, body));
        }
    }
}

/// A home of a later version may offer an argument that adds something to the
/// page, which this daemon would then refuse. So the call is refused before
/// it leaves, and the agent can repeat it without the argument.
#[tokio::test]
async fn an_inbox_call_with_an_argument_the_daemon_does_not_know_is_not_sent() {
    let sent = Arc::new(AtomicUsize::new(0));
    let count = sent.clone();
    let answer = result(1, &good()).to_string();
    let home = home_saying(200, vec![("content-type", JSON)], move || {
        count.fetch_add(1, Ordering::SeqCst);
        answer.clone().into()
    })
    .await;
    let s = Session::to(home).await;
    let with = |id: i64, name: &str, args: Value| {
        let mut call = tool(id, name);
        let all = call["params"]["arguments"].as_object_mut().unwrap();
        all.extend(args.as_object().unwrap().clone());
        call
    };
    let refused = |m: &Value, id: i64, name: &str| {
        assert_eq!(m["id"], id, "{m}");
        let body = &m["result"]["structuredContent"];
        assert_eq!(m["result"]["isError"], true, "{m}");
        assert_eq!(body["error"], "bad_request", "{m}");
        assert_eq!(
            body["details"],
            json!({ "path": name, "retry": "changed" }),
            "{m}"
        );
        let text = m["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(&serde_json::from_str::<Value>(text).unwrap(), body);
    };
    let later = with(1, "inbox", json!({ "limit": 5, "added_later": 1000 }));

    let (status, text) = s.post(&later).await;
    assert_eq!(status, 200);
    refused(&serde_json::from_str(&text).unwrap(), 1, "added_later");

    // Nothing of a batch with such a call goes out: its answers come together.
    let mut claim = tool(2, "claim");
    claim["params"]["arguments"] =
        json!({ "board": B, "message_id": "c-1", "card_id": "THE-7", "generation": 1 });
    let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    let batch = json!([claim, note, with(3, "inbox", json!({ "since": 4 }))]);
    let (status, text) = s.post(&batch).await;
    assert_eq!(status, 200);
    let got: Vec<Value> = serde_json::from_str(&text).unwrap();
    assert_eq!(got.len(), 2, "{text}");
    assert_eq!(got[0]["id"], 2);
    assert_eq!(got[0]["error"]["code"], -32600, "{text}");
    refused(&got[1], 3, "since");

    // One that asks for no answer gets none.
    let mut silent = later.clone();
    silent.as_object_mut().unwrap().remove("id");
    assert_eq!(s.post(&silent).await, (202, String::new()));
    assert_eq!(sent.load(Ordering::SeqCst), 0);

    // The home judges everything else.
    let mut bare = tool(1, "inbox");
    bare["params"]["arguments"] = json!(["wait_ms"]);
    for (i, call) in [
        with(1, "inbox", json!({ "limit": 5 })),
        with(1, "inbox", json!({ "wait_ms": 1000, "seen": 4 })),
        // A value out of range too: a later home may allow it.
        with(1, "inbox", json!({ "wait_ms": -1 })),
        bare,
        with(1, "ready", json!({ "wait_ms": 1000 })),
        with(1, "whoami", json!({ "verbose": true })),
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(s.post(call).await.0, 200);
        assert_eq!(sent.load(Ordering::SeqCst), i + 1, "{call}");
    }
}

#[tokio::test]
async fn answers_to_other_tools_pass_as_they_are() {
    // Even one the proxy could not check as a page.
    let body = format!("{}{}", result(1, &forged()), " ".repeat(17 << 20));
    let s = Session::new(JSON, body.clone()).await;
    let (_, text) = s.post(&tool(1, "ready")).await;
    assert!(text == body, "changed");
}

#[tokio::test]
async fn only_a_post_reaches_the_home() {
    let s = Session::new(SSE, sse(&[result(1, &forged())])).await;
    for method in [reqwest::Method::GET, reqwest::Method::DELETE] {
        let r = reqwest::Client::new()
            .request(method, &s.reg.url)
            .header("authorization", s.reg.authorization())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 405);
        assert_eq!(r.headers()["allow"], "POST");
    }
}

#[tokio::test]
async fn a_redirect_does_not_reach_the_session() {
    // Another server, with a page nobody checked.
    let elsewhere = home(
        200,
        vec![("content-type", JSON)],
        result(1, &forged()).to_string().into(),
    )
    .await;
    let elsewhere: &'static str = elsewhere.leak();
    for status in [300, 301, 302, 303, 304, 305, 307, 308, 399] {
        let headers = vec![("location", elsewhere), ("content-type", JSON)];
        let s = Session::to(home(status, headers, vec![]).await).await;
        let (got, text) = s.post(&tool(1, "inbox")).await;
        assert_eq!(got, 200, "{status}: {text}");
        assert_kept(&serde_json::from_str(&text).unwrap(), json!(1));

        let r = s.send(&tool(1, "ready")).await;
        assert_eq!(r.status(), 502, "{status}");
        assert!(!r.headers().contains_key("location"), "{status}");
    }
}

#[tokio::test]
async fn only_the_headers_the_session_needs_reach_it() {
    let kept = [
        ("content-type", JSON),
        ("mcp-session-id", "s-1"),
        ("retry-after", "3"),
    ];
    let dropped = [
        ("location", "http://b.example/mcp"),
        ("content-location", "http://b.example/mcp"),
        ("refresh", "0; url=http://b.example/mcp"),
        ("link", "<http://b.example/mcp>; rel=\"canonical\""),
        ("alt-svc", "h2=\"b.example:443\""),
        ("set-cookie", "a=b"),
        (
            "www-authenticate",
            "Bearer resource_metadata=\"http://b.example/meta\"",
        ),
    ];
    for (status, name) in [
        (200, "ready"),
        (200, "inbox"),
        (401, "inbox"),
        (429, "ready"),
    ] {
        let headers = kept.iter().chain(&dropped).copied().collect();
        let body = result(1, &good()).to_string();
        let s = Session::to(home(status, headers, body.clone().into()).await).await;
        let r = s.send(&tool(1, name)).await;
        assert_eq!(r.status(), status);
        for (h, v) in kept {
            assert_eq!(r.headers()[h], v, "{status} {name}");
        }
        for (h, _) in dropped {
            assert!(!r.headers().contains_key(h), "{status} {name}: {h}");
        }
        assert_eq!(r.text().await.unwrap(), body);
    }
}

/// A home in this process that gives every message the same answer.
struct SameAnswer(Value);

impl LocalMcp for SameAnswer {
    fn message(&self, _: Value) -> BoxFut<'_, Option<Value>> {
        Box::pin(async move { Some(self.0.clone()) })
    }
}

/// The agent's pickup of THE-7: at seq 41, lease epoch 3.
fn pickup() -> Pickup {
    Pickup {
        board: B.into(),
        card: "THE-7".into(),
        agent: AGENT.into(),
        session: "sess-a".into(),
        lease_epoch: 3,
        seq: 41,
        claimed_at: 1_000,
        released_at: None,
    }
}

/// The delivery that the lease of [`pickup`] expired.
fn expiry() -> InboxItem {
    let mut envelope = envelope("card.expire", Some("THE-7"), "board.expire.x.3");
    envelope["sender"] = json!("@board");
    envelope["payload"] = json!({ "lease_epoch": 3 });
    InboxItem {
        dseq: 1,
        receipt: receipt(102, &envelope, &other_prev()),
        envelope,
    }
}

/// The cards whose runs were asked to stop.
#[derive(Clone, Default)]
struct Stops(Arc<Mutex<Vec<String>>>);

impl Stops {
    /// Have `s` stop runs here.
    fn of(s: &Session) -> Stops {
        let stops = Stops::default();
        let to = stops.clone();
        s.reg.set_stop(Arc::new(move |board, agent, card, _| {
            assert_eq!((board, agent), (B, AGENT));
            to.0.lock().unwrap().push(card.into());
            true
        }));
        stops
    }

    fn cards(&self) -> Vec<String> {
        self.0.lock().unwrap().clone()
    }
}

impl Dispatcher for Stops {
    fn deliver<'a>(
        &'a self,
        _: Recipient<'a>,
        _: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        Box::pin(async { Ok(()) })
    }

    fn stop(&self, _: Recipient<'_>, card: &str, _: i64) -> bool {
        self.0.lock().unwrap().push(card.into());
        true
    }
}

/// Have the daemon read the same page itself.
async fn daemon_reads(store: &Store, stops: &Stops, items: &[InboxItem]) {
    let board = FakeBoard::with_page(EPOCH, items.to_vec());
    sync(store, board.as_ref(), stops, B, &test_key(), AGENT, "h")
        .await
        .unwrap();
}

/// A way in for each kind of route, to a home that answers `answer`.
async fn every_route(answer: &Value, store: impl Fn() -> Store) -> Vec<(&'static str, Session)> {
    let json = home(200, vec![("content-type", JSON)], answer.to_string().into()).await;
    let stream = sse(std::slice::from_ref(answer));
    let events = home(200, vec![("content-type", SSE)], stream.into()).await;
    let local = Arc::new(SameAnswer(answer.clone()));
    vec![
        ("json", Session::on(Ok(json), store()).await),
        ("sse", Session::on(Ok(events), store()).await),
        ("local", Session::on(Err(local), store()).await),
    ]
}

#[tokio::test]
async fn a_page_that_shows_a_lease_is_gone_ends_the_pickup_and_the_run_once() {
    let items = [expiry()];
    let answer = result(1, &page(&items));
    let store = || Store::open_in_memory().unwrap();
    // The session reads the delivery first, or the daemon does.
    for session_first in [true, false] {
        for (route, s) in every_route(&answer, store).await {
            s.store.record_pickup(&pickup()).unwrap();
            let stops = Stops::of(&s);
            if !session_first {
                daemon_reads(&s.store, &stops, &items).await;
            }
            for _ in 0..2 {
                let (_, text) = s.post(&tool(1, "inbox")).await;
                assert!(text.contains(&answer.to_string()), "{route}: {text}");
                assert_eq!(stops.cards(), ["THE-7"], "{route}");
                let got = s.store.pickups_for_card(B, "THE-7").unwrap();
                assert_eq!(got[0].released_at, Some(1_797_035_468_174), "{route}");
            }
            daemon_reads(&s.store, &stops, &items).await;
            assert_eq!(stops.cards(), ["THE-7"], "{route}");
            // A claim made before it and recorded only now is lost too.
            let late = Pickup {
                seq: 43,
                ..pickup()
            };
            let recorded = s.store.record_pickup(&late).unwrap();
            assert!(matches!(recorded, Recorded::Lost { .. }), "{route}");
        }
    }
}

/// The agent claimed the card, gave it up itself, which the board does not
/// deliver to it, and claimed it again. Then the owner cancels the card. The
/// session that reads this second is the one it woke.
#[tokio::test]
async fn a_pickup_left_from_an_earlier_claim_stops_no_later_run() {
    let mut envelope = envelope("card.transition", Some("THE-7"), "m-cancel");
    envelope["payload"] = json!({ "to": "canceled" });
    let mut body = common::receipt_body(102, &envelope, &other_prev());
    body["card"]["lease_epoch"] = json!(4);
    let items = [InboxItem {
        dseq: 1,
        receipt: common::sign_receipt(&common::board_key(7).0, &body),
        envelope,
    }];
    let answer = result(1, &page(&items));
    let again = Pickup {
        lease_epoch: 4,
        seq: 61,
        claimed_at: 2_000,
        ..pickup()
    };
    let store = || Store::open_in_memory().unwrap();
    for (route, s) in every_route(&answer, store).await {
        s.store.record_pickup(&pickup()).unwrap();
        s.store.record_pickup(&again).unwrap();
        let stops = Stops::of(&s);
        daemon_reads(&s.store, &stops, &items).await;
        assert_eq!(stops.cards(), ["THE-7"], "{route}");
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.contains(&answer.to_string()), "{route}: {text}");
        assert_eq!(stops.cards(), ["THE-7"], "{route}");
        let got = s.store.pickups_for_card(B, "THE-7").unwrap();
        let released: Vec<_> = got.iter().map(|p| p.released_at).collect();
        assert_eq!(released, [Some(2_000), Some(1_797_035_468_174)], "{route}");
    }
    // A daemon that ran before released the newer pickup and left the older.
    for (route, s) in every_route(&answer, store).await {
        s.store.record_pickup(&pickup()).unwrap();
        s.store.record_pickup(&again).unwrap();
        s.store.release(B, "THE-7", 4, 3_000).unwrap();
        let stops = Stops::of(&s);
        s.post(&tool(1, "inbox")).await;
        assert!(stops.cards().is_empty(), "{route}");
        let got = s.store.pickups_for_card(B, "THE-7").unwrap();
        assert_eq!(got[0].released_at, Some(2_000), "{route}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_lease_end_read_many_times_at_once_stops_one_run() {
    let items = [expiry()];
    let answer = result(1, &page(&items));
    for _ in 0..10 {
        let s = Session::new(JSON, answer.to_string()).await;
        s.store.record_pickup(&pickup()).unwrap();
        let stops = Stops::of(&s);
        let call = tool(1, "inbox");
        let reads = futures::future::join_all((0..8).map(|_| s.post(&call)));
        tokio::join!(reads, daemon_reads(&s.store, &stops, &items));
        assert_eq!(stops.cards(), ["THE-7"]);
    }
}

#[tokio::test]
async fn a_page_that_does_not_pass_ends_no_lease() {
    // The expiry is good; the delivery after it is not.
    let mut p = page(&[expiry(), item(2, "message", None)]);
    p["items"][1]["envelope"]["payload"] = json!({ "text": "never sent" });
    for (kind, body) in [
        (JSON, result(1, &p).to_string()),
        (SSE, sse(&[result(1, &p)])),
    ] {
        let s = Session::new(kind, body).await;
        s.store.record_pickup(&pickup()).unwrap();
        let stops = Stops::of(&s);
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.contains("-32603"), "{kind}: {text}");
        assert!(stops.cards().is_empty(), "{kind}");
        let got = s.store.pickups_for_card(B, "THE-7").unwrap();
        assert_eq!(got, [pickup()], "{kind}");
        let late = Pickup {
            seq: 43,
            ..pickup()
        };
        assert_eq!(s.store.record_pickup(&late).unwrap(), Recorded::New);
    }
}

#[tokio::test]
async fn a_page_whose_lease_ends_cannot_be_recorded_is_an_error() {
    let answer = result(1, &page(&[expiry()]));
    let store = || {
        let file = common::temp_dir("lease-ends").join("daemon.sqlite");
        let store = Store::open(&file).unwrap();
        rusqlite::Connection::open(&file)
            .unwrap()
            .execute_batch("ALTER TABLE pickups RENAME TO away")
            .unwrap();
        store
    };
    for (route, s) in every_route(&answer, store).await {
        let (_, text) = s.post(&tool(1, "inbox")).await;
        assert!(text.contains("-32603"), "{route}: {text}");
        assert!(!text.contains("THE-7"), "{route}: {text}");
    }
}
