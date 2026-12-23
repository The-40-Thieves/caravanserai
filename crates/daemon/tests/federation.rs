//! Federation over iroh between two daemons on this machine (THE-1929):
//! the transport's checks, a home that relays to a fake Bun host, and an
//! agent's BoardApi over iroh. Relays are off: each endpoint learns the
//! other's direct address.

mod common;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::federation::{
    Frame, FrameType, MAX_SEEN_PER_PEER, QueryTool, Seen, home_query_body, query_body,
};
use caravanserai_core::jcs;
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::api::{ApiError, BoardApi};
use caravanserai_daemon::federation::client::{EventRouter, IrohBoardApi, Node, home_record};
use caravanserai_daemon::federation::home::{HomeService, HostClient};
use caravanserai_daemon::federation::rate::FrameRate;
use caravanserai_daemon::federation::transport::{BindOptions, Federation, Handler, RequestError};
use caravanserai_daemon::federation::{Machine, from_json, to_json};
use serde_json::{Value, json};
use tokio::sync::Notify;

const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const EPOCH: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D50";

async fn pair() -> (Arc<Federation>, Arc<Federation>) {
    let off = BindOptions { relay: false };
    let a = Federation::bind(Arc::new(Machine::from_seed([1; 32])), off)
        .await
        .unwrap();
    let b = Federation::bind(Arc::new(Machine::from_seed([2; 32])), off)
        .await
        .unwrap();
    a.learn(b.addr());
    b.learn(a.addr());
    (
        a.with_timeout(Duration::from_secs(5)),
        b.with_timeout(Duration::from_secs(5)),
    )
}

/// Answers every query with its own body, and records events.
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
            let body = json!({"re": frame.id, "result": to_json(&frame.body).unwrap()});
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
    assert_eq!(result["agent"], "bob");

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
    for _ in 0..50 {
        if !echo.events.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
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
    .with_timeout(Duration::from_secs(5));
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
    let b = b.with_timeout(Duration::from_millis(1_500));
    b.set_frame_rate(FrameRate::new(200.0, 200.0, 2));
    let _serve = b.serve(Arc::new(Echo::default()));

    let stalled = iroh::Endpoint::builder(iroh::endpoint::presets::Minimal)
        .relay_mode(iroh::RelayMode::Disabled)
        .secret_key(iroh::SecretKey::from_bytes(&[3; 32]))
        .bind()
        .await
        .unwrap();
    let conn = stalled
        .connect(b.addr(), caravanserai_daemon::federation::ALPN)
        .await
        .unwrap();
    // Two requests that start and never finish.
    let mut open = Vec::new();
    for _ in 0..2 {
        let (mut send, recv) = conn.open_bi().await.unwrap();
        send.write_all(b"{").await.unwrap();
        open.push((send, recv));
    }
    // A third is dropped at once, long before the others time out.
    let (mut send, mut recv) = conn.open_bi().await.unwrap();
    send.write_all(b"{").await.unwrap();
    let ended = tokio::time::timeout(Duration::from_millis(700), recv.read_to_end(1)).await;
    assert_eq!(ended.expect("dropped at once").unwrap(), b"");
    // The first two are given up after the timeout, with no answer.
    for (_send, mut recv) in open {
        let ended = tokio::time::timeout(Duration::from_secs(5), recv.read_to_end(1)).await;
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
    let (a, b) = pair().await;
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

async fn fake_host(answer: fn(&Value) -> Value) -> FakeHost {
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
    std::fs::write(&secret, format!("{}\n", "a".repeat(64))).unwrap();
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let seen = seen.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                    let seen = seen.clone();
                    async move {
                        let auth = req
                            .headers()
                            .get("authorization")
                            .map(|h| h.to_str().unwrap().to_owned());
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let status =
                            if auth.as_deref() == Some(&format!("Bearer {}", "a".repeat(64))) {
                                200
                            } else {
                                401
                            };
                        let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        seen.lock().unwrap().push(request.clone());
                        // A string answer is sent as written (the NDJSON event stream).
                        let out = match answer(&request) {
                            Value::String(s) => s,
                            v => v.to_string(),
                        };
                        Ok::<_, std::convert::Infallible>(
                            hyper::Response::builder()
                                .status(status)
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

fn host_answer(request: &Value) -> Value {
    match request["op"].as_str() {
        Some("query") if request["agent"] == "carol" => {
            json!({"error": "unauthenticated", "message": "peer policy", "status": 401})
        }
        Some("query") if request["board"] != BOARD => {
            json!({"error": "wrong_board", "message": "not here", "status": 400})
        }
        Some("query") => json!({"ok": {"epoch": "E", "cursor": 0, "items": []}}),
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
    assert_eq!(page.epoch, "E");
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
            json!({"v": 1, "board": BOARD, "message_id": "m1", "recipient": "@board", "kind": "card.claim",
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
    tokio::time::timeout(Duration::from_secs(5), wake.notified())
        .await
        .unwrap();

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
            for _ in 0..250 {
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
    let ends = tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(ends, [(BOARD.to_owned(), BoardEnd::Shutdown)]);
    tokio::time::timeout(Duration::from_secs(5), pump)
        .await
        .unwrap()
        .unwrap();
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
    let a = a.with_timeout(Duration::from_secs(5));
    let _serve = b.serve(Arc::new(Echo::default()));
    // c is gone: dialing it takes until the connect gives up.
    let gone = c.key_id().to_owned();
    c.close().await;

    let started = std::time::Instant::now();
    let slow = tokio::spawn({
        let a = a.clone();
        async move {
            let r = a
                .request(&gone, BOARD, FrameType::Query, home_query_body(), "k")
                .await;
            (r.is_err(), started.elapsed())
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let reply = a
        .request(b.key_id(), BOARD, FrameType::Query, inbox_query("bob"), "k")
        .await
        .unwrap();
    let fast = started.elapsed();
    assert_eq!(reply.from, b.key_id());
    let (failed, slow) = slow.await.unwrap();
    assert!(failed);
    // Before the fix the healthy request waited out the dead dial (5 s).
    assert!(
        fast < Duration::from_secs(2) && fast < slow,
        "healthy {fast:?}, gone {slow:?}"
    );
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
    let ends = tokio::time::timeout(Duration::from_secs(10), daemon.run(config.boards, stop_rx))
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

    let (client, home) = pair().await;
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
            "claim",
            "heartbeat",
            "transition",
            "link"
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
    assert_eq!(result["structuredContent"]["epoch"], "E");
    assert_ne!(result["isError"], true);
    assert_eq!(
        host.calls.lock().unwrap().last().unwrap()["args"],
        json!({"limit": 5})
    );

    // Another board is refused here, without a call to the home.
    let calls = host.calls.lock().unwrap().len();
    let other = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let (_, wrong) = rpc(&url, &auth, call(4, "inbox", json!({"board": other}))).await;
    let result = &wrong.unwrap()["result"];
    assert_eq!(result["isError"], true);
    assert_eq!(result["structuredContent"]["error"], "wrong_board");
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
