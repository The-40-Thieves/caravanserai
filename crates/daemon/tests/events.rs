//! The event log (THE-2031): what the daemon writes for agent-graph when it
//! hands on deliveries, claims a card and releases a lost pickup.

mod common;

use std::path::{Path, PathBuf};

use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::events::{EventLog, EventLogConfig};
use caravanserai_daemon::pickup::{Claim, claim, message_id};
use caravanserai_daemon::store::{Pickup, Store};
use caravanserai_daemon::sync::sync;
use common::{
    B, EPOCH, FakeBoard, Recorder, board_key, item, other_prev, receipt_body, sign_receipt,
    temp_dir, test_key,
};
use serde_json::{Value, json};

const AGENT: &str = "codex@cave";
const HOME: &str = "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

/// A store writing events to a fresh file, and that file.
fn logged(name: &str) -> (Store, PathBuf) {
    let path = temp_dir(name).join("events.jsonl");
    let log = EventLog::open(EventLogConfig {
        path: path.clone(),
        max_bytes: 1 << 20,
        keep: 1,
    });
    (Store::open_in_memory().unwrap().with_events(log), path)
}

fn lines(p: &Path) -> Vec<Value> {
    std::fs::read_to_string(p)
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

#[tokio::test]
async fn handed_on_deliveries_are_logged_once_each() {
    let (store, path) = logged("delivered");
    let board = FakeBoard::with_page(
        EPOCH,
        vec![item(1, "assign", Some("THE-1")), item(2, "message", None)],
    );
    let rec = Recorder::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    // The same page again: nothing new, nothing logged.
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    let got = lines(&path);
    assert_eq!(got.len(), 2, "{got:?}");
    let first = &got[0];
    assert_eq!(first["event"], "delivered");
    assert_eq!(
        (first["board"].as_str(), first["agent"].as_str()),
        (Some(B), Some(AGENT))
    );
    assert_eq!(
        (first["kind"].as_str(), first["card"].as_str()),
        (Some("assign"), Some("THE-1"))
    );
    assert_eq!(
        (first["dseq"].as_i64(), first["seq"].as_i64()),
        (Some(1), Some(102))
    );
    assert_eq!(first["epoch"], EPOCH);
    assert_eq!(first["message_id"], "m-1");
    assert_eq!(first["sender"], "lead@cave");
    assert!(first.get("payload").is_none());
    assert_eq!(got[1]["dseq"], 2);
    assert!(got[1].get("card").is_none());
}

#[tokio::test]
async fn a_failed_dispatch_logs_nothing() {
    let (store, path) = logged("failed");
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", None)]);
    let rec = Recorder::default();
    *rec.fail.lock().unwrap() = true;
    assert!(
        sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
            .await
            .is_err()
    );
    assert!(lines(&path).is_empty());
}

#[tokio::test]
async fn an_off_log_leaves_no_file() {
    // A real store, so the default log path (beside `state`) is a place
    // the log could write to.
    let dir = temp_dir("off");
    let store = Store::open(&dir.join("daemon.sqlite")).unwrap();
    assert!(!store.events().is_on());
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", None)]);
    sync(
        &store,
        board.as_ref(),
        &Recorder::default(),
        B,
        &test_key(),
        AGENT,
        HOME,
    )
    .await
    .unwrap();
    let names: Vec<String> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        names.iter().all(|n| n.starts_with("daemon.sqlite")),
        "{names:?}"
    );
}

#[tokio::test]
async fn clones_made_before_the_log_is_set_write_to_it() {
    let path = temp_dir("clones").join("events.jsonl");
    let store = Store::open_in_memory().unwrap();
    let early = store.clone();
    let _store = store.with_events(EventLog::open(EventLogConfig {
        path: path.clone(),
        max_bytes: 1 << 20,
        keep: 1,
    }));
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", None)]);
    sync(
        &early,
        board.as_ref(),
        &Recorder::default(),
        B,
        &test_key(),
        AGENT,
        HOME,
    )
    .await
    .unwrap();
    assert_eq!(lines(&path).len(), 1);
}

#[tokio::test]
async fn a_claim_is_logged_as_sent_with_its_session() {
    let (store, path) = logged("claim");
    let board = FakeBoard::default();
    board.commit_claims(AGENT);
    let c = Claim {
        board: B.into(),
        agent: AGENT.into(),
        card: "THE-1".into(),
        generation: 3,
        session: "sess-1".into(),
        lease_ms: None,
        message_id: message_id(),
    };
    let (receipt, _) = claim(&store, &board, &c, &test_key()).await.unwrap();
    let sent: Value = serde_json::from_str(&receipt.text).unwrap();
    let got = lines(&path);
    assert_eq!(got.len(), 1, "{got:?}");
    let e = &got[0];
    assert_eq!(
        (e["event"].as_str(), e["kind"].as_str()),
        (Some("sent"), Some("card.claim"))
    );
    assert_eq!(
        (e["card"].as_str(), e["lease_epoch"].as_i64()),
        (Some("THE-1"), Some(2))
    );
    assert_eq!(
        (e["seq"].as_i64(), e["committed_at"].as_i64()),
        (Some(42), Some(1234))
    );
    assert_eq!(
        (e["message_id"].as_str(), e["session"].as_str()),
        (sent["message_id"].as_str(), Some("sess-1"))
    );
    assert_eq!(e["sender"], AGENT);
    assert_eq!(e["recipient"], "@board");
}

/// A delivered expiry of THE-1's lease at epoch 3, committed at seq 210.
fn expiry() -> InboxItem {
    let envelope = json!({
        "v": 1, "board": B, "message_id": "m-x", "sender": "@board",
        "recipient": "@board", "kind": "card.expire", "card": { "id": "THE-1" },
        "payload": { "lease_epoch": 3 }
    });
    let mut body = receipt_body(210, &envelope, &other_prev());
    body["card"] = json!({ "id": "THE-1", "generation": 9, "lease_epoch": 3 });
    InboxItem {
        dseq: 1,
        receipt: sign_receipt(&board_key(7).0, &body),
        envelope,
    }
}

#[tokio::test]
async fn a_lost_pickup_is_logged_as_released_before_the_delivery() {
    let (store, path) = logged("released");
    // The second claim, made after the agent gave the card up itself, is the
    // one that expired.
    for (lease_epoch, seq, claimed_at) in [(2, 180, 500), (3, 200, 1_000)] {
        store
            .record_pickup(&Pickup {
                board: B.into(),
                card: "THE-1".into(),
                agent: AGENT.into(),
                session: "sess-a".into(),
                lease_epoch,
                seq,
                claimed_at,
                released_at: None,
            })
            .unwrap();
    }
    let board = FakeBoard::with_page(EPOCH, vec![expiry()]);
    sync(
        &store,
        board.as_ref(),
        &Recorder::default(),
        B,
        &test_key(),
        AGENT,
        HOME,
    )
    .await
    .unwrap();
    let got = lines(&path);
    let events: Vec<&str> = got.iter().map(|e| e["event"].as_str().unwrap()).collect();
    assert_eq!(events, ["released", "released", "delivered"], "{got:?}");
    let old = &got[0];
    assert_eq!(
        (old["lease_epoch"].as_i64(), old["committed_at"].as_i64()),
        (Some(2), Some(1_000))
    );
    assert!(old["reason"].as_str().unwrap().contains("again"), "{old}");
    let r = &got[1];
    assert_eq!(
        (r["card"].as_str(), r["lease_epoch"].as_i64()),
        (Some("THE-1"), Some(3))
    );
    assert_eq!(r["session"], "sess-a");
    assert_eq!(r["committed_at"], 1_797_035_468_174_i64);
    assert!(r["reason"].as_str().unwrap().contains("expired"), "{r}");
    assert_eq!(got[2]["kind"], "card.expire");
}
