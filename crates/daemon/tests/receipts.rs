//! The receipt checks (threat model F-10): a sync refuses a page whose
//! receipts were forged, replayed, broken off the chain or forked, and
//! dispatches nothing from it.

mod common;

use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::receipts::Check;
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{SyncError, sync};
use common::{
    B, EPOCH, FakeBoard, Recorder, board_key, envelope, h, other_prev, receipt, receipt_body,
    sign_receipt, test_key,
};
use serde_json::Value;

const AGENT: &str = "codex@cave";
const OTHER: &str = "claude@cave";
const HOME: &str = "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

fn zero() -> String {
    format!("sha256:{}", "0".repeat(64))
}

/// A delivery at `dseq` of a message committed at `seq`, after `prev`.
fn at(dseq: i64, seq: i64, prev: &str) -> InboxItem {
    let envelope = envelope("message", None, &format!("s-{seq}"));
    let receipt = receipt(seq, &envelope, prev);
    InboxItem {
        dseq,
        envelope,
        receipt,
    }
}

/// The receipt hash of an item: H of its receipt without `sig`.
fn hash_of(item: &InboxItem) -> String {
    let mut body = item.receipt.clone();
    body.as_object_mut().unwrap().remove("sig");
    h(&body)
}

/// Sync `agent` on a board that serves `items`.
async fn read(
    store: &Store,
    rec: &Recorder,
    agent: &str,
    items: Vec<InboxItem>,
) -> Result<(), SyncError> {
    let board = FakeBoard::with_page(EPOCH, items);
    sync(store, board.as_ref(), rec, B, &test_key(), agent, HOME)
        .await
        .map(|_| ())
}

fn failed(r: Result<(), SyncError>) -> Check {
    match r {
        Err(SyncError::Receipt(bad)) => bad.check,
        other => panic!("expected a failed receipt check, got {other:?}"),
    }
}

#[tokio::test]
async fn a_chain_that_holds_is_dispatched() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    let one = at(1, 1, &zero());
    let two = at(2, 2, &hash_of(&one));
    let four = at(3, 4, &other_prev()); // across a gap prev is not checked
    read(&store, &rec, AGENT, vec![one.clone(), two.clone(), four])
        .await
        .unwrap();
    assert_eq!(rec.dseqs(), [1, 2, 3]);
    // Read again (nothing acked): the same receipts pass again.
    read(&store, &rec, AGENT, vec![one, two]).await.unwrap();
}

#[tokio::test]
async fn a_forged_receipt_stops_the_page() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    // Signed with another key, naming the board key.
    let mut forged = at(1, 10, &other_prev());
    forged.receipt = sign_receipt(
        &board_key(8).0,
        &receipt_body(10, &forged.envelope, &other_prev()),
    );
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![forged]).await),
        Check::Signature
    );
    // A body changed after signing.
    let mut changed = at(1, 10, &other_prev());
    changed.receipt["committed_at"] = Value::from(1);
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![changed]).await),
        Check::Signature
    );
    // Another board's receipt.
    let mut elsewhere = at(1, 10, &other_prev());
    let mut body = receipt_body(10, &elsewhere.envelope, &other_prev());
    body["board"] = Value::from("01JF3Q2Z8X5V7W9Y0A1B2C3D4F");
    elsewhere.receipt = sign_receipt(&board_key(7).0, &body);
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![elsewhere]).await),
        Check::Signature
    );
    // A delivered envelope that is not the one signed for.
    let mut swapped = at(1, 10, &other_prev());
    swapped.envelope["payload"] = serde_json::json!({"text": "not what was committed"});
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![swapped]).await),
        Check::Envelope
    );
    // seq 1 must open the chain.
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![at(1, 1, &other_prev())]).await),
        Check::First
    );
    assert!(
        rec.dseqs().is_empty(),
        "nothing from a refused page is dispatched"
    );
}

#[tokio::test]
async fn a_reused_seq_is_refused() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    let first = at(1, 20, &other_prev());
    read(&store, &rec, AGENT, vec![first.clone()])
        .await
        .unwrap();
    // The same receipt delivered again as a new delivery.
    let mut replayed = first.clone();
    replayed.dseq = 2;
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![replayed]).await),
        Check::Seq
    );
    // A later delivery with an earlier seq.
    assert_eq!(
        failed(read(&store, &rec, AGENT, vec![at(2, 15, &other_prev())]).await),
        Check::Seq
    );
    // Within one page too.
    let store = Store::open_in_memory().unwrap();
    let page = vec![at(1, 30, &other_prev()), at(2, 25, &other_prev())];
    assert_eq!(failed(read(&store, &rec, AGENT, page).await), Check::Seq);
    assert_eq!(rec.dseqs(), [1]);
}

#[tokio::test]
async fn a_broken_prev_is_refused_when_the_receipt_before_is_known() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    let five = at(1, 5, &other_prev());
    read(&store, &rec, AGENT, vec![five.clone()]).await.unwrap();
    // Another agent of this daemon gets seq 6: its prev must be seq 5's hash.
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![at(1, 6, &other_prev())]).await),
        Check::Prev
    );
    read(&store, &rec, OTHER, vec![at(1, 6, &hash_of(&five))])
        .await
        .unwrap();
}

#[tokio::test]
async fn a_broken_prev_is_refused_when_the_receipt_before_arrives_later() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    // seq 6 comes first, through one agent, with a prev nobody can check yet.
    read(&store, &rec, AGENT, vec![at(1, 6, &other_prev())])
        .await
        .unwrap();
    // Then another agent brings seq 5: seq 6 does not follow it.
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![at(1, 5, &other_prev())]).await),
        Check::Prev
    );
}

#[tokio::test]
async fn a_fork_is_refused() {
    let store = Store::open_in_memory().unwrap();
    let rec = Recorder::default();
    read(&store, &rec, AGENT, vec![at(1, 40, &other_prev())])
        .await
        .unwrap();
    // Another agent gets a different receipt at the same seq: the board key
    // signed two histories.
    let mut other = at(1, 40, &other_prev());
    other.envelope = envelope("message", None, "another");
    other.receipt = receipt(40, &other.envelope, &other_prev());
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![other.clone()]).await),
        Check::Fork
    );
    // And within one page.
    let store = Store::open_in_memory().unwrap();
    let mut twin = other.clone();
    twin.dseq = 2;
    twin.envelope = envelope("message", None, "s-40");
    twin.receipt = receipt(40, &twin.envelope, &other_prev());
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![other, twin]).await),
        Check::Fork
    );
}

#[tokio::test]
async fn the_seen_receipts_survive_a_restart() {
    let dir = common::temp_dir("receipts");
    let path = dir.join("daemon.sqlite");
    let rec = Recorder::default();
    {
        let store = Store::open(&path).unwrap();
        read(&store, &rec, AGENT, vec![at(1, 7, &other_prev())])
            .await
            .unwrap();
    }
    let store = Store::open(&path).unwrap();
    let mut other = at(1, 7, &other_prev());
    other.envelope = envelope("message", None, "rewritten");
    other.receipt = receipt(7, &other.envelope, &other_prev());
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![other]).await),
        Check::Fork
    );
}
