//! The receipt checks (threat model F-10): a sync refuses a page whose
//! receipts were forged, replayed, broken off the chain or forked, and
//! dispatches nothing from it.

mod common;

use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::receipts::Check;
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{SyncError, sync};
use common::{
    B, EPOCH, FakeBoard, Recorder, board_key, envelope, envelope_to, h, other_prev, receipt,
    receipt_body, sign_receipt, test_key,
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
    to(AGENT, dseq, seq, prev)
}

/// The same, for a message sent to `agent`.
fn to(agent: &str, dseq: i64, seq: i64, prev: &str) -> InboxItem {
    let envelope = envelope_to(agent, "message", None, &format!("s-{seq}"));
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
        failed(read(&store, &rec, OTHER, vec![to(OTHER, 1, 6, &other_prev())]).await),
        Check::Prev
    );
    read(&store, &rec, OTHER, vec![to(OTHER, 1, 6, &hash_of(&five))])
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
        failed(read(&store, &rec, OTHER, vec![to(OTHER, 1, 5, &other_prev())]).await),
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
    let mut other = to(OTHER, 1, 40, &other_prev());
    other.envelope = envelope_to(OTHER, "message", None, "another");
    other.receipt = receipt(40, &other.envelope, &other_prev());
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![other.clone()]).await),
        Check::Fork
    );
    // And within one page.
    let store = Store::open_in_memory().unwrap();
    let mut twin = other.clone();
    twin.dseq = 2;
    twin.envelope = envelope_to(OTHER, "message", None, "s-40");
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
    let mut other = to(OTHER, 1, 7, &other_prev());
    other.envelope = envelope_to(OTHER, "message", None, "rewritten");
    other.receipt = receipt(7, &other.envelope, &other_prev());
    assert_eq!(
        failed(read(&store, &rec, OTHER, vec![other]).await),
        Check::Fork
    );
}

/// A payload may hold any decimal. The daemon must read it as the exact
/// value the board hashed, or a genuine receipt looks forged and the board
/// stops. Without serde_json's `float_roundtrip` the last two are read one
/// unit off.
#[tokio::test]
async fn a_decimal_in_a_payload_keeps_its_receipt_valid() {
    for x in [0.5, 1e-23, 0.9452706955539223, 110.00000000000001] {
        let mut sent = envelope("message", None, "s-1");
        sent["payload"] = serde_json::json!({ "x": x });
        let item = InboxItem {
            dseq: 1,
            receipt: receipt(1, &sent, &zero()),
            envelope: serde_json::from_str(&sent.to_string()).unwrap(),
        };
        let store = Store::open_in_memory().unwrap();
        let read = read(&store, &Recorder::default(), AGENT, vec![item]).await;
        assert!(read.is_ok(), "{x}: {read:?}");
    }
}

/// Change the item's envelope or receipt body and sign it again, as the
/// board key's holder could.
fn signed(mut item: InboxItem, change: impl FnOnce(&mut Value, &mut Value)) -> InboxItem {
    let mut body = item.receipt.clone();
    body.as_object_mut().unwrap().remove("sig");
    let before = item.envelope.clone();
    change(&mut item.envelope, &mut body);
    if item.envelope != before {
        body["envelope"] = Value::from(h(&item.envelope));
    }
    item.receipt = sign_receipt(&board_key(7).0, &body);
    item
}

#[tokio::test]
async fn a_page_whose_dseqs_do_not_rise_is_refused() {
    let page = |dseqs: [i64; 3]| {
        let mut seq = 10;
        dseqs
            .map(|d| {
                seq += 2;
                at(d, seq, &other_prev())
            })
            .to_vec()
    };
    let rec = Recorder::default();
    // Gaps are left alone: only the order is checked.
    let store = Store::open_in_memory().unwrap();
    read(&store, &rec, AGENT, page([1, 4, 5])).await.unwrap();
    assert_eq!(rec.dseqs(), [1, 4, 5]);
    // A repeated dseq, dseqs that go back, and one below the first.
    for dseqs in [[6, 6, 7], [6, 8, 7], [0, 1, 2]] {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(
            failed(read(&store, &rec, AGENT, page(dseqs)).await),
            Check::Order,
            "{dseqs:?}"
        );
    }
    // The same delivery twice on one page.
    let store = Store::open_in_memory().unwrap();
    let twice = vec![at(6, 20, &other_prev()), at(6, 20, &other_prev())];
    assert_eq!(failed(read(&store, &rec, AGENT, twice).await), Check::Order);
    assert_eq!(rec.dseqs(), [1, 4, 5], "a refused page dispatches nothing");
}

#[tokio::test]
async fn a_delivery_that_is_not_this_agents_is_refused() {
    let card = |kind: &str| {
        let envelope = envelope(kind, Some("THE-1"), "m-1");
        InboxItem {
            dseq: 1,
            receipt: receipt(10, &envelope, &other_prev()),
            envelope,
        }
    };
    let cases = [
        ("another agent's message", to(OTHER, 1, 10, &other_prev())),
        ("a heartbeat", card("card.heartbeat")),
        (
            "a move",
            signed(at(1, 10, &other_prev()), |e, r| {
                e["kind"] = "board.move".into();
                e["sender"] = "@board".into();
                e["recipient"] = "@board".into();
                r["sender"] = "@board".into();
            }),
        ),
        (
            "an unknown kind",
            signed(at(1, 10, &other_prev()), |e, _| e["kind"] = "note".into()),
        ),
        (
            "the agent's own card write",
            signed(card("card.handoff"), |e, r| {
                e["sender"] = AGENT.into();
                r["sender"] = AGENT.into();
            }),
        ),
        (
            "an agent's expiry",
            card("card.expire"), // Only the board writes one.
        ),
        (
            "a card write to an agent",
            signed(card("card.claim"), |e, _| e["recipient"] = AGENT.into()),
        ),
        (
            "a card created for others",
            signed(card("card.create"), |e, _| {
                e["payload"] = serde_json::json!({ "title": "t", "reviewer": OTHER });
            }),
        ),
        (
            "another board's envelope",
            signed(at(1, 10, &other_prev()), |e, _| {
                e["board"] = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F".into();
            }),
        ),
        (
            "another sender on the receipt",
            signed(at(1, 10, &other_prev()), |_, r| r["sender"] = OTHER.into()),
        ),
        (
            "another message on the receipt",
            signed(at(1, 10, &other_prev()), |_, r| {
                r["message_id"] = "s-11".into();
            }),
        ),
        (
            "another card on the receipt",
            signed(card("card.claim"), |_, r| r["card"]["id"] = "THE-2".into()),
        ),
        (
            "no card on a card kind's receipt",
            signed(card("card.claim"), |_, r| {
                r.as_object_mut().unwrap().remove("card");
            }),
        ),
        (
            "a card on a message's receipt",
            signed(at(1, 10, &other_prev()), |_, r| {
                r["card"] = serde_json::json!({ "id": "THE-1", "generation": 1, "lease_epoch": 0 });
            }),
        ),
    ];
    let rec = Recorder::default();
    for (what, item) in cases {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(
            failed(read(&store, &rec, AGENT, vec![item]).await),
            Check::Delivery,
            "{what}"
        );
    }
    assert!(rec.dseqs().is_empty());
}

#[tokio::test]
async fn a_signed_receipt_of_the_wrong_shape_is_refused() {
    type Change = fn(&mut Value);
    let cases: [(&str, Change); 7] = [
        ("an extra member", |r| r["note"] = "x".into()),
        ("no committed_at", |r| {
            r.as_object_mut().unwrap().remove("committed_at");
        }),
        ("a negative committed_at", |r| {
            r["committed_at"] = (-1).into();
        }),
        ("a fractional seq", |r| r["seq"] = 10.5.into()),
        ("seq 0", |r| r["seq"] = 0.into()),
        ("a prev that is no hash", |r| r["prev"] = "sha256:00".into()),
        ("a card without its lease epoch", |r| {
            r["card"] = serde_json::json!({ "id": "THE-1", "generation": 1 });
        }),
    ];
    let rec = Recorder::default();
    for (what, change) in cases {
        let store = Store::open_in_memory().unwrap();
        let item = signed(at(1, 10, &other_prev()), |_, r| change(r));
        assert_eq!(
            failed(read(&store, &rec, AGENT, vec![item]).await),
            Check::Shape,
            "{what}"
        );
    }
    assert!(rec.dseqs().is_empty());
}
