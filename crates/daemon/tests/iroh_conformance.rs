//! Conformance cases 18, 19 and 22 (spec/v1.md section 16) end to end over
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

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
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
    secret: PathBuf,
    board: String,
    key: String,
    dir: PathBuf,
}

impl Drop for BunHost {
    fn drop(&mut self) {
        // Closing stdin ends it cleanly; kill in case it does not.
        drop(self.child.stdin.take());
        for _ in 0..50 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn bun_host(home: &str, peers: &[(&str, &str)]) -> BunHost {
    let dir = std::env::temp_dir().join(format!("cv-iroh-e2e-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let args = json!({
        "dir": dir,
        "wasm": wasm(),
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
        secret: PathBuf::from(s("secret")),
        board: s("board"),
        key: s("key"),
        child,
        dir,
    }
}

/// Three machines and a Bun host behind the home's daemon.
struct Net {
    home: Arc<Federation>,
    client: Arc<Federation>,
    stranger: Arc<Federation>,
    host: BunHost,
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
        home: service,
        events: Arc::new(EventRouter::new()),
    }));
    let t = Duration::from_secs(10);
    Net {
        home: home.with_timeout(t),
        client: client.with_timeout(t),
        stranger: stranger.with_timeout(t),
        host,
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

/// What the receiver sent back: `None` when it dropped the frame (no bytes,
/// or the stream refused).
async fn send_raw(from: &Federation, to: &str, text: &[u8]) -> Option<Value> {
    match from.exchange_raw(to, text).await {
        Ok(bytes) if bytes.is_empty() => None,
        Ok(bytes) => Some(serde_json::from_slice(&bytes).expect("a JSON reply")),
        Err(_) => None,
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
    let huge = query_body(
        "bob",
        QueryTool::Inbox,
        from_json(&json!({"limit": 1, "pad": "x".repeat(MAX_FRAME_BYTES)})).unwrap(),
    );
    let big = signed(&client, &home, &board, FrameType::Query, huge, now);
    assert!(big.len() > MAX_FRAME_BYTES);
    assert_eq!(
        send_raw(&n.client, &home, big.as_bytes()).await,
        None,
        "check 1: size"
    );
    assert_eq!(
        send_raw(&n.client, &home, b"not json").await,
        None,
        "check 1: JSON"
    );
    let shapeless =
        client.sign(from_json(&json!({"type": "forward", "from": client.key_id()})).unwrap());
    assert_eq!(
        send_raw(&n.client, &home, shapeless.as_bytes()).await,
        None,
        "check 1: shape"
    );

    // 2. Signed by the stranger but sent on the client's connection.
    let other = signed(
        &stranger,
        &home,
        &board,
        FrameType::Forward,
        forward_body("carol", n.message("drop-2")),
        now,
    );
    assert_eq!(
        send_raw(&n.client, &home, other.as_bytes()).await,
        None,
        "check 2: from"
    );

    // 3. Meant for another machine.
    let elsewhere = signed(
        &client,
        stranger.key_id(),
        &board,
        FrameType::Forward,
        fwd("drop-3"),
        now,
    );
    assert_eq!(
        send_raw(&n.client, &home, elsewhere.as_bytes()).await,
        None,
        "check 3: to"
    );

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
    assert_eq!(
        send_raw(&n.client, &home, forged.to_string().as_bytes()).await,
        None,
        "check 4: sig"
    );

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
        assert_eq!(
            send_raw(&n.client, &home, stale.as_bytes()).await,
            None,
            "check 5: clock"
        );
    }

    // 6. The answered frame again, byte for byte.
    assert_eq!(
        send_raw(&n.client, &home, good.as_bytes()).await,
        None,
        "check 6: replay"
    );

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
    assert_eq!(
        send_raw(&n.client, &home, mismatched.as_bytes()).await,
        None,
        "check 7: board"
    );
    let unknown = signed(
        &client,
        &home,
        &other_board,
        FrameType::Query,
        inbox_query("bob", 1),
        now,
    );
    assert_eq!(
        send_raw(&n.client, &home, unknown.as_bytes()).await,
        None,
        "check 7: home"
    );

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
async fn conformance_22_inbox_ack_and_ready_through_query_frames_end_to_end() {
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

    // The whole exchange went to the Bun host; a write still lands there.
    let w = n
        .forward(&n.client, "alice", n.message("late"))
        .await
        .unwrap();
    assert!(w.is_ok(), "{w:?}");
    assert_eq!(drain(&bob).await, ["late"]);
}
