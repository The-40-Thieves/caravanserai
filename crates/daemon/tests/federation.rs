//! Federation over iroh between two daemons on this machine (THE-1929):
//! the transport's checks, a home that relays to a fake Bun host, and an
//! agent's BoardApi over iroh. Relays are off: each endpoint learns the
//! other's direct address.

mod common;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::federation::{
    Frame, FrameType, MAX_SEEN_PER_PEER, MAX_SEEN_UNKNOWN, QueryTool, Seen, forward_body,
    home_query_body, query_body,
};
use caravanserai_core::jcs;
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::api::{ApiError, BoardApi};
use caravanserai_daemon::federation::admit::{Limits, Stats};
use caravanserai_daemon::federation::client::{EventRouter, IrohBoardApi, Node, home_record};
use caravanserai_daemon::federation::home::{HomeService, HostClient};
use caravanserai_daemon::federation::rate::FrameRate;
use caravanserai_daemon::federation::transport::{BindOptions, Federation, Handler, RequestError};
use caravanserai_daemon::federation::{ALPN, Machine, from_json, link, to_json};
use serde_json::{Value, json};
use tokio::sync::Notify;

const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const EPOCH: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D50";

/// Longer than a busy machine takes to answer a call.
const LONG: Duration = Duration::from_secs(60);

async fn pair() -> (Arc<Federation>, Arc<Federation>) {
    pair_within(LONG).await
}

/// Two machines that know each other's address and give a frame `timeout`.
async fn pair_within(timeout: Duration) -> (Arc<Federation>, Arc<Federation>) {
    let off = BindOptions { relay: false };
    let a = Federation::bind(Arc::new(Machine::from_seed([1; 32])), off)
        .await
        .unwrap();
    let b = Federation::bind(Arc::new(Machine::from_seed([2; 32])), off)
        .await
        .unwrap();
    a.learn(b.addr());
    b.learn(a.addr());
    (a.with_timeout(timeout), b.with_timeout(timeout))
}

/// Answers every query with an inbox holding the query's own body as an
/// envelope, and records events.
#[derive(Default)]
struct Echo {
    events: Mutex<Vec<Frame>>,
}

impl Handler for Echo {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move {
            if frame.agent() == Some("silent") {
                return None;
            }
            let body = json!({"re": frame.id, "result": {"epoch": EPOCH, "cursor": 0, "items": [
                {"dseq": 1, "envelope": to_json(&frame.body).unwrap(), "receipt": {}}
            ]}});
            from_json(&body)
        })
    }

    fn event(&self, frame: Frame) -> BoxFut<'_, ()> {
        Box::pin(async move { self.events.lock().unwrap().push(frame) })
    }
}

fn inbox_query(agent: &str) -> jcs::Value {
    query_body(agent, QueryTool::Inbox, from_json(&json!({})).unwrap())
}

#[tokio::test]
async fn a_query_gets_its_checked_answer_and_a_dropped_one_gets_none() {
    let (a, b) = pair().await;
    let echo = Arc::new(Echo::default());
    let _serve = b.serve(echo.clone());

    let reply = a
        .request(
            b.key_id(),
            BOARD,
            FrameType::Query,
            inbox_query("bob"),
            "ed25519:unused",
        )
        .await
        .unwrap();
    assert_eq!(reply.kind, FrameType::Answer);
    assert_eq!(reply.from, b.key_id());
    let result = to_json(reply.reply().unwrap().unwrap()).unwrap();
    assert_eq!(result["items"][0]["envelope"]["agent"], "bob");

    // The handler drops it: the sender hears nothing back, which is the same
    // to it as a home that is not there.
    let dropped = a
        .request(
            b.key_id(),
            BOARD,
            FrameType::Query,
            inbox_query("silent"),
            "k",
        )
        .await
        .unwrap_err();
    assert!(
        matches!(dropped, RequestError::Unreachable(_)),
        "{dropped:?}"
    );

    // Events arrive on their own streams.
    let event = from_json(&json!({
        "v": 1, "board": BOARD, "recipient": "bob", "epoch": EPOCH, "dseq": 1, "seq": 1, "kind": "message"
    }))
    .unwrap();
    a.event(b.key_id(), BOARD, event).await.unwrap();
    until("the event is here", || {
        !echo.events.lock().unwrap().is_empty()
    })
    .await;
    let events = echo.events.lock().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].from, a.key_id());
}

#[tokio::test]
async fn a_peer_over_its_frame_rate_is_dropped_and_another_is_not() {
    let (a, b) = pair().await;
    let c = Federation::bind(
        Arc::new(Machine::from_seed([3; 32])),
        BindOptions { relay: false },
    )
    .await
    .unwrap()
    .with_timeout(LONG);
    c.learn(b.addr());
    let echo = Arc::new(Echo::default());
    let _serve = b.serve(echo.clone());
    // Three frames each, and no refill while the test runs.
    b.set_frame_rate(FrameRate::new(0.0, 3.0, 200));
    let ask = async |from: &Arc<Federation>| {
        from.request(
            b.key_id(),
            BOARD,
            FrameType::Query,
            inbox_query("bob"),
            "ed25519:unused",
        )
        .await
    };

    ask(&a).await.unwrap();
    // A frame that fails a check counts too: it cost a read and a parse.
    assert_eq!(a.exchange_raw(b.key_id(), b"junk").await.unwrap(), b"");
    ask(&a).await.unwrap();
    let limited = ask(&a).await.unwrap_err();
    assert!(
        matches!(limited, RequestError::Unreachable(_)),
        "{limited:?}"
    );
    // Events are frames as well.
    let event = from_json(&json!({
        "v": 1, "board": BOARD, "recipient": "bob", "epoch": EPOCH, "dseq": 1, "seq": 1, "kind": "message"
    }))
    .unwrap();
    let _ = a.event(b.key_id(), BOARD, event).await;

    // Another machine has its own allowance, and b's own request to a, with
    // the reply that comes back, does not use a's.
    ask(&c).await.unwrap();
    let _a_serves = a.serve(Arc::new(Echo::default()));
    b.request(
        a.key_id(),
        BOARD,
        FrameType::Query,
        inbox_query("bob"),
        "ed25519:unused",
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(echo.events.lock().unwrap().is_empty());

    // With an allowance again, a is answered.
    b.set_frame_rate(FrameRate::default());
    ask(&a).await.unwrap();
}

#[tokio::test]
async fn a_peer_with_a_full_replay_table_can_still_answer() {
    let (a, b) = pair().await;
    let _a_serves = a.serve(Arc::new(Echo::default()));
    let _b_serves = b.serve(Arc::new(Echo::default()));
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as i64;
    let mut seen = Seen::new();
    for n in 0..MAX_SEEN_PER_PEER {
        assert!(seen.insert(a.key_id(), &n.to_string(), now));
    }
    b.set_seen(seen);
    let ask = async |from: &Arc<Federation>, to: &Arc<Federation>| {
        from.request(
            to.key_id(),
            BOARD,
            FrameType::Query,
            inbox_query("bob"),
            "ed25519:unused",
        )
        .await
    };
    let full = ask(&a, &b).await.unwrap_err();
    assert!(matches!(full, RequestError::Unreachable(_)), "{full:?}");
    ask(&b, &a).await.unwrap();
}

#[tokio::test]
async fn unfinished_frames_are_capped_and_time_out() {
    let (_a, b) = pair().await;
    // Long enough that a machine that stalls still has two frames open below.
    let b = b.with_timeout(Duration::from_secs(10));
    b.set_frame_rate(FrameRate::new(200.0, 200.0, 2));
    let _serve = b.serve(Arc::new(Echo::default()));

    let stalled = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::RelayMode::Disabled)
        .secret_key(iroh::SecretKey::from_bytes(&[3; 32]))
        .bind()
        .await
        .unwrap();
    let conn = stalled.connect(b.addr(), ALPN).await.unwrap();
    // Two requests that start and never finish.
    let mut open = Vec::new();
    for _ in 0..2 {
        let (mut send, recv) = conn.open_bi().await.unwrap();
        send.write_all(b"{").await.unwrap();
        open.push((send, recv));
    }
    // A third is dropped at once, while the others are still open.
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"{").await.unwrap();
    let ended = tokio::time::timeout(LONG, recv.read_to_end(1)).await;
    assert_eq!(ended.expect("dropped").unwrap(), b"");
    assert_eq!(b.stats().unknown_open, 2, "dropped at once");
    // The first two are given up after the timeout, with no answer.
    for (_send, mut recv) in open {
        let ended = tokio::time::timeout(LONG, recv.read_to_end(1)).await;
        assert_eq!(ended.expect("timed out by the receiver").unwrap(), b"");
    }
    // So there is room again: this one is read, not dropped at once.
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"{").await.unwrap();
    let open = tokio::time::timeout(Duration::from_millis(500), recv.read_to_end(1)).await;
    assert!(open.is_err(), "{open:?}");
}

#[tokio::test]
async fn a_machine_that_is_not_listening_is_unreachable() {
    // The request waits this out.
    let (a, b) = pair_within(Duration::from_secs(5)).await;
    let to = b.key_id().to_owned();
    b.close().await;
    let e = a
        .request(&to, BOARD, FrameType::Query, home_query_body(), "k")
        .await
        .unwrap_err();
    assert!(matches!(e, RequestError::Unreachable(_)), "{e:?}");
}

/// A stand-in for the Bun host's loopback federation endpoint.
struct FakeHost {
    url: String,
    secret: std::path::PathBuf,
    calls: Arc<Mutex<Vec<Value>>>,
}

/// The secret the fake host and the daemon share.
fn host_secret() -> String {
    "a".repeat(64)
}

/// The nonce of a request the host has to take: its authorization is right
/// for the method, the path and the body.
fn authenticated(method: &str, path: &str, auth: &str, body: &[u8]) -> Option<String> {
    let mut parts = auth.strip_prefix("Caravanserai ")?.split('.');
    let time = parts.next()?.parse().ok()?;
    let nonce = parts.next()?;
    let want = link::authorization(&host_secret(), method, path, time, nonce, body);
    (want == auth).then(|| nonce.to_owned())
}

async fn fake_host<F>(answer: F) -> FakeHost
where
    F: Fn(&Value) -> Value + Clone + Send + Sync + 'static,
{
    use http_body_util::{BodyExt, Full};
    use hyper::body::Bytes;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::TokioIo;

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let dir = std::env::temp_dir().join(format!("cv-fed-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let secret = dir.join("federation.secret");
    std::fs::write(&secret, format!("{}\n", host_secret())).unwrap();
    // As the host makes it.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let private = std::fs::Permissions::from_mode(0o600);
        std::fs::set_permissions(&secret, private).unwrap();
    }
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let (seen, answer) = (seen.clone(), answer.clone());
            tokio::spawn(async move {
                let service = service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                    let (seen, answer) = (seen.clone(), answer.clone());
                    async move {
                        let (head, body) = req.into_parts();
                        let auth = head
                            .headers
                            .get("authorization")
                            .map_or("", |h| h.to_str().unwrap());
                        let body = body.collect().await.unwrap().to_bytes();
                        let nonce =
                            authenticated(head.method.as_str(), head.uri.path(), auth, &body);
                        let Some(nonce) = nonce else {
                            return Ok(hyper::Response::builder()
                                .status(401)
                                .body(Full::new(Bytes::new()))
                                .unwrap());
                        };
                        let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        seen.lock().unwrap().push(request.clone());
                        // A string answer is the event stream, line by line.
                        let out = match answer(&request) {
                            Value::String(s) => s
                                .lines()
                                .enumerate()
                                .map(|(n, line)| {
                                    let mac = link::line_mac(
                                        &host_secret(),
                                        &nonce,
                                        n as u64,
                                        line.as_bytes(),
                                    );
                                    format!("{mac} {line}\n")
                                })
                                .collect(),
                            v => v.to_string(),
                        };
                        let mac = link::response_mac(&host_secret(), &nonce, 200, out.as_bytes());
                        Ok::<_, std::convert::Infallible>(
                            hyper::Response::builder()
                                .header(link::RESPONSE_HEADER, mac)
                                .body(Full::new(Bytes::from(out)))
                                .unwrap(),
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    FakeHost { url, secret, calls }
}

fn the_card() -> Value {
    json!({
        "id": "T1", "state": "working", "generation": 2, "lease_epoch": 1,
        "owner": "alice", "holder": "bob", "lease_expires_at": 5, "title": "t",
        "body": {"n": 1}, "prerequisites": [{"card": "T0", "on_failure": "block"}],
    })
}

fn the_list() -> Value {
    json!({
        "cards": [{"id": "T1", "state": "working", "generation": 2, "title": "t",
                   "owner": "alice", "holder": "bob"}],
        "next": "T1",
    })
}

fn the_whoami() -> Value {
    json!({
        "agent": "bob", "board": BOARD, "inbox": {"cursor": 1, "waiting": 2},
        "edges": [{"action": "send:message", "resource": "*"}], "complete": true,
    })
}

fn host_answer(request: &Value) -> Value {
    match request["op"].as_str() {
        Some("query") if request["agent"] == "carol" => {
            json!({"error": "unauthenticated", "message": "peer policy", "status": 401})
        }
        Some("query") if request["board"] != BOARD => {
            json!({"error": "wrong_board", "message": "not here", "status": 400})
        }
        Some("query") if request["tool"] == "get_card" => json!({"ok": the_card()}),
        Some("query") if request["tool"] == "list_cards" => json!({"ok": the_list()}),
        Some("query") if request["tool"] == "whoami" => json!({"ok": the_whoami()}),
        Some("query") => json!({"ok": {"epoch": EPOCH, "cursor": 0, "items": []}}),
        Some("forward") => {
            json!({"error": "moved", "message": "gone", "details": {"home": "https://b.example"}, "status": 409})
        }
        Some("home") => json!({"error": "wrong_board", "message": "no record", "status": 400}),
        _ => json!({"host_error": "?"}),
    }
}

#[tokio::test]
async fn a_home_relays_to_its_host_and_an_agent_reads_over_iroh() {
    let (client, home) = pair().await;
    let host = fake_host(host_answer).await;
    let service = Arc::new(HomeService::new(Some(
        HostClient::new(&host.url, host.secret.clone()).unwrap(),
    )));
    let _serve = home.serve(Arc::new(Node {
        home: service.clone(),
        events: Arc::new(EventRouter::new()),
    }));

    let api = IrohBoardApi::new(
        client.clone(),
        home.key_id(),
        BOARD,
        "ed25519:unused",
        "bob",
    );
    let page = api.inbox(Some(5)).await.unwrap();
    assert_eq!(page.epoch, EPOCH);
    {
        let calls = host.calls.lock().unwrap();
        assert_eq!(
            calls[0],
            json!({"op": "query", "board": BOARD, "machine": client.key_id(), "agent": "bob", "tool": "inbox", "args": {"limit": 5}})
        );
    }
    // An allowed read makes the machine the agent's reader.
    assert_eq!(service.readers(BOARD, "bob"), [client.key_id()]);

    // A refusal comes back as the section 10 error, without `status`.
    let carol = IrohBoardApi::new(
        client.clone(),
        home.key_id(),
        BOARD,
        "ed25519:unused",
        "carol",
    );
    match carol.inbox(None).await {
        Err(ApiError::Refused(r)) => assert_eq!(r.code, "unauthenticated"),
        other => panic!("{other:?}"),
    }

    // A forward the host answers `moved` is refused with the new home.
    match api.claim("m1", "T1", 1, Some(60_000)).await {
        Err(ApiError::Refused(r)) => assert_eq!(r.moved_to(), Some("https://b.example")),
        other => panic!("{other:?}"),
    }
    {
        let calls = host.calls.lock().unwrap();
        let fwd = calls.iter().find(|c| c["op"] == "forward").unwrap();
        let envelope: Value = serde_json::from_str(fwd["envelope"].as_str().unwrap()).unwrap();
        assert_eq!(
            envelope,
            json!({"v": 1, "board": BOARD, "message_id": "m1", "sender": "bob", "recipient": "@board", "kind": "card.claim",
                   "card": {"id": "T1", "generation": 1}, "payload": {"lease_ms": 60000}})
        );
    }

    // Check 7: a board the host never served is dropped. With no reply, the
    // agent sees what it sees for an unreachable home.
    let other = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let api_other = IrohBoardApi::new(
        client.clone(),
        home.key_id(),
        other,
        "ed25519:unused",
        "bob",
    );
    assert!(matches!(
        api_other.inbox(None).await,
        Err(ApiError::Transport(_))
    ));

    // A home query for a board this machine holds no record of.
    let e = home_record(&client, home.key_id(), BOARD, "ed25519:unused")
        .await
        .unwrap_err();
    assert!(e.contains("wrong_board"), "{e}");
}

/// [`host_answer`], but peer policy no longer allows a query with limit 13.
fn policy_changed(request: &Value) -> Value {
    if request["args"]["limit"] == 13 {
        return json!({"error": "unauthenticated", "message": "peer policy", "status": 401});
    }
    host_answer(request)
}

#[tokio::test]
async fn a_refused_query_ends_the_machines_reading() {
    let (client, home) = pair_within(LONG).await;
    let host = fake_host(policy_changed).await;
    let service = Arc::new(HomeService::new(Some(
        HostClient::new(&host.url, host.secret.clone()).unwrap(),
    )));
    let _serve = home.serve(Arc::new(Node {
        home: service.clone(),
        events: Arc::new(EventRouter::new()),
    }));
    let key = "ed25519:unused";
    let api = IrohBoardApi::new(client.clone(), home.key_id(), BOARD, key, "bob");
    api.inbox(Some(5)).await.unwrap();
    assert_eq!(service.readers(BOARD, "bob"), [client.key_id()]);
    match api.inbox(Some(13)).await {
        Err(ApiError::Refused(r)) => assert_eq!(r.code, "unauthenticated"),
        other => panic!("{other:?}"),
    }
    assert!(service.readers(BOARD, "bob").is_empty());
}

#[tokio::test]
async fn events_reach_the_registered_agent_only_from_its_home() {
    let (home, client) = pair().await;
    let router = Arc::new(EventRouter::new());
    let _serve = client.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(None)),
        events: router.clone(),
    }));
    let wake = Arc::new(Notify::new());
    router.register(BOARD, "bob", home.key_id(), wake.clone());
    let event = |recipient: &str| {
        from_json(&json!({"v": 1, "board": BOARD, "recipient": recipient, "epoch": EPOCH, "dseq": 1, "seq": 1, "kind": "message"})).unwrap()
    };
    home.event(client.key_id(), BOARD, event("bob"))
        .await
        .unwrap();
    tokio::time::timeout(LONG, wake.notified()).await.unwrap();

    // From a machine that is not the board's home: ignored.
    router.register(BOARD, "bob", "ed25519:someone-else", wake.clone());
    home.event(client.key_id(), BOARD, event("bob"))
        .await
        .unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(500), wake.notified())
            .await
            .is_err()
    );
}

/// The deliveries the stateful fake host holds: dseq 1 through `TOP`.
static TOP: AtomicI64 = AtomicI64::new(0);

fn growing_inbox(request: &Value) -> Value {
    let top = TOP.load(Ordering::SeqCst);
    if request.is_null() {
        // GET /federation/events: one wake event once dseq 3 is there.
        let line = json!({"v": 1, "board": BOARD, "recipient": "codex@cave", "epoch": common::EPOCH,
                          "dseq": top, "seq": top + 100, "kind": "message"});
        return Value::String(if top >= 3 {
            format!("\n{line}\n")
        } else {
            "\n".into()
        });
    }
    match (request["op"].as_str(), request["tool"].as_str()) {
        (Some("query"), Some("inbox")) => {
            let items: Vec<Value> = (1..=top)
                .map(|d| {
                    let it = common::item(d, "message", None);
                    json!({"dseq": d, "envelope": it.envelope, "receipt": it.receipt})
                })
                .collect();
            json!({"ok": {"epoch": common::EPOCH, "cursor": 0, "items": items}})
        }
        _ => json!({"error": "wrong_board", "message": "not here", "status": 400}),
    }
}

#[tokio::test]
async fn the_daemon_serves_a_board_whose_home_is_an_iroh_machine() {
    use caravanserai_daemon::config::Config;
    use caravanserai_daemon::daemon::{BoardEnd, Daemon, Federated, FederationSlot};
    use caravanserai_daemon::store::Store;

    let (client, home) = pair().await;
    let host = fake_host(growing_inbox).await;
    TOP.store(2, Ordering::SeqCst);
    let service = Arc::new(HomeService::new(Some(
        HostClient::new(&host.url, host.secret.clone()).unwrap(),
    )));
    let _home = home.serve(Arc::new(Node {
        home: service.clone(),
        events: Arc::new(EventRouter::new()),
    }));
    let router = Arc::new(EventRouter::new());
    let _client = client.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(None)),
        events: router.clone(),
    }));

    let dir = common::temp_dir("iroh-home");
    let (_, key) = common::board_key(7);
    let text = format!(
        "state = \"state.sqlite\"\n[[boards]]\nticket = \"caravanserai:1/{BOARD}?key={key}&home=iroh:{}\"\n[[boards.agents]]\nid = \"codex@cave\"\n",
        home.key_id()
    );
    let config = Config::parse(&text, &dir).unwrap().config;
    let store = Store::open(&config.state).unwrap();
    let recorder = Arc::new(common::Recorder::default());
    let mut daemon = Daemon::new(store, Default::default()).unwrap();
    daemon.dispatcher = recorder.clone();
    daemon.follow_up = Duration::from_secs(600);
    // Started on first need, as when no ticket names an iroh home but the
    // board's current home is one.
    let started = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let federated = Federated {
        federation: client.clone(),
        events: router.clone(),
        // Long: only the first read and the home's events wake the syncer.
        poll: Duration::from_secs(600),
    };
    daemon.federation = FederationSlot::lazy(Arc::new({
        let started = started.clone();
        move || {
            started.fetch_add(1, Ordering::SeqCst);
            let f = federated.clone();
            Box::pin(async move { Ok(f) })
        }
    }));
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let pump = tokio::spawn(service.clone().pump_events(home.clone(), stop_rx.clone()));
    let run = tokio::spawn({
        let daemon = daemon.clone();
        let boards = config.boards.clone();
        async move { daemon.run(boards, stop_rx).await }
    });

    let wait_for = |n: usize| {
        let recorder = recorder.clone();
        async move {
            for _ in 0..1_500 {
                if recorder.dseqs().len() >= n {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("dispatched {:?}, wanted {n}", recorder.dseqs());
        }
    };
    // The first read, over iroh, through the home, to its host.
    wait_for(2).await;
    assert_eq!(recorder.dseqs(), [1, 2]);
    assert_eq!(started.load(Ordering::SeqCst), 1);
    assert_eq!(service.readers(BOARD, "codex@cave"), [client.key_id()]);

    // A new delivery: the host's wake event reaches the home's pump, which
    // sends it to this machine (the agent's reader), which reads again.
    TOP.store(3, Ordering::SeqCst);
    wait_for(3).await;
    assert_eq!(recorder.dseqs(), [1, 2, 3]);

    stop_tx.send(true).unwrap();
    // Under the 30 seconds after which the daemon gives up on a reader that
    // was never told to stop.
    let ends = tokio::time::timeout(Duration::from_secs(25), run)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ends, [(BOARD.to_owned(), BoardEnd::Shutdown)]);
    tokio::time::timeout(LONG, pump).await.unwrap().unwrap();
}

#[tokio::test]
async fn a_slow_peer_does_not_hold_up_requests_to_another() {
    let off = BindOptions { relay: false };
    let bind = |seed: u8| async move {
        Federation::bind(Arc::new(Machine::from_seed([seed; 32])), off)
            .await
            .unwrap()
    };
    let (a, b, c) = (bind(11).await, bind(12).await, bind(13).await);
    a.learn(b.addr());
    a.learn(c.addr());
    // Less than the 30 seconds after which iroh gives a dial up, and a request
    // dials again: one held up by the dead dial then ends no sooner than it.
    let a = a.with_timeout(Duration::from_secs(20));
    let _serve = b.serve(Arc::new(Echo::default()));
    // c is gone: dialing it takes until the request gives up.
    let gone = c.key_id().to_owned();
    c.close().await;

    let slow = tokio::spawn({
        let a = a.clone();
        async move {
            a.request(&gone, BOARD, FrameType::Query, home_query_body(), "k")
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let reply = a
        .request(b.key_id(), BOARD, FrameType::Query, inbox_query("bob"), "k")
        .await
        .unwrap();
    assert_eq!(reply.from, b.key_id());
    // Before the fix the healthy request waited out the dead dial.
    assert!(!slow.is_finished(), "the dead dial ended first");
    slow.abort();
}

fn one_delivery(request: &Value) -> Value {
    match (request["op"].as_str(), request["tool"].as_str()) {
        (Some("query"), Some("inbox")) => {
            json!({"ok": {"epoch": common::EPOCH, "cursor": 0, "items": [
                {"dseq": 1, "envelope": common::item(1, "message", None).envelope,
                 "receipt": common::item(1, "message", None).receipt}
            ]}})
        }
        _ => Value::String("\n".into()),
    }
}

/// A dispatcher that panics, standing in for any bug in a sync.
struct Panics;

impl caravanserai_daemon::sync::Dispatcher for Panics {
    fn deliver<'a>(
        &'a self,
        _: caravanserai_daemon::sync::Recipient<'a>,
        _: &'a [caravanserai_daemon::api::InboxItem],
    ) -> BoxFut<'a, Result<(), caravanserai_daemon::sync::DispatchError>> {
        Box::pin(async { panic!("a bug in the dispatcher") })
    }
}

#[tokio::test]
async fn an_iroh_agent_whose_reader_dies_stops_its_board() {
    use caravanserai_daemon::config::Config;
    use caravanserai_daemon::daemon::{BoardEnd, Daemon, Federated, FederationSlot};
    use caravanserai_daemon::store::Store;

    let (client, home) = pair().await;
    let host = fake_host(one_delivery).await;
    let _home = home.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(Some(
            HostClient::new(&host.url, host.secret.clone()).unwrap(),
        ))),
        events: Arc::new(EventRouter::new()),
    }));
    let dir = common::temp_dir("iroh-panic");
    let (_, key) = common::board_key(7);
    let text = format!(
        "state = \"state.sqlite\"\n[[boards]]\nticket = \"caravanserai:1/{BOARD}?key={key}&home=iroh:{}\"\n[[boards.agents]]\nid = \"codex@cave\"\n",
        home.key_id()
    );
    let config = Config::parse(&text, &dir).unwrap().config;
    let mut daemon = Daemon::new(Store::open(&config.state).unwrap(), Default::default()).unwrap();
    daemon.dispatcher = Arc::new(Panics);
    daemon.federation = FederationSlot::ready(Federated {
        federation: client.clone(),
        events: Arc::new(EventRouter::new()),
        poll: Duration::from_secs(600),
    });
    let (_stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    // Before the fix the agent kept polling with nobody reading, and the
    // daemon ran on until shutdown.
    let ends = tokio::time::timeout(LONG, daemon.run(config.boards, stop_rx))
        .await
        .expect("the board should stop when its only reader dies");
    assert_eq!(ends, [(BOARD.to_owned(), BoardEnd::Stopped)]);
}

/// One JSON-RPC exchange with the proxy as an agent would make it.
async fn rpc(url: &str, auth: &str, body: Value) -> (u16, Option<Value>) {
    let r = reqwest::Client::new()
        .post(url)
        .header("authorization", auth)
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .body(body.to_string())
        .send()
        .await
        .unwrap();
    let status = r.status().as_u16();
    let text = r.text().await.unwrap();
    (status, serde_json::from_str(&text).ok())
}

fn call(id: i64, name: &str, args: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": {"name": name, "arguments": args}})
}

#[tokio::test]
async fn an_acp_session_reaches_an_iroh_home_through_the_proxy() {
    use caravanserai_daemon::adapter::proxy::McpProxy;
    use caravanserai_daemon::federation::mcp::IrohMcp;

    // The call to the home that is gone, at the end, waits this out.
    let (client, home) = pair_within(Duration::from_secs(15)).await;
    let host = fake_host(host_answer).await;
    let service = Arc::new(HomeService::new(Some(
        HostClient::new(&host.url, host.secret.clone()).unwrap(),
    )));
    let serve = home.serve(Arc::new(Node {
        home: service,
        events: Arc::new(EventRouter::new()),
    }));
    let proxy = McpProxy::start().await.unwrap();
    let api = IrohBoardApi::new(
        client.clone(),
        home.key_id(),
        BOARD,
        "ed25519:unused",
        "bob",
    );
    let mut reg = proxy
        .register_local(Arc::new(IrohMcp::new(api)), None)
        .unwrap();
    let (url, auth) = (reg.url.clone(), reg.authorization());

    // A wrong secret is refused before anything is answered.
    let (status, _) = rpc(
        &url,
        "Bearer nope",
        json!({"jsonrpc": "2.0", "id": 1, "method": "ping"}),
    )
    .await;
    assert_eq!(status, 401);

    let init = json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}});
    let (status, answer) = rpc(&url, &auth, init).await;
    assert_eq!(status, 200);
    let answer = answer.unwrap();
    assert_eq!(answer["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(answer["result"]["serverInfo"]["name"], "caravanserai");
    // The instructions are the hosts' own, and name this agent and board.
    let instructions = answer["result"]["instructions"].as_str().unwrap();
    let text: Value = serde_json::from_str(include_str!("../../../spec/tool-text.json")).unwrap();
    let lines = text["instructions"].as_array().unwrap().iter();
    let lines: Vec<&str> = lines.map(|l| l.as_str().unwrap()).collect();
    assert_eq!(
        instructions,
        format!(
            "{}\n\nYou are the agent `bob`, and this is the board `{BOARD}`.",
            lines.join("\n")
        )
    );
    assert!(reg.wait_connected(Duration::from_secs(1)).await);

    // A notification gets 202 and no body.
    let (status, body) = rpc(
        &url,
        &auth,
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
    )
    .await;
    assert_eq!((status, body), (202, None));

    let (_, list) = rpc(
        &url,
        &auth,
        json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}),
    )
    .await;
    let names: Vec<String> = list.unwrap()["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        names,
        [
            "send",
            "inbox",
            "ack",
            "ready",
            "get_card",
            "list_cards",
            "claim",
            "heartbeat",
            "transition",
            "link",
            "whoami"
        ]
    );

    // A read goes to the home as a query and comes back as structuredContent.
    let (_, inbox) = rpc(
        &url,
        &auth,
        call(3, "inbox", json!({"board": BOARD, "limit": 5})),
    )
    .await;
    let result = &inbox.unwrap()["result"];
    assert_eq!(result["structuredContent"]["epoch"], EPOCH);
    assert_ne!(result["isError"], true);
    assert_eq!(
        host.calls.lock().unwrap().last().unwrap()["args"],
        json!({"limit": 5})
    );

    // `wait_ms` and `seen` are taken and stay here (section 12.5).
    for args in [
        json!({"board": BOARD, "limit": 6, "wait_ms": 50_000, "seen": 9_007_199_254_740_991_u64}),
        json!({"board": BOARD, "limit": 6, "wait_ms": 0}),
        json!({"board": BOARD, "limit": 6, "seen": 0}),
    ] {
        let calls = host.calls.lock().unwrap().len();
        let (_, inbox) = rpc(&url, &auth, call(14, "inbox", args)).await;
        let result = &inbox.unwrap()["result"];
        assert_eq!(result["structuredContent"]["epoch"], EPOCH);
        assert_ne!(result["isError"], true);
        let sent = host.calls.lock().unwrap();
        assert_eq!(sent.len(), calls + 1);
        assert_eq!(sent.last().unwrap()["args"], json!({"limit": 6}));
    }
    // A bad one is refused before the home and the board, first the limit.
    let calls = host.calls.lock().unwrap().len();
    let wait = "wait_ms must be an integer from 0 to 50000";
    let seen = "seen must be a non-negative integer";
    for (path, message, args) in [
        (
            "limit",
            "limit must be an integer from 1 to 200",
            json!({"limit": 0, "wait_ms": -1}),
        ),
        ("wait_ms", wait, json!({"wait_ms": -1, "seen": -1})),
        ("wait_ms", wait, json!({"wait_ms": 1.5})),
        ("wait_ms", wait, json!({"wait_ms": 50_001})),
        ("wait_ms", wait, json!({"wait_ms": "5"})),
        ("wait_ms", wait, json!({"wait_ms": null})),
        ("seen", seen, json!({"seen": -1})),
        ("seen", seen, json!({"wait_ms": 5, "seen": 0.5})),
        (
            "seen",
            seen,
            json!({"wait_ms": 5, "seen": 9_007_199_254_740_992_u64}),
        ),
        ("seen", seen, json!({"wait_ms": 5, "seen": null})),
    ] {
        for board in [BOARD, "01JF3Q2Z8X5V7W9Y0A1B2C3D4F"] {
            let mut args = args.clone();
            args["board"] = json!(board);
            let (_, bad) = rpc(&url, &auth, call(15, "inbox", args)).await;
            let refusal = &bad.unwrap()["result"]["structuredContent"];
            assert_eq!(
                refusal,
                &json!({"error": "bad_request", "message": message,
                        "details": {"path": path, "retry": "changed"}})
            );
        }
    }
    // No other tool waits.
    let args = json!({"board": BOARD, "wait_ms": 1});
    let (_, bad) = rpc(&url, &auth, call(16, "ready", args)).await;
    let refusal = &bad.unwrap()["result"]["structuredContent"];
    assert_eq!(refusal["details"]["path"], "wait_ms");
    assert_eq!(host.calls.lock().unwrap().len(), calls);

    // So does get_card, with nothing but the card's ID.
    let args = json!({"board": BOARD, "card_id": "T1"});
    let (_, card) = rpc(&url, &auth, call(8, "get_card", args)).await;
    let result = &card.unwrap()["result"];
    assert_eq!(result["structuredContent"], the_card());
    assert_ne!(result["isError"], true);
    {
        let calls = host.calls.lock().unwrap();
        let last = calls.last().unwrap();
        assert_eq!(last["tool"], "get_card");
        assert_eq!(last["args"], json!({"card_id": "T1"}));
    }
    for args in [
        json!({"board": BOARD}),
        json!({"board": BOARD, "card_id": 7}),
        json!({"board": BOARD, "card_id": "a b"}),
        // Too long for a frame, which the home would drop unanswered.
        json!({"board": BOARD, "card_id": "x".repeat(400_000)}),
        json!({"board": BOARD, "card_id": "T1", "limit": 1}),
    ] {
        let (_, bad) = rpc(&url, &auth, call(9, "get_card", args)).await;
        let result = &bad.unwrap()["result"];
        assert_eq!(result["structuredContent"]["error"], "bad_request");
    }

    // And list_cards, with the arguments it was given and no others.
    let args =
        json!({"board": BOARD, "role": "holder", "state": "working", "after": "T0", "limit": 1});
    let (_, list) = rpc(&url, &auth, call(10, "list_cards", args)).await;
    let result = &list.unwrap()["result"];
    assert_eq!(result["structuredContent"], the_list());
    assert_ne!(result["isError"], true);
    {
        let calls = host.calls.lock().unwrap();
        let last = calls.last().unwrap();
        assert_eq!(last["tool"], "list_cards");
        assert_eq!(
            last["args"],
            json!({"role": "holder", "state": "working", "after": "T0", "limit": 1})
        );
    }
    // A bad one is refused before the home and the board, first the limit.
    let calls = host.calls.lock().unwrap().len();
    for (path, message, args) in [
        (
            "limit",
            "limit must be an integer from 1 to 200",
            json!({"limit": 201, "role": 5}),
        ),
        (
            "role",
            "role must be owner, reviewer, holder or ready",
            json!({"role": "all", "state": "lost"}),
        ),
        (
            "role",
            "role must be owner, reviewer, holder or ready",
            json!({"role": 5}),
        ),
        (
            "state",
            "state must be a card state",
            json!({"state": null, "after": 1}),
        ),
        (
            "after",
            "after is not a card ID",
            json!({"after": "x".repeat(400_000)}),
        ),
        (
            "card_id",
            "unknown argument card_id",
            json!({"card_id": "T1"}),
        ),
    ] {
        for board in [BOARD, "01JF3Q2Z8X5V7W9Y0A1B2C3D4F"] {
            let mut args = args.clone();
            args["board"] = json!(board);
            let (_, bad) = rpc(&url, &auth, call(11, "list_cards", args)).await;
            let refusal = &bad.unwrap()["result"]["structuredContent"];
            assert_eq!(
                refusal,
                &json!({"error": "bad_request", "message": message,
                        "details": {"path": path, "retry": "changed"}})
            );
        }
    }
    assert_eq!(host.calls.lock().unwrap().len(), calls);

    // And whoami, which names no agent but the caller.
    let args = json!({"board": BOARD});
    let (_, who) = rpc(&url, &auth, call(12, "whoami", args)).await;
    let result = &who.unwrap()["result"];
    assert_eq!(result["structuredContent"], the_whoami());
    assert_ne!(result["isError"], true);
    {
        let calls = host.calls.lock().unwrap();
        let last = calls.last().unwrap();
        assert_eq!(
            (&last["tool"], &last["agent"]),
            (&json!("whoami"), &json!("bob"))
        );
        assert_eq!(last["args"], json!({}));
    }
    let args = json!({"board": BOARD, "agent": "alice"});
    let (_, bad) = rpc(&url, &auth, call(13, "whoami", args)).await;
    let result = &bad.unwrap()["result"];
    assert_eq!(result["structuredContent"]["details"]["path"], "agent");

    // Another board is refused here, without a call to the home.
    let calls = host.calls.lock().unwrap().len();
    let other = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let (_, wrong) = rpc(&url, &auth, call(4, "inbox", json!({"board": other}))).await;
    let result = &wrong.unwrap()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"], "wrong_board");
    // A bad card ID comes before the board, as it does at the HTTP tools.
    for (card_id, error) in [("a b", "bad_request"), ("T1", "wrong_board")] {
        let args = json!({"board": other, "card_id": card_id});
        let (_, refused) = rpc(&url, &auth, call(10, "get_card", args)).await;
        let result = &refused.unwrap()["result"];
        assert_eq!(result["isError"], true);
        assert_eq!(result["structuredContent"]["error"], error);
    }
    // A missing argument is a bad_request with its path.
    let (_, bad) = rpc(
        &url,
        &auth,
        call(5, "claim", json!({"board": BOARD, "message_id": "m1"})),
    )
    .await;
    assert_eq!(
        bad.unwrap()["result"]["structuredContent"]["error"],
        "bad_request"
    );
    assert_eq!(host.calls.lock().unwrap().len(), calls);

    // A card write is forwarded as an envelope; the home's refusal is the
    // tool's error result.
    let (_, claim) = rpc(
        &url,
        &auth,
        call(
            6,
            "claim",
            json!({"board": BOARD, "message_id": "m1", "card_id": "T1", "generation": 1}),
        ),
    )
    .await;
    let result = &claim.unwrap()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"], "moved");
    {
        let calls = host.calls.lock().unwrap();
        let fwd = calls.iter().rfind(|c| c["op"] == "forward").unwrap();
        let envelope: Value = serde_json::from_str(fwd["envelope"].as_str().unwrap()).unwrap();
        assert_eq!(envelope["kind"], "card.claim");
        assert_eq!(envelope["card"], json!({"id": "T1", "generation": 1}));
    }

    // Envelope text with a repeated member name is refused, not normalised
    // and forwarded.
    let calls = host.calls.lock().unwrap().len();
    let twice = format!(
        r#"{{"v":1,"board":"{BOARD}","message_id":"m2","recipient":"carol","kind":"message","payload":{{}},"kind":"x"}}"#
    );
    let (_, dup) = rpc(&url, &auth, call(9, "send", json!({"envelope": twice}))).await;
    let result = &dup.unwrap()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"], "not_plain_json");
    assert_eq!(
        result["structuredContent"]["details"]["reason"],
        "duplicate_name"
    );
    let (_, junk) = rpc(&url, &auth, call(10, "send", json!({"envelope": "{oops"}))).await;
    assert_eq!(
        junk.unwrap()["result"]["structuredContent"]["details"]["reason"],
        "syntax"
    );
    assert_eq!(
        host.calls.lock().unwrap().len(),
        calls,
        "nothing was forwarded"
    );

    // A method that is not a string is an invalid request, not silence.
    let (status, bad) = rpc(
        &url,
        &auth,
        json!({"jsonrpc": "2.0", "id": 11, "method": 3}),
    )
    .await;
    assert_eq!(status, 200);
    let bad = bad.unwrap();
    assert_eq!(
        (bad["id"].clone(), bad["error"]["code"].clone()),
        (json!(11), json!(-32600))
    );

    // A batch is answered in order; GET has nothing to open.
    let (_, batch) = rpc(
        &url,
        &auth,
        json!([{"jsonrpc": "2.0", "id": "a", "method": "ping"}, {"jsonrpc": "2.0", "id": "b", "method": "nope"}]),
    )
    .await;
    let batch = batch.unwrap();
    assert_eq!(batch[0]["id"], "a");
    assert_eq!(batch[1]["error"]["code"], -32601);
    let get = reqwest::Client::new()
        .get(&url)
        .header("authorization", &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(get.status().as_u16(), 405);

    // With the home gone, a tool call says so and can be retried.
    drop(serve);
    home.close().await;
    let (_, gone) = rpc(&url, &auth, call(7, "ready", json!({"board": BOARD}))).await;
    let result = &gone.unwrap()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"], "home_unreachable");

    // Ending the session revokes its secret.
    drop(reg);
    let (status, _) = rpc(
        &url,
        &auth,
        json!({"jsonrpc": "2.0", "id": 8, "method": "ping"}),
    )
    .await;
    assert_eq!(status, 401);
}

/// A host that has every tool but these.
fn older_host(request: &Value) -> Value {
    match request["tool"].as_str() {
        Some("get_card" | "list_cards" | "whoami" | "later_tool") => {
            json!({"error": "bad_request", "message": "no such tool", "details": {"path": "tool"}, "status": 400})
        }
        _ => host_answer(request),
    }
}

/// The agent hears that the home does not have the tool, not that the home
/// cannot be reached, which would tell it to try again (spec section 15.2).
#[tokio::test]
async fn an_agent_is_told_when_the_home_does_not_have_a_tool() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    let (client, home) = pair_within(LONG).await;
    let host = fake_host(older_host).await;
    let _serve = home.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(Some(
            HostClient::new(&host.url, host.secret.clone()).unwrap(),
        ))),
        events: Arc::new(EventRouter::new()),
    }));

    let key = "ed25519:unused";
    let mcp = IrohMcp::new(IrohBoardApi::new(
        client.clone(),
        home.key_id(),
        BOARD,
        key,
        "bob",
    ));
    for (tool, args) in [
        ("get_card", json!({"board": BOARD, "card_id": "T1"})),
        ("list_cards", json!({"board": BOARD, "role": "ready"})),
        ("whoami", json!({"board": BOARD})),
    ] {
        let said = mcp.message(call(1, tool, args)).await.unwrap();
        let result = &said["result"];
        assert_eq!(result["isError"], true, "{said}");
        assert_eq!(
            result["structuredContent"],
            json!({"error": "bad_request", "message": "no such tool", "details": {"path": "tool", "retry": "changed"}})
        );
    }

    // One this machine does not know either goes to the host by its name. The
    // frame it answers with has no `retry`: only the agent's MCP server adds it.
    let body = json!({"agent": "bob", "tool": "later_tool", "args": {"verbose": true}});
    let reply = client
        .request(
            home.key_id(),
            BOARD,
            FrameType::Query,
            from_json(&body).unwrap(),
            key,
        )
        .await
        .unwrap();
    let refused = to_json(reply.reply().unwrap().unwrap_err()).unwrap();
    assert_eq!(refused["details"], json!({"path": "tool"}), "{refused}");
    assert_eq!(
        host.calls.lock().unwrap().last(),
        Some(
            &json!({"op": "query", "board": BOARD, "machine": client.key_id(), "agent": "bob",
                    "tool": "later_tool", "args": {"verbose": true}})
        )
    );

    // The daemon's own MCP server answers for a name it does not know.
    let calls = host.calls.lock().unwrap().len();
    let said = mcp
        .message(call(2, "later_tool", json!({"board": BOARD})))
        .await;
    let refused = &said.unwrap()["result"]["structuredContent"];
    assert_eq!(refused["error"], "bad_request");
    assert_eq!(
        refused["details"],
        json!({"path": "name", "retry": "changed"})
    );
    assert_eq!(host.calls.lock().unwrap().len(), calls);
}

/// Allows one machine's queries and refuses everyone else's, as a host's
/// peer policy does. Agent "slow" is answered late, "held" when [`GO`] says
/// so, "large" with a long answer, and "bug" with a panic.
struct OnePeer(String);

static GO: Notify = Notify::const_new();

impl Handler for OnePeer {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move {
            match frame.agent() {
                Some("bug") => panic!("a bug in the handler"),
                Some("silent") => return None,
                Some("slow") => tokio::time::sleep(Duration::from_millis(300)).await,
                Some("held") => GO.notified().await,
                _ => {}
            }
            let result = json!({"epoch": EPOCH, "cursor": 0, "items": []});
            let refused = json!({"error": "unauthenticated", "message": "peer policy"});
            let body = if frame.agent() == Some("large") {
                json!({"re": frame.id, "error": {"error": "unauthenticated", "message": "x".repeat(300_000)}})
            } else if frame.from == self.0 {
                json!({"re": frame.id, "result": result})
            } else {
                json!({"re": frame.id, "error": refused})
            };
            from_json(&body)
        })
    }

    fn event(&self, _: Frame) -> BoxFut<'_, ()> {
        Box::pin(async {})
    }
}

async fn machine(seed: u8, to: &Arc<Federation>) -> Arc<Federation> {
    let off = BindOptions { relay: false };
    let m = Federation::bind(Arc::new(Machine::from_seed([seed; 32])), off)
        .await
        .unwrap();
    m.learn(to.addr());
    m.with_timeout(LONG)
}

/// Whether `from` got any reply to a query for `agent`.
async fn answered(from: &Arc<Federation>, to: &Arc<Federation>, agent: &str) -> bool {
    from.request(
        to.key_id(),
        BOARD,
        FrameType::Query,
        inbox_query(agent),
        "ed25519:unused",
    )
    .await
    .is_ok()
}

/// Wait for less than the 30 seconds after which iroh gives up a silent peer:
/// what b has to end must not pass because iroh ended it.
async fn until(what: &str, mut done: impl FnMut() -> bool) {
    let end = std::time::Instant::now() + Duration::from_secs(25);
    while !done() {
        assert!(std::time::Instant::now() < end, "never: {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn unknown_machines_share_one_allowance_and_a_known_one_keeps_its_own() {
    let (a, b) = pair_within(LONG).await;
    // The usual burst, and no refill while the test runs.
    b.set_limits(Limits {
        unknown_per_second: 0.0,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    // The host allows a's first call, so a is known from then on.
    assert!(answered(&a, &b, "bob").await);

    let mut asks = Vec::new();
    for seed in 21..27 {
        let m = machine(seed, &b).await;
        for _ in 0..30 {
            let (m, b) = (m.clone(), b.clone());
            asks.push(tokio::spawn(async move { answered(&m, &b, "bob").await }));
        }
    }
    // Meanwhile the known machine loses nothing.
    for i in 0..100 {
        assert!(answered(&a, &b, "bob").await, "call {i}");
    }
    let mut taken = 0;
    for ask in asks {
        taken += usize::from(ask.await.unwrap());
    }
    // 180 calls, and a's first was one of the shared burst of 40.
    assert!(taken > 0 && taken <= 39, "{taken}");
}

#[tokio::test]
async fn a_known_machine_is_served_while_unknown_ones_hold_all_they_can() {
    let (a, b) = pair_within(LONG).await;
    // Theirs stay open however long the calls below take.
    let b = b.with_timeout(10 * LONG);
    b.set_limits(Limits {
        unknown_frame_timeout: 10 * LONG,
        unknown_open: 2,
        unknown_connections: 3,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    assert!(answered(&a, &b, "bob").await);
    let mut held = Vec::new();
    for seed in 31..36 {
        let m = raw(seed, None).await;
        let conn = m.connect(b.addr(), ALPN).await.unwrap();
        for _ in 0..3 {
            if let Ok((mut send, recv)) = conn.open_bi().await {
                let _ = send.write_all(b"{").await;
                held.push((m.clone(), conn.clone(), send, recv));
            }
        }
    }
    until("both places are taken", || b.stats().unknown_open == 2).await;
    assert!(b.stats().connections <= 4);
    for _ in 0..20 {
        assert!(answered(&a, &b, "bob").await);
    }
    assert_eq!(b.stats().unknown_open, 2);
    drop(held);
}

/// An iroh endpoint that is no daemon.
async fn raw(seed: u8, window: Option<u32>) -> iroh::Endpoint {
    let mut transport = iroh::endpoint::QuicTransportConfig::builder();
    if let Some(w) = window {
        transport = transport.stream_receive_window(w.into());
    }
    iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::RelayMode::Disabled)
        .secret_key(iroh::SecretKey::from_bytes(&[seed; 32]))
        .transport_config(transport.build())
        .bind()
        .await
        .unwrap()
}

/// A signed query for `agent` from the raw endpoint made with `seed`.
fn signed_query(seed: u8, to: &Arc<Federation>, agent: &str) -> String {
    signed(seed, to, inbox_query(agent))
}

fn signed(seed: u8, to: &Arc<Federation>, body: jcs::Value) -> String {
    let m = Machine::from_seed([seed; 32]);
    let id = ulid::Ulid::new().to_string();
    let query = FrameType::Query;
    m.signer().sign(caravanserai_core::federation::frame(
        query,
        m.key_id(),
        to.key_id(),
        BOARD,
        &id,
        body,
    ))
}

const NOTHING_OPEN: Stats = Stats {
    connections: 0,
    open: 0,
    unknown_open: 0,
};

#[tokio::test]
async fn a_reply_nobody_reads_keeps_its_place_until_it_is_given_up() {
    let (_, b) = pair().await;
    b.set_limits(Limits {
        unknown_open: 1,
        // Long enough for the two checks below on a machine that stalls.
        unknown_frame_timeout: Duration::from_secs(10),
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(String::new())));
    // It takes 1,000 bytes of a stream, and reads none.
    let peer = raw(41, Some(1_000)).await;
    let conn = peer.connect(b.addr(), ALPN).await.unwrap();
    let ask = async |agent: &str| {
        let (mut send, recv) = conn.open_bi().await.unwrap();
        let text = signed_query(41, &b, agent);
        send.write_all(text.as_bytes()).await.unwrap();
        send.finish().unwrap();
        (send, recv)
    };
    let unread = ask("large").await;
    until("it is taken", || b.stats().unknown_open == 1).await;
    // The answer is ready long before this, and still holds the one place.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(b.stats().unknown_open, 1);
    let (_send, mut recv) = ask("bob").await;
    assert_eq!(recv.read_to_end(1_000).await.unwrap(), b"", "no place");
    // Then the answer is dropped, not left behind with the connection open.
    until("it is given up", || b.stats().unknown_open == 0).await;
    assert_eq!(b.stats().connections, 1);
    let (_send, mut recv) = unread;
    let e = recv.read_to_end(1_000_000).await;
    assert!(
        matches!(
            e,
            Err(iroh::endpoint::ReadToEndError::Read(
                iroh::endpoint::ReadError::Reset(_)
            ))
        ),
        "{e:?}"
    );
    let (_send, mut recv) = ask("bob").await;
    assert!(!recv.read_to_end(1_000).await.unwrap().is_empty());
}

#[tokio::test]
async fn however_a_frame_ends_its_place_comes_back() {
    let (a, b) = pair_within(LONG).await;
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    let nothing = |b: &Arc<Federation>| {
        let s = b.stats();
        (s.open, s.unknown_open) == (0, 0)
    };
    // The first is unknown, the second, once a was answered, known.
    for round in 0..2 {
        // Not a frame, no reply, a panic, and a late answer.
        assert_eq!(a.exchange_raw(b.key_id(), b"junk").await.unwrap(), b"");
        assert!(!answered(&a, &b, "silent").await);
        assert!(!answered(&a, &b, "bug").await);
        assert!(answered(&a, &b, "slow").await);
        let event = from_json(&json!({
            "v": 1, "board": BOARD, "recipient": "bob", "epoch": EPOCH, "dseq": 1, "seq": 1, "kind": "message"
        }))
        .unwrap();
        a.event(b.key_id(), BOARD, event).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        until(&format!("all places are back, round {round}"), || {
            nothing(&b)
        })
        .await;
    }
    // A stream reset halfway, one too long, and a connection that ends while
    // its call runs.
    let other = raw(42, None).await;
    let conn = other.connect(b.addr(), ALPN).await.unwrap();
    let (mut send, _recv) = conn.open_bi().await.unwrap();
    send.write_all(b"{").await.unwrap();
    until("it is taken", || b.stats().unknown_open == 1).await;
    send.reset(0u32.into()).unwrap();
    until("a reset frame is done", || nothing(&b)).await;
    let (mut send, _recv) = conn.open_bi().await.unwrap();
    let _ = send.write_all(&vec![b' '; 1_000_000]).await;
    until("a long frame is done", || nothing(&b)).await;
    let (mut send, _recv) = conn.open_bi().await.unwrap();
    let text = signed_query(42, &b, "held");
    send.write_all(text.as_bytes()).await.unwrap();
    send.finish().unwrap();
    until("it is taken", || b.stats().unknown_open == 1).await;
    conn.close(0u32.into(), b"");
    until("its connection is gone", || b.stats().connections == 1).await;
    GO.notify_one();
    a.close().await;
    until("all is given back", || b.stats() == NOTHING_OPEN).await;
}

#[tokio::test]
async fn an_idle_connection_is_closed_and_the_next_call_dials_again() {
    let (a, b) = pair().await;
    b.set_limits(Limits {
        // Time for the frame to follow its new connection.
        idle: Duration::from_millis(1_500),
        unknown_idle: Duration::from_secs(1),
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    let unknown = raw(43, None).await;
    let conn = unknown.connect(b.addr(), ALPN).await.unwrap();
    tokio::time::timeout(LONG, conn.closed())
        .await
        .expect("closed");
    for _ in 0..3 {
        // Each call dials again, and none is lost.
        let called = std::time::Instant::now();
        assert!(answered(&a, &b, "bob").await);
        until("it is closed", || b.stats().connections == 0).await;
        let open = called.elapsed();
        assert!(open >= Duration::from_millis(1_500), "{open:?}");
    }
}

#[tokio::test]
async fn a_new_machine_gets_in_when_the_connections_are_all_taken() {
    let (a, b) = pair_within(LONG).await;
    b.set_limits(Limits {
        unknown_open: 1,
        unknown_connections: 2,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    let mut idle = Vec::new();
    for seed in 44..48 {
        let m = raw(seed, None).await;
        let conn = m.connect(b.addr(), ALPN).await.unwrap();
        idle.push((m, conn));
    }
    until("two are left", || b.stats().connections == 2).await;
    assert!(answered(&a, &b, "bob").await);
    assert!(b.stats().connections <= 2);
}

#[tokio::test]
async fn a_connection_closed_to_make_room_ends_at_once() {
    let (_, b) = pair().await;
    b.set_limits(Limits {
        unknown_connections: 1,
        // Not what closes it.
        unknown_idle: 10 * LONG,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(String::new())));
    let (first, second) = (raw(51, None).await, raw(52, None).await);
    let old = first.connect(b.addr(), ALPN).await.unwrap();
    until("the first is counted", || b.stats().connections == 1).await;
    let new = second.connect(b.addr(), ALPN).await.unwrap();
    tokio::time::timeout(LONG, old.closed())
        .await
        .expect("closed");
    assert!(new.close_reason().is_none());
}

#[tokio::test]
async fn an_answered_home_query_does_not_make_a_machine_known() {
    let (_, b) = pair().await;
    // Three frames for all unknown machines, and never another.
    b.set_limits(Limits {
        unknown_per_second: 0.0,
        unknown_burst: 3.0,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(Echo::default()));
    let ask = async |from: &Arc<Federation>, seed: u8, body: jcs::Value| {
        let frame = signed(seed, &b, body);
        let answer = from.exchange_raw(b.key_id(), frame.as_bytes()).await;
        !answer.unwrap().is_empty()
    };
    // A call peer policy judged makes one known: the rest of its calls are
    // not from the shared allowance.
    let peer = machine(53, &b).await;
    assert!(ask(&peer, 53, inbox_query("bob")).await);
    for _ in 0..5 {
        assert!(ask(&peer, 53, home_query_body()).await);
    }
    // Any machine may ask for a home record, so that does not.
    let stranger = machine(54, &b).await;
    assert!(ask(&stranger, 54, home_query_body()).await);
    assert!(ask(&stranger, 54, home_query_body()).await);
    assert!(!ask(&stranger, 54, home_query_body()).await);
}

#[tokio::test]
async fn a_home_this_machine_called_has_its_own_allowance_for_events() {
    let (a, b) = pair().await;
    // Unknown machines have used up what they share.
    b.set_limits(Limits {
        unknown_per_second: 0.0,
        unknown_burst: 0.0,
        ..Limits::default()
    });
    let echo = Arc::new(Echo::default());
    let _serve = b.serve(echo.clone());
    let _home_serves = a.serve(Arc::new(Echo::default()));
    assert!(answered(&b, &a, "bob").await);
    let event = from_json(&json!({
        "v": 1, "board": BOARD, "recipient": "bob", "epoch": EPOCH, "dseq": 1, "seq": 1, "kind": "message"
    }))
    .unwrap();
    let stranger = machine(55, &b).await;
    stranger
        .event(b.key_id(), BOARD, event.clone())
        .await
        .unwrap();
    a.event(b.key_id(), BOARD, event).await.unwrap();
    until("the home's event is here", || {
        !echo.events.lock().unwrap().is_empty()
    })
    .await;
    let events = echo.events.lock().unwrap();
    assert!(events.iter().all(|e| e.from == a.key_id()), "{events:?}");
}

#[tokio::test]
async fn unknown_machines_share_one_replay_table() {
    let (a, b) = pair().await;
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    // The host allows a's first call, so a is known from then on.
    assert!(answered(&a, &b, "bob").await);
    // One id short of full, from as many machines.
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as i64;
    let mut seen = Seen::new();
    for n in 1..MAX_SEEN_UNKNOWN {
        assert!(seen.insert_unknown(&format!("m{n}"), &n.to_string(), now));
    }
    b.set_seen(seen);
    let (last, late) = (machine(56, &b).await, machine(57, &b).await);
    assert!(answered(&last, &b, "bob").await);
    assert!(!answered(&late, &b, "bob").await);
    assert!(answered(&a, &b, "bob").await);
}

#[tokio::test]
async fn a_handshake_nobody_finishes_is_given_up_and_holds_up_no_other() {
    let (a, b) = pair_within(LONG).await;
    b.set_limits(Limits {
        handshakes: 2,
        unvalidated_handshakes: 1,
        handshake_timeout: Duration::from_secs(5),
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    // The first packets of a machine that dials this socket, passed on to b
    // with none of b's answers coming back.
    let relay = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let mut via = iroh::EndpointAddr::new(b.addr().id);
    via.addrs
        .insert(iroh::TransportAddr::Ip(relay.local_addr().unwrap()));
    let port = b.addr().ip_addrs().next().unwrap().port();
    let dialer = raw(48, None).await;
    let dial = tokio::spawn(async move { dialer.connect(via, ALPN).await.is_ok() });
    let mut packet = [0u8; 2_048];
    let forward = async {
        loop {
            let (n, from) = relay.recv_from(&mut packet).await.unwrap();
            // b's own answers come here too, and go nowhere.
            if from.port() != port {
                let _ = relay.send_to(&packet[..n], ("127.0.0.1", port)).await;
            }
        }
    };
    tokio::select! {
        _ = forward => {}
        () = until("a handshake is open", || b.handshakes() == 1) => {}
    }
    // One place is taken, so a has to show its address first, and
    // gets in.
    assert!(answered(&a, &b, "bob").await);
    until("it is given up", || b.handshakes() == 0).await;
    dial.abort();
}

/// An address of `to` behind a new UDP socket on `ip`, which passes each
/// packet on after `delay`. With `stall`, a dial gets no further than showing
/// its address: only its first packet and the one that answers `to`'s Retry
/// packet get there, and only the Retry packet comes back.
async fn behind(
    ip: &str,
    delay: Duration,
    to: &Arc<Federation>,
    stall: bool,
) -> iroh::EndpointAddr {
    let socket = Arc::new(tokio::net::UdpSocket::bind((ip, 0)).await.unwrap());
    let mut via = iroh::EndpointAddr::new(to.addr().id);
    via.addrs
        .insert(iroh::TransportAddr::Ip(socket.local_addr().unwrap()));
    let port = to.addr().ip_addrs().next().unwrap().port();
    tokio::spawn(async move {
        let mut packet = [0u8; 2_048];
        let mut dialer = None;
        let mut ids = std::collections::HashSet::new();
        loop {
            // Windows reports a port that closed as an error here.
            let Ok((n, from)) = socket.recv_from(&mut packet).await else {
                continue;
            };
            let target = if from.port() == port {
                // A long header of type 3 is a Retry packet.
                dialer.filter(|_| !stall || packet[0] & 0xf0 == 0xf0)
            } else {
                dialer = Some(from);
                // Each of the two is the first with its destination ID.
                let id = packet[6..6 + usize::from(packet[5])].to_vec();
                let passes = !stall || (packet[0] & 0x80 != 0 && ids.insert(id));
                passes.then(|| ([127, 0, 0, 1], port).into())
            };
            let Some(target) = target else { continue };
            let (socket, packet) = (socket.clone(), packet[..n].to_vec());
            tokio::spawn(async move {
                tokio::time::sleep(delay).await;
                let _ = socket.send_to(&packet, target).await;
            });
        }
    });
    via
}

#[tokio::test]
async fn a_known_machine_gets_in_while_others_never_finish_their_handshakes() {
    let (a, b) = pair().await;
    b.set_limits(Limits {
        handshakes: 8,
        unvalidated_handshakes: 2,
        handshake_timeout: LONG,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    // The known machine dials anew each time, as a one-shot command does,
    // from 40 ms away.
    let dial_anew = async || {
        let off = BindOptions { relay: false };
        let again = Federation::bind(Arc::new(Machine::from_seed([1; 32])), off)
            .await
            .unwrap()
            .with_timeout(LONG);
        again.learn(behind("127.0.0.1", Duration::from_millis(40), &b, false).await);
        let got = answered(&again, &b, "bob").await;
        again.close().await;
        got
    };
    assert!(dial_anew().await);
    // Machines at another address that start one handshake after another.
    let strangers = tokio::spawn({
        let b = b.clone();
        async move {
            let mut from = Vec::new();
            for seed in 61..65 {
                let via = behind("127.0.0.2", Duration::ZERO, &b, true).await;
                from.push((raw(seed, None).await, via));
            }
            let mut dials = tokio::task::JoinSet::new();
            for (m, via) in from.iter().cycle() {
                let (m, via) = (m.clone(), via.clone());
                dials.spawn(async move { m.connect(via, ALPN).await.is_ok() });
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    });
    until("the places are taken", || b.handshakes() == 8).await;
    for i in 0..10 {
        assert!(dial_anew().await, "dial {i}");
        assert!(b.handshakes() <= 8);
    }
    strangers.abort();
}

#[tokio::test]
async fn a_handshake_from_an_address_nobody_showed_goes_first() {
    let (a, b) = pair().await;
    b.set_limits(Limits {
        handshakes: 4,
        unvalidated_handshakes: 1,
        // Neither of these is what closes the first one.
        handshake_timeout: 10 * LONG,
        unknown_idle: 10 * LONG,
        ..Limits::default()
    });
    let _serve = b.serve(Arc::new(OnePeer(a.key_id().to_owned())));
    // The first one need not show its address. Its answers are slow to come.
    let via = behind("127.0.0.1", Duration::from_millis(1_500), &b, false).await;
    let first = raw(66, None).await;
    // Made before it dials: that takes time, and it must still be in
    // progress when the places are taken.
    let mut others = Vec::new();
    for seed in 67..73 {
        let via = behind("127.0.0.2", Duration::ZERO, &b, true).await;
        others.push((raw(seed, None).await, via));
    }
    let first = tokio::spawn(async move {
        let Ok(conn) = first.connect(via, ALPN).await else {
            return false;
        };
        // One that was given up closes as soon as it is open.
        tokio::time::timeout(LONG, conn.closed()).await.is_err()
    });
    until("the first is in progress", || b.handshakes() == 1).await;
    // The others did, and all come from one address, which holds the most.
    let mut dials = tokio::task::JoinSet::new();
    for (m, via) in others {
        dials.spawn(async move { m.connect(via, ALPN).await.is_ok() });
    }
    until("the places are taken", || b.handshakes() == 4).await;
    assert!(!first.await.unwrap());
}

/// Every line logged at `warn` or above on this thread.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn frames_from_other_machines_do_not_fill_the_log() {
    let log = Log::default();
    let writer = log.clone();
    let _capture = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_writer(move || writer.clone())
            .with_ansi(false)
            .finish(),
    );
    let (a, b) = pair().await;
    // A host that fails every call.
    let host = fake_host(|_| json!({"host_error": "the disk is full"})).await;
    let _serve = b.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(Some(
            HostClient::new(&host.url, host.secret.clone()).unwrap(),
        ))),
        events: Arc::new(EventRouter::new()),
    }));
    for i in 0..30 {
        if i % 2 == 0 {
            assert!(answered(&a, &b, "bob").await);
        } else {
            // The host's failure is not the asker's mistake.
            let e = home_record(&a, b.key_id(), BOARD, "ed25519:unused")
                .await
                .unwrap_err();
            assert!(e.contains("home_unreachable"), "{e}");
        }
        assert_eq!(a.exchange_raw(b.key_id(), b"junk").await.unwrap(), b"");
        // Within the shared allowance for unknown machines.
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
    let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    let ours = text.lines().filter(|l| l.contains("caravanserai")).count();
    assert_eq!(ours, 1, "{text}");
    assert!(text.contains("the disk is full"));
}

/// Answers every forward with a receipt the board really signed, for the
/// envelope of message "m-1" from "lead@cave".
struct OneReceipt;

impl Handler for OneReceipt {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move {
            let receipt = common::item(1, "message", None).receipt;
            from_json(&json!({"re": frame.id, "receipt": receipt}))
        })
    }
    fn event(&self, _: Frame) -> BoxFut<'_, ()> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn a_receipt_for_another_envelope_is_not_this_writes_receipt() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    let (a, b) = pair().await;
    let _serve = b.serve(Arc::new(OneReceipt));
    let api = |agent: &str| {
        let key = common::test_key();
        IrohBoardApi::new(a.clone(), b.key_id(), BOARD, &key, agent)
    };
    match api("bob").claim("m1", "T1", 1, None).await {
        Err(ApiError::Protocol(e)) => assert!(e.contains("another envelope"), "{e}"),
        other => panic!("{other:?}"),
    }
    // The write it is for gets it, with or without the sender written out.
    let mut envelope = common::envelope("message", None, "m-1");
    let mcp = IrohMcp::new(api("lead@cave"));
    for _ in 0..2 {
        let sent = mcp
            .message(call(1, "send", json!({"envelope": envelope})))
            .await
            .unwrap();
        let receipt = &sent["result"]["structuredContent"];
        assert_eq!(receipt["message_id"], "m-1", "{sent}");
        envelope.as_object_mut().unwrap().remove("sender");
    }
}

/// Answers a forward with a receipt that the board really signed. For agent
/// "stray" the `re` is that of another forward.
struct StrayReply;

impl Handler for StrayReply {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move {
            let re = match frame.agent() {
                Some("stray") => ulid::Ulid::new().to_string(),
                _ => frame.id,
            };
            let receipt = common::item(1, "message", None).receipt;
            from_json(&json!({"re": re, "receipt": receipt}))
        })
    }
    fn event(&self, _: Frame) -> BoxFut<'_, ()> {
        Box::pin(async {})
    }
}

/// The vectors of spec/vectors/frames.json test check 8 itself. This tests
/// that a request acts on its verdict.
#[tokio::test]
async fn a_request_drops_a_reply_that_fails_check_8() {
    let (a, b) = pair().await;
    let _serve = b.serve(Arc::new(StrayReply));
    let forward = async |agent: &str, board_key: &str| {
        let envelope = from_json(&common::envelope("message", None, "m-1")).unwrap();
        let body = forward_body(agent, envelope);
        let kind = FrameType::Forward;
        match a.request(b.key_id(), BOARD, kind, body, board_key).await {
            Ok(_) => "taken".to_owned(),
            Err(RequestError::Dropped(why)) => why,
            Err(other) => panic!("{other:?}"),
        }
    };
    let key = common::test_key();
    assert_eq!(forward("bob", &key).await, "taken");
    // The receipt is signed by another key than the one this machine trusts.
    let other = Machine::from_seed([9; 32]);
    assert_eq!(
        forward("bob", other.key_id()).await,
        "check 8: key is not the board key"
    );
    assert_eq!(
        forward("stray", &key).await,
        "check 8: not the reply to this request"
    );
}

/// A home of a later version: what it does with a call depends on the agent.
struct NewerHome;

impl Handler for NewerHome {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move {
            let page = json!({"epoch": EPOCH, "cursor": 0, "items": [], "extra": 1});
            let body = match frame.agent()? {
                "code" => json!({"error": {"error": "new_code", "message": "m"}}),
                "error" => json!({"error": {"error": "no_edge", "message": "m", "extra": 1}}),
                "page" => json!({"result": page}),
                "details" => {
                    json!({"error": {"error": "no_edge", "message": "m", "details": {"extra": 1}}})
                }
                "retry" => {
                    json!({"error": {"error": "no_edge", "message": "m", "details": {"retry": "same"}}})
                }
                _ => return None,
            };
            let mut body = body;
            body["re"] = json!(frame.id);
            from_json(&body)
        })
    }
    fn event(&self, _: Frame) -> BoxFut<'_, ()> {
        Box::pin(async {})
    }
}

/// What an agent is told in each case of spec section 15.1, rows Frame,
/// Inbox page and Error codes, and of an open member in `details` (15.2).
#[tokio::test]
async fn a_dropped_request_is_unreachable_and_a_dropped_reply_is_an_internal_error() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    let (a, b) = pair().await;
    let _serve = b.serve(Arc::new(NewerHome));
    let ask = async |agent: &str, tool: &str, args: Value| {
        let key = common::test_key();
        let mcp = IrohMcp::new(IrohBoardApi::new(a.clone(), b.key_id(), BOARD, &key, agent));
        mcp.message(call(1, tool, args)).await.unwrap()
    };
    let claim = json!({"board": BOARD, "message_id": "m1", "card_id": "T1", "generation": 1});
    let inbox = json!({"board": BOARD});

    for (tool, args) in [("claim", &claim), ("inbox", &inbox)] {
        // The home drops the request.
        let said = ask("silent", tool, args.clone()).await;
        let refusal = &said["result"]["structuredContent"];
        assert_eq!(refusal["error"], "home_unreachable", "{tool}: {said}");
        assert_eq!(refusal["details"]["retry"], "same", "{tool}: {said}");
        // This machine drops the reply.
        for agent in ["code", "error"] {
            let said = ask(agent, tool, args.clone()).await;
            assert_eq!(said["error"]["code"], -32603, "{tool}, {agent}: {said}");
            assert!(said.get("result").is_none(), "{tool}, {agent}: {said}");
        }
        // An open member is passed on.
        let said = ask("details", tool, args.clone()).await;
        let refusal = &said["result"]["structuredContent"];
        assert_eq!(refusal["error"], "no_edge", "{tool}: {said}");
        let details = json!({"extra": 1, "retry": "no"});
        assert_eq!(refusal["details"], details, "{tool}: {said}");
        // The home's own word on it stays.
        let said = ask("retry", tool, args.clone()).await;
        let refusal = &said["result"]["structuredContent"];
        assert_eq!(refusal["details"], json!({"retry": "same"}), "{said}");
    }
    let said = ask("page", "inbox", inbox).await;
    assert_eq!(said["error"]["code"], -32603, "{said}");
}

/// [`OneReceipt`], counting the frames it answers.
#[derive(Default)]
struct Counting(AtomicI64);

impl Handler for Counting {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        OneReceipt.request(frame)
    }
    fn event(&self, _: Frame) -> BoxFut<'_, ()> {
        Box::pin(async {})
    }
}

#[tokio::test]
async fn a_tool_call_without_an_id_does_not_run() {
    use caravanserai_daemon::adapter::proxy::McpProxy;
    use caravanserai_daemon::federation::mcp::IrohMcp;
    let (a, b) = pair().await;
    let home = Arc::new(Counting::default());
    let _serve = b.serve(home.clone());
    let sent = || home.0.load(Ordering::SeqCst);
    let api = IrohBoardApi::new(
        a.clone(),
        b.key_id(),
        BOARD,
        &common::test_key(),
        "lead@cave",
    );
    let proxy = McpProxy::start().await.unwrap();
    let reg = proxy
        .register_local(Arc::new(IrohMcp::new(api)), None)
        .unwrap();
    let post = async |message: &Value| rpc(&reg.url, &reg.authorization(), message.clone()).await;
    let envelope = common::envelope("message", None, "m-1");
    let mut message = call(1, "send", json!({"envelope": envelope}));

    // Null is not an id a request may have.
    message["id"] = Value::Null;
    let (status, answer) = post(&message).await;
    let answer = answer.unwrap();
    assert_eq!(status, 200);
    assert_eq!(answer["error"]["code"], -32600, "{answer}");
    assert_eq!(answer["id"], Value::Null);
    // A call without one is a notification, which no tool is.
    message.as_object_mut().unwrap().remove("id");
    assert_eq!(post(&message).await, (202, None));
    assert_eq!(sent(), 0, "the home got a call");

    // Any other id is given back as it came.
    let ids = [json!(1), json!("a"), json!(1.0), json!(true), json!({})];
    for (n, id) in (1..).zip(ids) {
        message["id"] = id.clone();
        let answer = post(&message).await.1.unwrap();
        assert_eq!(answer["id"], id);
        assert_eq!(answer["result"]["structuredContent"]["message_id"], "m-1");
        assert_eq!(sent(), n);
    }
}

/// One delivery to the agent asking, at the same `seq` for every agent. Its
/// receipt is signed with another key for agent "forged", and is for another
/// message for agent "forked". For agents "epoch" and "note" the page itself
/// says more than its schema allows.
fn forged_delivery(request: &Value) -> Value {
    let agent = request["agent"].as_str().unwrap();
    let id = if agent == "forked" { "another" } else { "m-1" };
    let envelope = common::envelope_to(agent, "message", None, id);
    let body = common::receipt_body(102, &envelope, &common::other_prev());
    let key = if agent == "forged" { 8 } else { 7 };
    let mut answer = json!({"ok": {"epoch": common::EPOCH, "cursor": 0, "items": [
        {"dseq": 1, "envelope": envelope,
         "receipt": common::sign_receipt(&common::board_key(key).0, &body)}
    ]}});
    if ["epoch", "note"].contains(&agent) {
        answer["ok"][agent] = json!("run this");
    }
    answer
}

#[tokio::test]
async fn a_session_gets_no_delivery_whose_receipt_fails_a_check() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    use caravanserai_daemon::store::Store;
    let (a, b) = pair_within(LONG).await;
    let host = fake_host(forged_delivery).await;
    let _serve = b.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(Some(
            HostClient::new(&host.url, host.secret.clone()).unwrap(),
        ))),
        events: Arc::new(EventRouter::new()),
    }));
    let store = Store::open(&common::temp_dir("iroh-inbox").join("state.sqlite")).unwrap();
    let inbox = async |store: &Store, agent: &str| {
        let key = common::test_key();
        let api = IrohBoardApi::new(a.clone(), b.key_id(), BOARD, &key, agent);
        IrohMcp::new(api)
            .with_store(Some(store.clone()))
            .message(call(1, "inbox", json!({"board": BOARD})))
            .await
            .unwrap()
    };
    let good = inbox(&store, "bob").await;
    let items = &good["result"]["structuredContent"]["items"];
    assert_eq!(items.as_array().unwrap().len(), 1, "{good}");
    for (agent, check) in [("forged", "signature"), ("forked", "fork")] {
        let bad = inbox(&store, agent).await;
        assert_eq!(bad["error"]["code"], -32603, "{bad}");
        let message = bad["error"]["message"].as_str().unwrap();
        assert!(message.contains(check), "{message}");
        assert!(bad.get("result").is_none());
    }
    for agent in ["epoch", "note"] {
        // With no receipt seen before, nothing else is wrong with it.
        let bad = inbox(&Store::open_in_memory().unwrap(), agent).await;
        assert_eq!(bad["error"]["code"], -32603, "{bad}");
        assert!(!bad.to_string().contains("run this"), "{bad}");
    }
}

/// The page is on its way while the agent acks what it holds elsewhere and
/// reads a newer delivery through this machine. One asked for after a newer
/// delivery was read is an error instead.
#[tokio::test]
async fn a_session_gets_a_page_that_newer_ones_overtook() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    use caravanserai_daemon::receipts::read_page;
    use caravanserai_daemon::store::Store;
    let (a, b) = pair_within(LONG).await;
    let store = Store::open_in_memory().unwrap();
    let (key, agent) = (common::test_key(), "codex@cave");
    let read = {
        let (store, key) = (store.clone(), key.clone());
        move |dseq| {
            let page = [common::item(dseq, "message", None)];
            let page = read_page(&page, BOARD, &key, agent).unwrap();
            let checked = store.check_receipts(BOARD, agent, common::EPOCH, &page);
            checked.unwrap().unwrap();
        }
    };
    read(1);
    // The first page holds 2 and the second 3, neither read before.
    let next = Arc::new(AtomicI64::new(2));
    let host = fake_host(move |_| {
        read(4);
        let late = common::item(next.fetch_add(1, Ordering::SeqCst), "message", None);
        json!({"ok": {"epoch": common::EPOCH, "cursor": 1, "items": [
            {"dseq": late.dseq, "envelope": late.envelope, "receipt": late.receipt}
        ]}})
    })
    .await;
    let _serve = b.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(Some(
            HostClient::new(&host.url, host.secret.clone()).unwrap(),
        ))),
        events: Arc::new(EventRouter::new()),
    }));
    let api = IrohBoardApi::new(a.clone(), b.key_id(), BOARD, &key, agent);
    let mcp = IrohMcp::new(api).with_store(Some(store));
    let inbox = || mcp.message(call(1, "inbox", json!({"board": BOARD})));
    let got = inbox().await.unwrap();
    let items = &got["result"]["structuredContent"]["items"];
    assert_eq!(items[0]["dseq"], 2, "{got}");
    let bad = inbox().await.unwrap();
    assert!(bad.get("result").is_none(), "{bad}");
    let message = bad["error"]["message"].as_str().unwrap();
    assert!(message.contains("was read before"), "{message}");
}

#[tokio::test]
async fn an_envelope_that_is_not_plain_json_is_refused_with_its_reason() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    let (a, b) = pair().await;
    // Nothing serves `b`: a call that is forwarded is `home_unreachable`.
    let mcp = IrohMcp::new(IrohBoardApi::new(
        a.clone(),
        b.key_id(),
        BOARD,
        "ed25519:unused",
        "bob",
    ));
    let refused = async |tool: &str, args: Value| {
        let answer = mcp.message(call(1, tool, args)).await.unwrap();
        assert_eq!(answer["result"]["isError"], true, "{answer}");
        answer["result"]["structuredContent"].clone()
    };
    let envelope = |board: Option<&str>, x: Value| {
        let mut e = json!({
            "v": 1, "message_id": "m1", "recipient": "carol", "kind": "message",
            "payload": {"x": x}
        });
        if let Some(b) = board {
            e["board"] = json!(b);
        }
        e
    };
    let mut deep = json!(1);
    for _ in 0..caravanserai_core::jcs::MAX_DEPTH - 1 {
        deep = json!([deep]);
    }
    let big = json!(1e300);
    let not_plain = [
        (
            "send",
            json!({"envelope": envelope(Some(BOARD), big.clone())}),
            "integer_out_of_range",
        ),
        (
            "send",
            json!({"envelope": envelope(Some(BOARD), deep)}),
            "too_deep",
        ),
        // Before what else is wrong with it: no version and no board.
        (
            "send",
            json!({"envelope": {"payload": big.clone()}}),
            "integer_out_of_range",
        ),
        // The card tools build an envelope too.
        (
            "claim",
            json!({"board": BOARD, "message_id": "m1", "card_id": "T1", "generation": big.clone()}),
            "integer_out_of_range",
        ),
    ];
    for (tool, args, reason) in not_plain {
        let e = refused(tool, args.clone()).await;
        assert_eq!(e["error"], "not_plain_json", "{args}: {e}");
        assert_eq!(
            e["details"],
            json!({"reason": reason, "retry": "changed"}),
            "{args}"
        );
    }

    // Plain JSON that names no board: version, size, then shape.
    let mut old = envelope(None, json!("x".repeat(262_144)));
    old["v"] = json!(2);
    let e = refused("send", json!({"envelope": old})).await;
    assert_eq!(e["error"], "unsupported_version", "{e}");
    assert_eq!(e["details"], json!({"supported": [1], "retry": "changed"}));
    let large = envelope(None, json!("x".repeat(262_144)));
    let e = refused("send", json!({"envelope": large})).await;
    assert_eq!(e["error"], "too_large", "{e}");
    assert_eq!(e["details"], json!({"limit": 262_144, "retry": "changed"}));
    let e = refused("send", json!({"envelope": envelope(None, json!(1))})).await;
    assert_eq!(e["error"], "bad_envelope", "{e}");

    // An envelope for a board not served here is that before anything else,
    // given as an object or as text.
    let other = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    for given in [
        envelope(Some(other), big),
        json!(format!(r#"{{"v":1,"v":1,"board":"{other}"}}"#)),
    ] {
        let e = refused("send", json!({"envelope": given})).await;
        assert_eq!(e["error"], "wrong_board", "{e}");
    }
}
