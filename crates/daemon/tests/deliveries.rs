//! Every delivery a real board makes passes the daemon's checks: one of
//! each delivering kind, read as each agent that gets one.

mod common;
/// The core tests' board: the real write path on an in-memory store.
#[path = "../../core/tests/common/mod.rs"]
mod core_board;

use std::collections::BTreeSet;
use std::convert::Infallible;

use bytes::Bytes;
use caravanserai_core::{Kind, jcs};
use caravanserai_daemon::Endpoint;
use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy};
use caravanserai_daemon::api::{InboxPage, RmcpBoardApi};
use caravanserai_daemon::config::TokenSource;
use caravanserai_daemon::json;
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::sync;
use common::{FakeBoard, Recorder};
use core_board::{BOARD_ID, Fixture, card_env, env};
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::net::TcpListener;

const LEAD: &str = "lead@cave";
const WORK: &str = "codex@cave";
const JUDGE: &str = "judge@cave";
const HEIR: &str = "heir@cave";

/// A board on which the four agents have used every kind that is delivered.
fn busy_board() -> Fixture {
    let mut f = Fixture::new();
    for a in [LEAD, WORK, JUDGE, HEIR] {
        for k in Kind::ALL {
            f.host.allow(a, "@board", k.as_str());
        }
        for to in [LEAD, WORK, JUDGE, HEIR] {
            for k in ["message", "assign", "card.notify"] {
                f.host.allow(a, to, k);
            }
        }
    }
    let mut n = 0;
    let mut send = |f: &mut Fixture, from: &str, to: &str, kind: &str, extra: &str, body: &str| {
        n += 1;
        let id = format!("m-{n}");
        f.send(from, &env(&id, to, kind, extra, body)).receipt();
        id
    };
    let card = |f: &mut Fixture, from: &str, kind: &str, card: &str, body: &str| {
        let id = format!("c-{}", f.receipts.len());
        f.send(from, &card_env(&id, kind, card, body)).receipt();
    };

    // Agent kinds, with and without a card, and one to oneself.
    card(
        &mut f,
        LEAD,
        "card.create",
        r#"{"id":"T0"}"#,
        r#"{"title":"t"}"#,
    );
    send(&mut f, LEAD, WORK, "message", "", r#"{"x":0.1}"#);
    send(&mut f, LEAD, WORK, "message", r#""card":{"id":"T0"}"#, "{}");
    send(&mut f, WORK, WORK, "message", "", "{}");
    let a = send(&mut f, LEAD, WORK, "assign", r#""card":{"id":"T0"}"#, "{}");
    let reply = format!(r#""reply_to":"{a}""#);
    send(&mut f, WORK, LEAD, "progress", &reply, "{}");
    send(
        &mut f,
        WORK,
        LEAD,
        "result",
        &reply,
        r#"{"status":"completed"}"#,
    );
    let a = send(&mut f, LEAD, WORK, "assign", "", "{}");
    send(
        &mut f,
        LEAD,
        WORK,
        "cancel",
        "",
        &format!(r#"{{"target":"{a}"}}"#),
    );

    // T1 is made for another owner, handed off while it is held, sent to
    // review, claimed again and left to expire.
    let named = format!(r#"{{"title":"t","owner":"{HEIR}","reviewer":"{JUDGE}"}}"#);
    card(&mut f, LEAD, "card.create", r#"{"id":"T1"}"#, &named);
    card(
        &mut f,
        WORK,
        "card.claim",
        r#"{"id":"T1","generation":1}"#,
        "{}",
    );
    card(
        &mut f,
        WORK,
        "card.heartbeat",
        r#"{"id":"T1","lease_epoch":1}"#,
        "{}",
    );
    let to_lead = format!(r#"{{"to":"{LEAD}"}}"#);
    card(
        &mut f,
        HEIR,
        "card.handoff",
        r#"{"id":"T1","generation":2}"#,
        &to_lead,
    );
    let review = r#"{"to":"input-required","awaiting":"review"}"#;
    let held = r#"{"id":"T1","generation":3,"lease_epoch":1}"#;
    card(&mut f, WORK, "card.transition", held, review);
    card(
        &mut f,
        JUDGE,
        "card.transition",
        r#"{"id":"T1","generation":4}"#,
        r#"{"to":"submitted"}"#,
    );
    card(
        &mut f,
        WORK,
        "card.claim",
        r#"{"id":"T1","generation":5}"#,
        r#"{"lease_ms":1000}"#,
    );
    f.host.now += 1_000;
    assert!(f.expire("T1"));

    // T3 waits on T2 and falls with it; T4 is canceled while it is held.
    card(
        &mut f,
        LEAD,
        "card.create",
        r#"{"id":"T2"}"#,
        r#"{"title":"t"}"#,
    );
    card(
        &mut f,
        LEAD,
        "card.create",
        r#"{"id":"T3"}"#,
        &named.replace(HEIR, LEAD),
    );
    let on_t2 = r#"{"prerequisite":"T2","on_failure":"cancel"}"#;
    card(
        &mut f,
        LEAD,
        "card.link",
        r#"{"id":"T3","generation":1}"#,
        on_t2,
    );
    let canceled = r#"{"to":"canceled"}"#;
    card(
        &mut f,
        LEAD,
        "card.transition",
        r#"{"id":"T2","generation":1}"#,
        canceled,
    );
    card(
        &mut f,
        LEAD,
        "card.create",
        r#"{"id":"T4"}"#,
        r#"{"title":"t"}"#,
    );
    card(
        &mut f,
        WORK,
        "card.claim",
        r#"{"id":"T4","generation":1}"#,
        "{}",
    );
    card(
        &mut f,
        LEAD,
        "card.transition",
        r#"{"id":"T4","generation":2}"#,
        canceled,
    );
    f
}

/// The agent's whole inbox, as it comes over the wire.
fn inbox(f: &mut Fixture, agent: &str) -> InboxPage {
    let page = json::plain(page_text(f, agent).as_bytes()).unwrap();
    InboxPage::from_value(page).unwrap()
}

#[tokio::test]
async fn every_kind_a_board_delivers_is_handed_on() {
    let mut f = busy_board();
    let store = Store::open_in_memory().unwrap();
    let mut kinds = BTreeSet::new();
    for agent in [LEAD, WORK, JUDGE, HEIR] {
        let page = inbox(&mut f, agent);
        kinds.extend(page.items.iter().map(|i| i.kind().unwrap().to_owned()));
        let want = page.items.len();
        assert!(want > 0, "{agent}");
        let board = FakeBoard::with_page(&page.epoch, page.items);
        let rec = Recorder::default();
        let r = sync(&store, board.as_ref(), &rec, BOARD_ID, &f.key(), agent, "h").await;
        assert_eq!(r.map(|r| r.dispatched), Ok(want), "{agent}");
    }
    let all: BTreeSet<String> = Kind::ALL
        .into_iter()
        .filter(|k| !matches!(k, Kind::Heartbeat | Kind::Move))
        .map(|k| k.as_str().to_owned())
        .collect();
    assert_eq!(kinds, all);
}

/// The canonical text of the agent's whole inbox.
fn page_text(f: &mut Fixture, agent: &str) -> String {
    let page = f.board.inbox(&mut f.host, agent, Some(200)).unwrap();
    jcs::canonicalize(&page.to_value().unwrap()).unwrap()
}

/// How a home sends its answers.
#[derive(Debug, Clone, Copy)]
enum Form {
    Json,
    /// With the page only as text, as a server without structured output.
    TextOnly,
    Sse,
}

/// The answer to an `inbox` call: `page` word for word, as a tool result.
fn inbox_answer(id: &Value, page: &str, form: Form) -> String {
    let text = Value::from(page);
    let structured = match form {
        Form::TextOnly => String::new(),
        _ => format!(r#","structuredContent":{page}"#),
    };
    format!(
        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"content":[{{"type":"text","text":{text}}}]{structured}}}}}"#
    )
}

/// A home's MCP server whose every `inbox` answer is `page`. Returns its
/// origin.
async fn mcp_home(page: String, form: Form) -> String {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let page = page.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |r: Request<_>| {
                    let page = page.clone();
                    async move { Ok::<_, Infallible>(mcp_answer(r, &page, form).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    format!("http://{addr}")
}

async fn mcp_answer(
    r: Request<hyper::body::Incoming>,
    page: &str,
    form: Form,
) -> Response<Full<Bytes>> {
    let empty = |status| {
        let mut r = Response::new(Full::default());
        *r.status_mut() = status;
        r
    };
    if r.method() != hyper::Method::POST {
        return empty(StatusCode::METHOD_NOT_ALLOWED);
    }
    let body = r.into_body().collect().await.unwrap().to_bytes();
    let asked: Value = serde_json::from_slice(&body).unwrap();
    let Some(id) = asked.get("id") else {
        return empty(StatusCode::ACCEPTED);
    };
    let answer = match asked["method"].as_str() {
        Some("initialize") => json!({ "jsonrpc": "2.0", "id": id, "result": {
            "protocolVersion": asked["params"]["protocolVersion"],
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "home", "version": "1" }
        }})
        .to_string(),
        Some("tools/call") => inbox_answer(id, page, form),
        _ => json!({ "jsonrpc": "2.0", "id": id,
            "error": { "code": -32601, "message": "method not found" } })
        .to_string(),
    };
    let (kind, body) = match form {
        Form::Sse => (
            "text/event-stream",
            format!(": hi\n\nevent: message\ndata: {answer}\n\n"),
        ),
        _ => ("application/json", answer),
    };
    Response::builder()
        .header("content-type", kind)
        .body(Full::from(body))
        .unwrap()
}

/// Read `agent`'s inbox, `page`, over every HTTP route the daemon has: its
/// own sync against each form a home answers in, and an ACP session's call
/// through the proxy. Each must hand on every one of the `want` deliveries.
async fn read_everywhere(page: &str, key: &str, agent: &str, want: usize) {
    let token = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    std::fs::write(&token, "t").unwrap();
    let source = TokenSource::File(token.clone());
    let locator = format!("https://b.example/boards/{BOARD_ID}");
    for form in [Form::Json, Form::TextOnly, Form::Sse] {
        let origin = mcp_home(page.to_owned(), form).await;
        let dial = origin.clone();
        let endpoint = Endpoint::new(move |home| home.replacen("https://b.example", &dial, 1));
        let api = RmcpBoardApi::new(&endpoint, &locator, BOARD_ID, source.clone());
        let store = Store::open_in_memory().unwrap();
        let rec = Recorder::default();
        // Twice, as an agent that has not acked reads it again.
        for dispatched in [want, 0] {
            let r = sync(&store, &api, &rec, BOARD_ID, key, agent, &locator).await;
            assert_eq!(r.map(|r| r.dispatched), Ok(dispatched), "{form:?}: {page}");
        }

        let proxy = McpProxy::start().await.unwrap();
        let log = ClaimLog {
            store,
            board: BOARD_ID.into(),
            agent: agent.into(),
            board_key: key.into(),
        };
        let reg = proxy
            .register(format!("{origin}/mcp"), source.clone(), Some(log))
            .unwrap();
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "inbox", "arguments": { "board": BOARD_ID } } });
        let got = reqwest::Client::new()
            .post(&reg.url)
            .header("authorization", reg.authorization())
            .json(&call)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        // The bytes the home sent, not a reading of them.
        assert!(
            got.contains(&inbox_answer(&json!(1), page, form)),
            "{form:?}: {got}"
        );
    }
    let _ = std::fs::remove_file(token);
}

/// A board on which `lead` has sent `work` a message with each payload.
fn board_with(payloads: &[String]) -> Fixture {
    let mut f = Fixture::new();
    f.host.allow(LEAD, WORK, "message");
    for (n, p) in payloads.iter().enumerate() {
        f.send(LEAD, &env(&format!("m-{n}"), WORK, "message", "", p))
            .receipt();
    }
    f
}

/// Names serde_json gives a meaning of its own in some builds. In a payload
/// they are names like any other.
const SERDE_NAMES: [&str; 2] = [
    "$serde_json::private::RawValue",
    "$serde_json::private::Number",
];

#[tokio::test]
async fn a_member_name_the_json_library_uses_itself_changes_nothing() {
    for name in SERDE_NAMES {
        for text in ["[1,2]", "not json", "1", r#"{\"epoch\":1}"#, ""] {
            let odd = format!(r#"{{"{name}":"{text}"}}"#);
            for payload in [
                odd.clone(),
                format!(r#"{{"a":{odd}}}"#),
                format!(r#"{{"a":[1,[{{"b":{odd}}},{odd}]],"z":{odd}}}"#),
                format!(r#"{{"{name}":"{text}","z":{odd}}}"#),
                format!(r#"{{"!":0,"{name}":"{text}"}}"#),
                format!(r#"{{"{name}":{odd}}}"#),
                format!(r#"{{"{name}":[7,null,"{text}"]}}"#),
            ] {
                // One at a time, so a fault names its payload.
                let mut f = board_with(std::slice::from_ref(&payload));
                let page = page_text(&mut f, WORK);
                read_everywhere(&page, &f.key(), WORK, 1).await;
            }
        }
    }
}

/// Plain JSON payloads that a careless reader changes or refuses.
fn odd_payloads() -> Vec<String> {
    let mut all: Vec<String> = [
        r#"{"":{"":[]}}"#,
        r#"{"__proto__":{"x":1},"constructor":null,"toJSON":"x","$ref":"/x"}"#,
        r#"{"x":-0.0,"y":0,"z":-0}"#,
        r#"{"x":[5e-324,2.2250738585072014e-308,1.5e-7,0.1,0.30000000000000004]}"#,
        r#"{"x":[9007199254740991,-9007199254740991,4503599627370495.5,1e15,1.0]}"#,
        r#"{"x":[9.7793794790889e-7,110.00000000000001,0.9452706955539223,1e-23]}"#,
        r#"{"x":"\u0000\u001f\u007f\u0085\u2028\u2029\ufeff\ufffe\\\"\/"}"#,
        r#"{"x":"\ud83d\ude00","\ud83d\ude00":1,"\ufb33":2,"\u20ac":3}"#,
        r#"{"x":"a\r\n\r\ndata: {}\n\nevent: message\ndata: x"}"#,
        r#"{"epoch":"x","cursor":-1,"items":[{"dseq":0,"envelope":{},"receipt":{}}]}"#,
        r#"{"x":"{\"epoch\":1,\"items\":[]}","error":"moved","details":{"home":1}}"#,
        r#"{ "x" : [ true , false , null , { } , [ ] ] }"#,
        r#"{"a":1,"A":2,"a ":3,"\u0061\u0301":4,"\u00e1":5}"#,
        "{}",
    ]
    .map(str::to_owned)
    .into();
    // As deep as an envelope may nest: it is at depth 1, its payload at 2.
    let deep = jcs::MAX_DEPTH - 2;
    all.push(format!(
        r#"{{"x":{}{}}}"#,
        "[".repeat(deep),
        "]".repeat(deep)
    ));
    let mut nested = r#"{"x":"y"}"#.to_owned();
    for i in 0..jcs::MAX_DEPTH - 2 {
        nested = format!(r#"{{"{}":{nested}}}"#, SERDE_NAMES[i % 2]);
    }
    all.push(nested);
    all.push(format!(r#"{{"x":"{}"}}"#, "\u{1f600}".repeat(5_000)));
    all
}

/// Payloads built at random from odd parts, the same ones on every run.
fn made_up_payloads(count: usize) -> Vec<String> {
    struct Rng(u64);
    impl Rng {
        fn below(&mut self, n: usize) -> usize {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            (self.0 % n as u64) as usize
        }
        fn text(&mut self) -> &'static str {
            const TEXTS: [&str; 12] = [
                "$serde_json::private::RawValue",
                "$serde_json::private::Number",
                "",
                "not json",
                "[1,2]",
                "{\\\"a\\\":",
                "\\u0000",
                "\\ud83d\\ude00",
                "\u{fb33}",
                "__proto__",
                "1e999",
                " ",
            ];
            TEXTS[self.below(TEXTS.len())]
        }
        fn number(&mut self) -> String {
            // Any finite double that is not an integer out of range.
            loop {
                self.below(1);
                let x = f64::from_bits(self.0);
                if x.is_finite() && (x.fract() != 0.0 || x.abs() <= jcs::MAX_SAFE_INTEGER) {
                    return format!("{x:e}");
                }
            }
        }
        fn object(&mut self, depth: usize) -> String {
            let mut members = std::collections::BTreeMap::new();
            for _ in 0..self.below(4) {
                let name = self.text();
                members.insert(name, self.value(depth + 1));
            }
            // In no order: the reader must not depend on one.
            let mut members: Vec<String> = members
                .into_iter()
                .map(|(k, v)| format!(r#""{k}":{v}"#))
                .collect();
            if self.below(2) == 0 {
                members.reverse();
            }
            format!("{{{}}}", members.join(","))
        }
        fn value(&mut self, depth: usize) -> String {
            match self.below(if depth < 12 { 8 } else { 5 }) {
                0 => format!(r#""{}""#, self.text()),
                1 => self.number(),
                2 => (self.below(2_000_001) as i64 - 1_000_000).to_string(),
                3 => ["true", "false", "null"][self.below(3)].to_owned(),
                4 => "[]".to_owned(),
                5 => {
                    let n = self.below(4);
                    let items: Vec<String> = (0..n).map(|_| self.value(depth + 1)).collect();
                    format!("[{}]", items.join(","))
                }
                _ => self.object(depth),
            }
        }
    }
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    (0..count).map(|_| rng.object(0)).collect()
}

#[tokio::test]
async fn every_payload_a_board_takes_is_read_as_the_board_hashed_it() {
    let mut payloads = odd_payloads();
    payloads.extend(made_up_payloads(400));
    // The most one page holds.
    for some in payloads.chunks(200) {
        let mut f = board_with(some);
        let page = page_text(&mut f, WORK);
        read_everywhere(&page, &f.key(), WORK, some.len()).await;
    }
}
