//! Conformance cases 18, 19, 22 and 27 (spec/v1.md section 16) end to end over
//! iroh (THE-2020): real iroh endpoints, this crate's home service, and a
//! real Bun host behind it (BoardHost and its loopback federation endpoint,
//! started from `fixture/iroh-home.ts`).
//!
//! Three machines on this one: the home, a client peer policy allows for
//! alice and bob, and a stranger it allows for carol only. Relays are off.
//!
//! Needs bun, the repository's `bun install`, and the release wasm build
//! (`cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown
//! --release`). Without them the tests are skipped, unless
//! CARAVANSERAI_IROH_E2E=1, which makes anything missing fail (CI sets it).

mod common;

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use caravanserai_core::federation::{
    FrameType, MAX_FRAME_BYTES, MachineKey, QueryTool, forward_body, frame, query_body,
};
use caravanserai_core::jcs;
use caravanserai_daemon::api::{ApiError, BoardApi};
use caravanserai_daemon::federation::client::{EventRouter, IrohBoardApi, Node};
use caravanserai_daemon::federation::home::{HomeService, HostClient};
use caravanserai_daemon::federation::transport::{BindOptions, Federation, RequestError};
use caravanserai_daemon::federation::{Machine, from_json, to_json};
use serde_json::{Value, json};

const CLIENT: [u8; 32] = [1; 32];
const HOME: [u8; 32] = [2; 32];
const STRANGER: [u8; 32] = [3; 32];

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn wasm() -> PathBuf {
    root().join("target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm")
}

/// Whether the end-to-end tests can run here; panics when CI requires them.
fn ready() -> bool {
    let bun = Command::new("bun")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success());
    let missing: Vec<&str> = [
        (!bun).then_some("bun"),
        (!wasm().exists()).then_some("the release wasm build"),
    ]
    .into_iter()
    .flatten()
    .collect();
    if missing.is_empty() {
        return true;
    }
    if std::env::var("CARAVANSERAI_IROH_E2E").as_deref() == Ok("1") {
        panic!(
            "CARAVANSERAI_IROH_E2E=1 but {} missing",
            missing.join(" and ")
        );
    }
    eprintln!(
        "skipping the iroh end-to-end tests: {} missing",
        missing.join(" and ")
    );
    false
}

/// The Bun host process; killed when dropped.
struct BunHost {
    child: Child,
    url: String,
    /// The host's own MCP server, as an HTTPS home's.
    mcp: String,
    secret: PathBuf,
    board: String,
    key: String,
    /// Another board of the host, which has moved away.
    moved: String,
}

impl Drop for BunHost {
    fn drop(&mut self) {
        // Closing stdin ends it cleanly (it removes its own directory);
        // kill in case it does not.
        drop(self.child.stdin.take());
        for _ in 0..50 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn bun_host(home: &str, peers: &[(&str, &str)]) -> BunHost {
    let args = json!({
        "home": format!("iroh:{home}"),
        "peers": peers.iter().map(|(m, a)| json!([m, a])).collect::<Vec<_>>(),
    });
    let mut child = Command::new("bun")
        .arg("crates/daemon/tests/fixture/iroh-home.ts")
        .arg(args.to_string())
        .current_dir(root())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("start bun");
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let started: Value = serde_json::from_str(&line)
        .unwrap_or_else(|e| panic!("the Bun host did not start ({e}): {line:?}"));
    let s = |k: &str| started[k].as_str().unwrap().to_owned();
    BunHost {
        url: s("url"),
        mcp: s("mcp"),
        secret: PathBuf::from(s("secret")),
        board: s("board"),
        key: s("key"),
        moved: s("moved"),
        child,
    }
}

/// Three machines and a Bun host behind the home's daemon.
struct Net {
    home: Arc<Federation>,
    client: Arc<Federation>,
    stranger: Arc<Federation>,
    host: BunHost,
    service: Arc<HomeService>,
    _serve: tokio::task::JoinHandle<()>,
}

async fn net() -> Net {
    let off = BindOptions { relay: false };
    let bind = |seed| Federation::bind(Arc::new(Machine::from_seed(seed)), off);
    let home = bind(HOME).await.unwrap();
    let client = bind(CLIENT).await.unwrap();
    let stranger = bind(STRANGER).await.unwrap();
    for m in [&client, &stranger] {
        m.learn(home.addr());
        home.learn(m.addr());
    }
    let host = bun_host(
        home.key_id(),
        &[
            (client.key_id(), "alice"),
            (client.key_id(), "bob"),
            (stranger.key_id(), "carol"),
        ],
    );
    let service = Arc::new(HomeService::new(Some(
        HostClient::new(&host.url, host.secret.clone()).unwrap(),
    )));
    let serve = home.serve(Arc::new(Node {
        home: service.clone(),
        events: Arc::new(EventRouter::new()),
    }));
    let t = Duration::from_secs(30);
    Net {
        home: home.with_timeout(t),
        client: client.with_timeout(t),
        stranger: stranger.with_timeout(t),
        host,
        service,
        _serve: serve,
    }
}

impl Net {
    fn api(&self, machine: &Arc<Federation>, agent: &str) -> IrohBoardApi {
        IrohBoardApi::new(
            machine.clone(),
            self.home.key_id(),
            &self.host.board,
            &self.host.key,
            agent,
        )
    }

    fn message(&self, id: &str) -> jcs::Value {
        from_json(&json!({
            "v": 1, "board": self.host.board, "message_id": id, "kind": "message",
            "recipient": "bob", "payload": {"text": id},
        }))
        .unwrap()
    }

    /// A forward from `machine` (signed by it) as `agent`, checked as
    /// `Federation::request` checks every reply.
    async fn forward(
        &self,
        machine: &Arc<Federation>,
        agent: &str,
        envelope: jcs::Value,
    ) -> Result<Result<Value, Value>, RequestError> {
        let reply = machine
            .request(
                self.home.key_id(),
                &self.host.board,
                FrameType::Forward,
                forward_body(agent, envelope),
                &self.host.key,
            )
            .await?;
        Ok(match reply.reply().expect("a result") {
            Ok(r) => Ok(to_json(r).unwrap()),
            Err(e) => Err(to_json(e).unwrap()),
        })
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

/// A signed frame as text, from `key`, with an id made at `ms`.
fn signed(
    key: &MachineKey,
    to: &str,
    board: &str,
    kind: FrameType,
    body: jcs::Value,
    ms: u64,
) -> String {
    let id = ulid::Ulid::from_parts(ms, rand_bits()).to_string();
    key.sign(frame(kind, key.key_id(), to, board, &id, body))
}

fn rand_bits() -> u128 {
    ulid::Ulid::new().random()
}

fn inbox_query(agent: &str, limit: u32) -> jcs::Value {
    query_body(
        agent,
        QueryTool::Inbox,
        from_json(&json!({"limit": limit})).unwrap(),
    )
}

/// What the receiver sent back: `None` when it finished the stream empty,
/// which is how it drops a frame. A connection, stream or timeout failure
/// says nothing about the receiver's checks, so it fails the test.
async fn send_raw(from: &Federation, to: &str, text: &[u8]) -> Option<Value> {
    let bytes = from
        .exchange_raw(to, text)
        .await
        .unwrap_or_else(|e| panic!("the exchange itself failed: {e}"));
    (!bytes.is_empty()).then(|| serde_json::from_slice(&bytes).expect("a JSON reply"))
}

/// The daemon's debug log on this thread. A dropped frame gets no reason on
/// the wire, only in the receiver's log. A tokio test runs every task on the
/// thread that holds this.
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

impl Log {
    fn capture() -> (Self, tracing::subscriber::DefaultGuard) {
        let log = Log::default();
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_env_filter("caravanserai_daemon=debug")
            .with_writer(move || writer.clone())
            .finish();
        (log, tracing::subscriber::set_default(subscriber))
    }

    /// Send `text` and check that the receiver dropped it, for `reason`.
    async fn dropped(&self, from: &Federation, to: &str, text: &[u8], reason: &str) {
        self.0.lock().unwrap().clear();
        assert_eq!(send_raw(from, to, text).await, None, "{reason}");
        let log = String::from_utf8(self.0.lock().unwrap().clone()).unwrap();
        assert!(
            log.contains("dropped a frame") && log.contains(reason),
            "not dropped for {reason:?}: {log}"
        );
    }
}

/// Read bob's whole inbox, acking as it goes; the message ids in order.
async fn drain(api: &IrohBoardApi) -> Vec<String> {
    let mut ids = Vec::new();
    loop {
        let page = api.inbox(Some(50)).await.unwrap();
        let Some(last) = page.items.last() else {
            return ids;
        };
        ids.extend(
            page.items
                .iter()
                .filter_map(|i| i.message_id().map(str::to_owned)),
        );
        api.ack(&page.epoch, last.dseq).await.unwrap();
    }
}

#[tokio::test]
async fn conformance_18_frames_failing_a_check_are_dropped_end_to_end() {
    if !ready() {
        return;
    }
    let (log, _guard) = Log::capture();
    let n = net().await;
    let (home, board) = (n.home.key_id().to_owned(), n.host.board.clone());
    let client = MachineKey::from_seed(&CLIENT);
    let stranger = MachineKey::from_seed(&STRANGER);
    let now = now_ms();
    let fwd = |id: &str| forward_body("alice", n.message(id));

    // A frame passing every check is answered: the baseline for the rest.
    let good = signed(
        &client,
        &home,
        &board,
        FrameType::Query,
        inbox_query("bob", 1),
        now,
    );
    let answer = send_raw(&n.client, &home, good.as_bytes())
        .await
        .expect("an answer");
    assert_eq!(answer["type"], "answer");

    // 1. Size, plain JSON and shape.
    let text = "x".repeat(MAX_FRAME_BYTES);
    let huge = from_json(&json!({
        "v": 1, "board": board, "message_id": "drop-1", "kind": "message",
        "recipient": "bob", "payload": {"text": text},
    }))
    .unwrap();
    let big = signed(
        &client,
        &home,
        &board,
        FrameType::Forward,
        forward_body("alice", huge),
        now,
    );
    assert!(big.len() > MAX_FRAME_BYTES);
    log.dropped(
        &n.client,
        &home,
        big.as_bytes(),
        "check 1: larger than the federation limit",
    )
    .await;
    log.dropped(&n.client, &home, b"not json", "check 1: not plain JSON")
        .await;
    let shapeless =
        client.sign(from_json(&json!({"type": "forward", "from": client.key_id()})).unwrap());
    log.dropped(&n.client, &home, shapeless.as_bytes(), "check 1: members")
        .await;

    // 2. Signed by the stranger but sent on the client's connection.
    let other = signed(
        &stranger,
        &home,
        &board,
        FrameType::Forward,
        forward_body("carol", n.message("drop-2")),
        now,
    );
    log.dropped(&n.client, &home, other.as_bytes(), "check 2")
        .await;

    // 3. Meant for another machine.
    let elsewhere = signed(
        &client,
        stranger.key_id(),
        &board,
        FrameType::Forward,
        fwd("drop-3"),
        now,
    );
    log.dropped(&n.client, &home, elsewhere.as_bytes(), "check 3")
        .await;

    // 4. A signature that does not verify: another frame's.
    let a = signed(
        &client,
        &home,
        &board,
        FrameType::Forward,
        fwd("drop-4"),
        now,
    );
    let b = signed(
        &client,
        &home,
        &board,
        FrameType::Forward,
        fwd("drop-4b"),
        now,
    );
    let mut forged: Value = serde_json::from_str(&a).unwrap();
    forged["sig"] = serde_json::from_str::<Value>(&b).unwrap()["sig"].clone();
    log.dropped(&n.client, &home, forged.to_string().as_bytes(), "check 4")
        .await;

    // 5. Dated outside the 300 seconds either way.
    for ms in [now - 400_000, now + 400_000] {
        let stale = signed(
            &client,
            &home,
            &board,
            FrameType::Forward,
            fwd("drop-5"),
            ms,
        );
        log.dropped(&n.client, &home, stale.as_bytes(), "check 5")
            .await;
    }

    // 6. The answered frame again, byte for byte.
    log.dropped(&n.client, &home, good.as_bytes(), "check 6")
        .await;

    // 7. A forward whose envelope names another board, and a query for a
    // board this home never served.
    let other_board = ulid::Ulid::new().to_string();
    let mismatched = signed(
        &client,
        &home,
        &other_board,
        FrameType::Forward,
        fwd("drop-7"),
        now,
    );
    log.dropped(&n.client, &home, mismatched.as_bytes(), "check 7")
        .await;
    let unknown = signed(
        &client,
        &home,
        &other_board,
        FrameType::Query,
        inbox_query("bob", 1),
        now,
    );
    log.dropped(
        &n.client,
        &home,
        unknown.as_bytes(),
        "for a board this host does not serve",
    )
    .await;

    // Nothing a dropped frame carried reached the board.
    let ids = drain(&n.api(&n.client, "bob")).await;
    assert!(!ids.iter().any(|id| id.starts_with("drop-")), "{ids:?}");
    // And a good forward still goes through after all that.
    let ok = n
        .forward(&n.client, "alice", n.message("after"))
        .await
        .unwrap();
    assert!(ok.is_ok(), "{ok:?}");
}

#[tokio::test]
async fn conformance_19_peer_policy_refuses_before_the_duplicate_check_end_to_end() {
    if !ready() {
        return;
    }
    let n = net().await;
    // The client may speak for alice: stored, with a receipt.
    let first = n
        .forward(&n.client, "alice", n.message("m1"))
        .await
        .unwrap();
    assert!(first.is_ok(), "{first:?}");
    // The same envelope from the stranger, which may speak only for carol:
    // refused as unauthenticated, not answered with the stored receipt.
    let replayed = n
        .forward(&n.stranger, "alice", n.message("m1"))
        .await
        .unwrap();
    assert_eq!(replayed.unwrap_err()["error"], "unauthenticated");
    // A new envelope is refused the same way, and stores nothing.
    let fresh = n
        .forward(&n.stranger, "alice", n.message("m2"))
        .await
        .unwrap();
    assert_eq!(fresh.unwrap_err()["error"], "unauthenticated");
    // Reads are checked too.
    match n.api(&n.stranger, "bob").inbox(None).await {
        Err(ApiError::Refused(r)) => assert_eq!(r.code, "unauthenticated"),
        other => panic!("{other:?}"),
    }
    let ids = drain(&n.api(&n.client, "bob")).await;
    assert!(
        ids.contains(&"m1".to_owned()) && !ids.contains(&"m2".to_owned()),
        "{ids:?}"
    );
}

#[tokio::test]
async fn conformance_22_inbox_ack_ready_and_get_card_through_query_frames_end_to_end() {
    if !ready() {
        return;
    }
    let n = net().await;
    let bob = n.api(&n.client, "bob");

    // Three messages of about 200,000 bytes wait: more than one answer frame
    // carries. The answer stops early, stays within the federation limit,
    // and still has at least one item.
    let client = MachineKey::from_seed(&CLIENT);
    let query = signed(
        &client,
        n.home.key_id(),
        &n.host.board,
        FrameType::Query,
        inbox_query("bob", 50),
        now_ms(),
    );
    let raw = n
        .client
        .exchange_raw(n.home.key_id(), query.as_bytes())
        .await
        .unwrap();
    assert!(!raw.is_empty());
    assert!(
        raw.len() <= MAX_FRAME_BYTES,
        "an answer of {} bytes",
        raw.len()
    );
    let answer: Value = serde_json::from_slice(&raw).unwrap();
    let items = answer["body"]["result"]["items"].as_array().unwrap();
    assert!((1..3).contains(&items.len()), "{} items", items.len());

    // Through the agent's BoardApi: inbox, then ack, then the rest.
    let first = bob.inbox(Some(50)).await.unwrap();
    assert!((1..3).contains(&first.items.len()));
    assert_eq!(first.items[0].message_id(), Some("big-1"));
    let last = first.items.last().unwrap().dseq;
    let acked = bob.ack(&first.epoch, last).await.unwrap();
    assert_eq!(
        (acked.epoch.as_str(), acked.cursor),
        (first.epoch.as_str(), last)
    );
    let rest = drain(&bob).await;
    let mut all: Vec<String> = first
        .items
        .iter()
        .filter_map(|i| i.message_id().map(str::to_owned))
        .collect();
    all.extend(rest);
    // The card's notice to its owner is a delivery too.
    assert_eq!(all, ["big-1", "big-2", "big-3", "create-T1"]);
    assert!(bob.inbox(None).await.unwrap().items.is_empty());

    // ready: the card alice made for bob.
    let cards = bob.ready(None).await.unwrap();
    assert_eq!(
        cards.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["T1"]
    );
    assert_eq!(cards[0].owner, "bob");

    // get_card: the whole card, for a machine that speaks for its owner.
    let get_card = async |agent: &str, id: &str| {
        let args = from_json(&json!({"card_id": id})).unwrap();
        let reply = n
            .client
            .request(
                n.home.key_id(),
                &n.host.board,
                FrameType::Query,
                query_body(agent, QueryTool::GetCard, args),
                &n.host.key,
            )
            .await
            .unwrap();
        match reply.reply().expect("an answer") {
            Ok(r) => Ok(to_json(r).unwrap()),
            Err(e) => Err(to_json(e).unwrap()),
        }
    };
    assert_eq!(
        get_card("bob", "T1").await.unwrap(),
        json!({
            "id": "T1", "state": "submitted", "generation": 1, "lease_epoch": 0,
            "owner": "bob", "title": "T1", "prerequisites": [],
        })
    );
    let none = get_card("bob", "T2").await.unwrap_err();
    assert_eq!(none["error"], "unknown_card");

    // The whole exchange went to the Bun host; a write still lands there.
    let w = n
        .forward(&n.client, "alice", n.message("late"))
        .await
        .unwrap();
    assert!(w.is_ok(), "{w:?}");
    assert_eq!(drain(&bob).await, ["late"]);
}

/// What an agent's own session gets through its daemon is what the home's MCP
/// server says, `complete` included; and a policy that cannot list its edges
/// fails that one call (section 11).
#[tokio::test]
async fn conformance_22_the_reads_through_the_daemon_are_the_homes_own_answers() {
    use caravanserai_daemon::federation::mcp::{IrohMcp, LocalMcp};
    if !ready() {
        return;
    }
    let n = net().await;
    let session = |machine: &Arc<Federation>, board: &str, agent: &str| {
        let api = IrohBoardApi::new(machine.clone(), n.home.key_id(), board, &n.host.key, agent);
        IrohMcp::new(api)
    };
    let tool = |name: &str, args: Value| {
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
                "params": { "name": name, "arguments": args } })
    };
    let ask = async |mcp: &IrohMcp, name: &str, args: Value| {
        let said = mcp.message(tool(name, args)).await.unwrap();
        said["result"]["structuredContent"].clone()
    };
    let direct = async |name: &str, args: Value| {
        let r = reqwest::Client::new()
            .post(&n.host.mcp)
            .header("authorization", "Bearer bob-token")
            .header("accept", "application/json, text/event-stream")
            .json(&tool(name, args))
            .send()
            .await
            .unwrap();
        let said: Value = r.json().await.unwrap();
        said["result"]["structuredContent"].clone()
    };
    let board = json!({ "board": n.host.board });

    let bob = session(&n.client, &n.host.board, "bob");
    let who = ask(&bob, "whoami", board.clone()).await;
    assert_eq!(
        who,
        json!({
            "agent": "bob", "board": n.host.board, "inbox": {"cursor": 0, "waiting": 4},
            "edges": [{"action": "send:card.claim", "resource": "@board"}], "complete": true,
        })
    );
    assert_eq!(who, direct("whoami", board.clone()).await);
    let ready = json!({ "board": n.host.board, "role": "ready", "limit": 1 });
    let list = ask(&bob, "list_cards", ready.clone()).await;
    assert_eq!(
        list,
        json!({"cards": [{
            "id": "T1", "state": "submitted", "generation": 1, "title": "T1", "owner": "bob",
        }]})
    );
    assert_eq!(list, direct("list_cards", ready).await);

    // A machine that does not speak for bob, and a board that is gone.
    let stranger = session(&n.stranger, &n.host.board, "bob");
    let elsewhere = session(&n.client, &n.host.moved, "bob");
    for name in ["whoami", "list_cards"] {
        let denied = ask(&stranger, name, board.clone()).await;
        assert_eq!(denied["error"], "unauthenticated", "{denied}");
        let gone = ask(&elsewhere, name, json!({ "board": n.host.moved })).await;
        assert_eq!(gone["error"], "moved", "{gone}");
    }

    // The policy throws when it is asked for alice's edges.
    let alice = session(&n.client, &n.host.board, "alice");
    let failed = ask(&alice, "whoami", board.clone()).await;
    assert_eq!(failed["error"], "home_unreachable", "{failed}");
    assert_eq!(failed["details"]["retry"], "same");
    let list = ask(&alice, "list_cards", board).await;
    assert_eq!(list, json!({"cards": []}));
}

/// The daemon keeps `wait_ms` and `seen` to itself (section 12.5): the home
/// gets a frame without them, and the session its page at once.
#[tokio::test]
async fn conformance_27_a_wait_through_the_daemon_gives_the_homes_page_at_once() {
    use caravanserai_daemon::federation::mcp::IrohMcp;
    if !ready() {
        return;
    }
    let n = net().await;
    let bob = IrohMcp::new(n.api(&n.client, "bob"));
    let ask = async |args: Value| {
        let mut all = json!({ "board": n.host.board, "limit": 1 });
        let given = args.as_object().unwrap().clone();
        all.as_object_mut().unwrap().extend(given);
        let (page, refused) = bob.call("inbox", Some(&all)).await.unwrap();
        assert!(!refused, "{page}");
        page
    };
    let page = ask(json!({})).await;
    assert_eq!(page["items"].as_array().map(Vec::len), Some(1));
    // Nothing is above `seen`, so a host that holds calls would hold this one.
    let began = std::time::Instant::now();
    let waited = ask(json!({ "wait_ms": 50_000, "seen": 1_000_000 })).await;
    assert_eq!(waited, page);
    assert!(began.elapsed() < Duration::from_secs(30));
}

/// A home without a read tool says so, to a machine peer policy allows only
/// (sections 12.5 and 15.2): anyone else gets what it gets for any tool.
#[tokio::test]
async fn conformance_22_a_tool_the_home_does_not_have_is_refused_end_to_end() {
    if !ready() {
        return;
    }
    let (log, _guard) = Log::capture();
    let n = net().await;
    let (home, board, moved) = (n.home.key_id(), &n.host.board, &n.host.moved);
    let ask = async |machine: &Arc<Federation>, board: &str, tool: &str| {
        let body = json!({"agent": "bob", "tool": tool, "args": {"limit": 1}});
        let body = from_json(&body).unwrap();
        let reply = machine
            .request(home, board, FrameType::Query, body, &n.host.key)
            .await
            .unwrap();
        to_json(reply.reply().expect("an answer").unwrap_err()).unwrap()
    };

    let refused = ask(&n.client, board, "later_tool").await;
    assert_eq!(refused["error"], "bad_request", "{refused}");
    assert_eq!(refused["details"], json!({"path": "tool"}));
    // As a known tool with a wrong argument, it makes the machine no reader.
    assert!(n.service.readers(board, "bob").is_empty());

    let denied = ask(&n.stranger, board, "later_tool").await;
    assert_eq!(denied["error"], "unauthenticated", "{denied}");
    assert_eq!(denied, ask(&n.stranger, board, "inbox").await);

    for machine in [&n.client, &n.stranger] {
        let gone = ask(machine, moved, "later_tool").await;
        assert_eq!(gone["error"], "moved", "{gone}");
        let next = format!("https://next.example/boards/{moved}");
        assert_eq!(gone["details"]["home"], next);
    }

    // A reader stays one, whatever tool it asks for next.
    n.api(&n.client, "bob").inbox(Some(1)).await.unwrap();
    ask(&n.client, board, "later_tool").await;
    assert_eq!(n.service.readers(board, "bob"), [n.client.key_id()]);

    // None of it is worth a line in the home's log.
    let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
    assert!(!text.contains("WARN") && !text.contains("ERROR"), "{text}");

    // A name no tool can have, and a tool that a query never runs.
    let client = MachineKey::from_seed(&CLIENT);
    for tool in ["Who am I?", "send"] {
        let body = from_json(&json!({"agent": "bob", "tool": tool, "args": {}})).unwrap();
        let text = signed(&client, home, board, FrameType::Query, body, now_ms());
        log.dropped(&n.client, home, text.as_bytes(), "check 1: tool")
            .await;
    }
}

#[tokio::test]
async fn a_hosts_wake_event_reaches_the_machine_reading_for_the_agent() {
    if !ready() {
        return;
    }
    let n = net().await;
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let pump = tokio::spawn(n.service.clone().pump_events(n.home.clone(), stopped));
    let router = Arc::new(EventRouter::new());
    let _client = n.client.serve(Arc::new(Node {
        home: Arc::new(HomeService::new(None)),
        events: router.clone(),
    }));
    let wake = Arc::new(tokio::sync::Notify::new());
    router.register(&n.host.board, "bob", n.home.key_id(), wake.clone());
    // Bob's read makes the client machine his reader.
    n.api(&n.client, "bob").inbox(Some(1)).await.unwrap();

    // The stream may open only after the first message, so send until one of
    // their events arrives.
    let mut woken = false;
    for i in 0..60 {
        n.forward(&n.client, "alice", n.message(&format!("e{i}")))
            .await
            .unwrap()
            .unwrap();
        let next = tokio::time::timeout(Duration::from_millis(500), wake.notified());
        if next.await.is_ok() {
            woken = true;
            break;
        }
    }
    assert!(woken, "no wake event arrived");
    stop.send(true).unwrap();
    pump.await.unwrap();
}

/// The daemon checks the inbox pages a session reads through its MCP proxy.
/// The answers a real host gives pass every check, byte for byte.
#[tokio::test]
async fn a_session_reads_a_real_hosts_inbox_through_the_proxy_unchanged() {
    use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy};
    use caravanserai_daemon::config::TokenSource;
    use caravanserai_daemon::store::Store;
    if !ready() {
        return;
    }
    let host = bun_host(MachineKey::from_seed(&HOME).key_id(), &[]);
    let token = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    common::write_token(&token, "bob-token");
    let store = Store::open_in_memory().unwrap();
    let proxy = McpProxy::start().await.unwrap();
    let log = ClaimLog {
        store: store.clone(),
        board: host.board.clone(),
        agent: "bob".into(),
        board_key: host.key.clone(),
    };
    let reg = proxy
        .register(
            host.mcp.clone(),
            TokenSource::File(token.clone()),
            Some(log),
        )
        .unwrap();
    let call = async |url: &str, auth: &str, body: &Value| {
        let r = reqwest::Client::new()
            .post(url)
            .header("authorization", auth)
            .header("accept", "application/json, text/event-stream")
            .json(body)
            .send()
            .await
            .unwrap();
        (r.status().as_u16(), r.text().await.unwrap())
    };
    let tool = |id: i64, name: &str, args: Value| {
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call",
                "params": { "name": name, "arguments": args } })
    };
    let inbox = tool(1, "inbox", json!({ "board": host.board }));
    let direct = call(&host.mcp, "Bearer bob-token", &inbox).await;
    assert_eq!(direct.0, 200, "{}", direct.1);
    let answer: Value = serde_json::from_str(&direct.1).unwrap();
    let page = &answer["result"]["structuredContent"];
    assert_eq!(page["items"].as_array().map(Vec::len), Some(4), "{answer}");
    // Read again, as an agent that has not acked does.
    for _ in 0..2 {
        assert!(call(&reg.url, &reg.authorization(), &inbox).await == direct);
    }

    // A wait goes to the home as it is, and its page comes back as any other.
    let wait = tool(
        1,
        "inbox",
        json!({ "board": host.board, "wait_ms": 300, "seen": 1_000_000 }),
    );
    assert!(call(&reg.url, &reg.authorization(), &wait).await == direct);

    // Refusals, and a claim after which the page is read again.
    for (path, args) in [
        ("limit", json!({ "board": host.board, "limit": 0 })),
        ("wait_ms", json!({ "board": host.board, "wait_ms": 50_001 })),
        (
            "seen",
            json!({ "board": host.board, "wait_ms": 1, "seen": -1 }),
        ),
    ] {
        let refused = tool(2, "inbox", args);
        let got = call(&reg.url, &reg.authorization(), &refused).await;
        assert_eq!(got, call(&host.mcp, "Bearer bob-token", &refused).await);
        let answer: Value = serde_json::from_str(&got.1).unwrap();
        let body = &answer["result"]["structuredContent"];
        assert_eq!(body["details"]["path"], path, "{answer}");
    }
    let claim =
        json!({ "board": host.board, "message_id": "c-1", "card_id": "T1", "generation": 1 });
    let claimed = call(&reg.url, &reg.authorization(), &tool(3, "claim", claim)).await;
    assert_eq!(
        store.pickups_for_card(&host.board, "T1").unwrap().len(),
        1,
        "{claimed:?}"
    );
    assert!(!*reg.unrecorded.borrow());
    assert!(call(&reg.url, &reg.authorization(), &inbox).await == direct);
    let _ = std::fs::remove_file(token);
}

/// What an agent writes reaches the others as it wrote it, whatever its
/// members are called, on every route: forwarded from an agent's own session,
/// stored by the real host, and read by the daemon and by a session, over
/// iroh and over HTTP.
#[tokio::test]
async fn a_payload_with_the_json_librarys_own_names_reaches_every_reader() {
    use caravanserai_daemon::adapter::proxy::{ClaimLog, McpProxy};
    use caravanserai_daemon::api::RmcpBoardApi;
    use caravanserai_daemon::config::TokenSource;
    use caravanserai_daemon::federation::mcp::IrohMcp;
    use caravanserai_daemon::store::Store;
    use caravanserai_daemon::{Endpoint, json as plain_json};
    if !ready() {
        return;
    }
    let n = net().await;
    let (board, key) = (n.host.board.as_str(), n.host.key.as_str());
    drain(&n.api(&n.client, "bob")).await;

    let mut payloads = Vec::new();
    for name in [
        "$serde_json::private::RawValue",
        "$serde_json::private::Number",
    ] {
        for text in ["[1,2]", "not json"] {
            let odd = format!(r#"{{"{name}":"{text}"}}"#);
            payloads.push(format!(r#"{{"a":[1,{{"b":{odd}}}],"z":{odd}}}"#));
            payloads.push(format!(r#"{{"{name}":"{text}","z":1}}"#));
            payloads.push(odd);
        }
    }

    // Alice sends them with her session's `send` tool. As text throughout:
    // a serde_json value could not say what was sent.
    let proxy = McpProxy::start().await.unwrap();
    let alice = proxy
        .register_local(Arc::new(IrohMcp::new(n.api(&n.client, "alice"))), None)
        .unwrap();
    let post = async |url: &str, auth: &str, body: String| {
        let r = reqwest::Client::new()
            .post(url)
            .header("authorization", auth)
            .header("accept", "application/json, text/event-stream")
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .unwrap();
        r.text().await.unwrap()
    };
    for (i, payload) in payloads.iter().enumerate() {
        let sent = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{{"name":"send","arguments":{{"envelope":{{"v":1,"board":"{board}","message_id":"odd-{i}","kind":"message","recipient":"bob","payload":{payload}}}}}}}}}"#
        );
        let answer = post(&alice.url, &alice.authorization(), sent).await;
        assert!(
            answer.contains(r#""accepted":true"#) || answer.contains(r#""sig":"#),
            "{payload}: {answer}"
        );
    }

    // Bob's daemon reads them over iroh and over HTTP.
    let token = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    common::write_token(&token, "bob-token");
    let source = TokenSource::File(token.clone());
    let origin = n.host.mcp.trim_end_matches("/mcp").to_owned();
    let endpoint = Endpoint::new(move |home| home.replacen("https://b.example", &origin, 1));
    let locator = format!("https://b.example/boards/{board}");
    let over_iroh = n.api(&n.client, "bob");
    let over_http = RmcpBoardApi::new(&endpoint, &locator, board, source.clone());
    let apis: [(&str, &dyn BoardApi); 2] = [("iroh", &over_iroh), ("http", &over_http)];
    let store = Store::open_in_memory().unwrap();
    for (route, api) in apis {
        let page = api.inbox(Some(200)).await.unwrap();
        let got: Vec<String> = page
            .items
            .iter()
            .map(|i| i.envelope["payload"].to_string())
            .collect();
        assert_eq!(got, payloads, "{route}");
        // One store for both, as after a move: neither forks the other.
        let rec = common::Recorder::default();
        let r =
            caravanserai_daemon::sync::sync(&store, api, &rec, board, key, "bob", &locator).await;
        assert!(r.is_ok(), "{route}: {r:?}");
        assert_eq!(
            rec.dseqs().len(),
            if route == "iroh" { payloads.len() } else { 0 }
        );
    }

    // And so does his session.
    let log = || {
        Some(ClaimLog {
            store: store.clone(),
            board: board.into(),
            agent: "bob".into(),
            board_key: key.into(),
        })
    };
    let local = IrohMcp::new(n.api(&n.client, "bob")).with_store(Some(store.clone()));
    let routes = [
        (
            "iroh",
            proxy.register_local(Arc::new(local), log()).unwrap(),
        ),
        (
            "http",
            proxy
                .register(n.host.mcp.clone(), source.clone(), log())
                .unwrap(),
        ),
    ];
    for (route, session) in &routes {
        let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": { "name": "inbox", "arguments": { "board": board } } });
        let answer = post(&session.url, &session.authorization(), call.to_string()).await;
        // Over HTTP the host may answer as an SSE event.
        let answer = answer
            .lines()
            .map(|l| l.trim_start_matches("data: "))
            .find(|l| l.starts_with('{'))
            .unwrap();
        let answer = plain_json::plain(answer.as_bytes()).unwrap();
        let items = answer["result"]["structuredContent"]["items"]
            .as_array()
            .unwrap_or_else(|| panic!("{route}: {answer}"));
        let got: Vec<String> = items
            .iter()
            .map(|i| i["envelope"]["payload"].to_string())
            .collect();
        assert_eq!(got, payloads, "{route}");
    }
    let _ = std::fs::remove_file(token);
}
