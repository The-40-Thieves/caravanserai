//! Stopping a run whose card's lease moved on (THE-2016, threat model F-09).

mod common;

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_daemon::BoxFut;
use caravanserai_daemon::adapter::{Adapter, Run, Slots, Wake, wakes};
use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::pickup::lost;
use caravanserai_daemon::store::{Pickup, Recorded, Store};
use caravanserai_daemon::sync::{DispatchError, Dispatcher, Recipient, sync};
use common::{B, EPOCH, FakeBoard, board_key, other_prev, receipt_body, sign_receipt, test_key};
use serde_json::{Value, json};

const AGENT: &str = "codex@cave";
const HOME: &str = "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

/// A pickup of THE-1 by the agent at lease epoch 3, claimed at seq 200.
fn pickup() -> Pickup {
    Pickup {
        board: B.into(),
        card: "THE-1".into(),
        agent: AGENT.into(),
        session: "sess-a".into(),
        lease_epoch: 3,
        seq: 200,
        claimed_at: 1_000,
        released_at: None,
    }
}

/// A delivery of a card kind on `card`, committed at `seq`, whose receipt
/// names the card at `epoch`, signed by the test board key.
fn card_item(
    dseq: i64,
    seq: i64,
    kind: &str,
    card: &str,
    payload: Value,
    sender: &str,
    epoch: i64,
) -> InboxItem {
    let envelope = json!({
        "v": 1, "board": B, "message_id": format!("m-{dseq}"), "sender": sender,
        "recipient": "@board", "kind": kind, "card": { "id": card }, "payload": payload
    });
    let mut body = receipt_body(seq, &envelope, &other_prev());
    body["card"] = json!({ "id": card, "generation": 9, "lease_epoch": epoch });
    InboxItem {
        dseq,
        receipt: sign_receipt(&board_key(7).0, &body),
        envelope,
    }
}

fn expire(dseq: i64, seq: i64, epoch: i64) -> InboxItem {
    card_item(
        dseq,
        seq,
        "card.expire",
        "THE-1",
        json!({ "lease_epoch": epoch }),
        "@board",
        epoch,
    )
}

fn transition(dseq: i64, seq: i64, to: &str) -> InboxItem {
    card_item(
        dseq,
        seq,
        "card.transition",
        "THE-1",
        json!({ "to": to }),
        "lead@cave",
        3,
    )
}

#[test]
fn deliveries_that_end_the_lease_are_recognised() {
    let p = pickup();
    let cases = [
        (expire(1, 210, 3), "expired"),
        (
            card_item(
                2,
                211,
                "card.cascade",
                "THE-1",
                json!({ "cause": "THE-0", "reason": "prerequisite_failed" }),
                "@board",
                3,
            ),
            "prerequisite failed",
        ),
        (transition(3, 212, "canceled"), "moved the card to canceled"),
        (
            transition(4, 213, "submitted"),
            "moved the card to submitted",
        ),
        (
            card_item(
                5,
                214,
                "card.link",
                "THE-1",
                json!({ "prerequisite": "THE-0" }),
                "lead@cave",
                3,
            ),
            "linked",
        ),
        // Any card write whose receipt names a newer epoch: claimed again.
        (
            card_item(
                6,
                215,
                "card.handoff",
                "THE-1",
                json!({ "to": "x@cave" }),
                "lead@cave",
                4,
            ),
            "claimed again at lease epoch 4",
        ),
    ];
    for (item, want) in cases {
        let why = lost(&item, &p).unwrap_or_else(|| panic!("dseq {} not lost", item.dseq));
        assert!(why.contains(want), "{why}");
    }
}

#[test]
fn deliveries_that_leave_the_lease_held_are_not() {
    let p = pickup();
    let held = [
        // Committed before the claim: an old unacked delivery.
        expire(1, 150, 3),
        // An older lease's expiry.
        expire(2, 210, 2),
        // Transitions that keep a holder.
        transition(3, 211, "working"),
        transition(4, 212, "input-required"),
        // A handoff changes the owner, not the holder.
        card_item(
            5,
            213,
            "card.handoff",
            "THE-1",
            json!({ "to": "x@cave" }),
            "lead@cave",
            3,
        ),
        // Another card.
        card_item(
            6,
            214,
            "card.expire",
            "THE-2",
            json!({ "lease_epoch": 3 }),
            "@board",
            3,
        ),
        // An agent kind about the card.
        common::item(7, "message", Some("THE-1")),
    ];
    for item in held {
        assert_eq!(lost(&item, &p), None, "dseq {}", item.dseq);
    }
}

/// A dispatcher that records deliveries and stop requests.
#[derive(Default)]
struct Recording {
    delivered: Mutex<Vec<i64>>,
    stops: Mutex<Vec<String>>,
    /// The stops seen when each delivery arrived, to check the order.
    stops_at_delivery: Mutex<Vec<usize>>,
}

impl Dispatcher for Recording {
    fn deliver<'a>(
        &'a self,
        _to: Recipient<'a>,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        Box::pin(async move {
            let stops = self.stops.lock().unwrap().len();
            self.stops_at_delivery.lock().unwrap().push(stops);
            self.delivered
                .lock()
                .unwrap()
                .extend(items.iter().map(|i| i.dseq));
            Ok(())
        })
    }

    fn stop(&self, _to: Recipient<'_>, card: &str, _seq: i64) -> bool {
        self.stops.lock().unwrap().push(card.into());
        true
    }
}

#[tokio::test]
async fn a_sync_releases_a_lost_pickup_and_stops_the_run_before_delivering() {
    let store = Store::open_in_memory().unwrap();
    store.record_pickup(&pickup()).unwrap();
    let board = FakeBoard::with_page(EPOCH, vec![expire(1, 210, 3)]);
    let rec = Recording::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    assert_eq!(*rec.stops.lock().unwrap(), ["THE-1"]);
    // The stop came before the delivery that woke the agent with the news.
    assert_eq!(*rec.stops_at_delivery.lock().unwrap(), [1]);
    assert_eq!(*rec.delivered.lock().unwrap(), [1]);
    let p = store.pickups_for_card(B, "THE-1").unwrap();
    // Released at the expiry's board time.
    assert_eq!(p[0].released_at, Some(1_797_035_468_174));
}

#[tokio::test]
async fn a_sync_leaves_held_and_unclaimed_cards_alone() {
    let store = Store::open_in_memory().unwrap();
    store.record_pickup(&pickup()).unwrap();
    // Held: a transition that keeps the holder. Unclaimed here: THE-2.
    let items = vec![
        transition(1, 210, "working"),
        card_item(
            2,
            212,
            "card.expire",
            "THE-2",
            json!({ "lease_epoch": 1 }),
            "@board",
            1,
        ),
    ];
    let board = FakeBoard::with_page(EPOCH, items);
    let rec = Recording::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    assert!(rec.stops.lock().unwrap().is_empty());
    assert_eq!(*rec.delivered.lock().unwrap(), [1, 2]);
    assert_eq!(
        store.pickups_for_card(B, "THE-1").unwrap()[0].released_at,
        None
    );
}

/// The agent gave the card up itself, which the board does not deliver to it,
/// and claimed it again after another agent had it.
#[tokio::test]
async fn a_pickup_older_than_the_agents_newest_is_released_and_no_run_stopped() {
    let store = Store::open_in_memory().unwrap();
    let theirs = Pickup {
        agent: "other@cave".into(),
        lease_epoch: 4,
        seq: 202,
        claimed_at: 2_000,
        ..pickup()
    };
    let newest = Pickup {
        lease_epoch: 5,
        seq: 204,
        claimed_at: 3_000,
        ..pickup()
    };
    for p in [&pickup(), &theirs, &newest] {
        store.record_pickup(p).unwrap();
    }
    // A handoff, which leaves the newest lease held.
    let to = json!({ "to": "x@cave" });
    let handoff = card_item(1, 210, "card.handoff", "THE-1", to, "lead@cave", 5);
    let board = FakeBoard::with_page(EPOCH, vec![handoff]);
    let rec = Recording::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    assert!(rec.stops.lock().unwrap().is_empty());
    let got = store.pickups_for_card(B, "THE-1").unwrap();
    let released: Vec<_> = got.iter().map(|p| p.released_at).collect();
    // When the newest claim was committed.
    assert_eq!(released, [Some(3_000), None, None]);
}

/// Another session claims each card again while the page that shows their
/// leases gone is read. The board committed those claims before the ends, so
/// they are recorded as lost as soon as the ends are known.
#[tokio::test(flavor = "multi_thread")]
async fn a_claim_recorded_as_lost_while_a_page_is_read_hides_no_lost_run() {
    const CARDS: i64 = 200;
    let card = |i: i64| format!("C-{i}");
    let file = common::temp_dir("lapse-claims").join("daemon.sqlite");
    let store = Store::open(&file).unwrap();
    let claimed = move |i: i64, lease_epoch: i64| Pickup {
        card: card(i),
        lease_epoch,
        seq: lease_epoch * 1_000 + i,
        ..pickup()
    };
    for i in 1..=CARDS {
        store.record_pickup(&claimed(i, 3)).unwrap();
    }
    let canceled = |i: i64| {
        let to = json!({ "to": "canceled" });
        card_item(
            i,
            5_000 + 2 * i,
            "card.transition",
            &card(i),
            to,
            "lead@cave",
            4,
        )
    };
    let board = FakeBoard::with_page(EPOCH, (1..=CARDS).map(canceled).collect());
    let claims = tokio::task::spawn_blocking(move || {
        let read = rusqlite::Connection::open(&file).unwrap();
        let known = || {
            let ends = "SELECT COUNT(*) FROM lease_ends";
            read.query_row(ends, [], |r| r.get::<_, i64>(0)).unwrap()
        };
        let began = std::time::Instant::now();
        while known() == 0 {
            assert!(
                began.elapsed() < Duration::from_secs(30),
                "no end is stored"
            );
            std::thread::yield_now();
        }
        let store = Store::open(&file).unwrap();
        for i in (1..=CARDS).rev() {
            let recorded = store.record_pickup(&claimed(i, 4)).unwrap();
            assert!(matches!(recorded, Recorded::Lost { .. }), "{recorded:?}");
        }
    });
    let rec = Recording::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    claims.await.unwrap();
    let mut stops = rec.stops.lock().unwrap().clone();
    stops.sort_unstable();
    let mut cards: Vec<_> = (1..=CARDS).map(card).collect();
    cards.sort_unstable();
    assert_eq!(stops, cards);
}

/// The store fails while the end of a lease is dealt with. Before the next read
/// another session's claim is recorded, which the board committed before that
/// end.
#[tokio::test]
async fn a_lost_run_is_stopped_after_the_store_failed_and_the_card_was_claimed_again() {
    let file = common::temp_dir("lapse-retry").join("daemon.sqlite");
    let store = Store::open(&file).unwrap();
    store.record_pickup(&pickup()).unwrap();
    let broken = rusqlite::Connection::open(&file).unwrap();
    broken
        .execute_batch(
            "CREATE TRIGGER broken BEFORE UPDATE ON pickups
             BEGIN SELECT RAISE(ABORT, 'broken'); END",
        )
        .unwrap();
    let board = FakeBoard::with_page(EPOCH, vec![transition(1, 210, "canceled")]);
    let rec = Recording::default();
    let key = test_key();
    let read = || sync(&store, board.as_ref(), &rec, B, &key, AGENT, HOME);
    assert!(read().await.is_err());
    assert!(rec.stops.lock().unwrap().is_empty());

    broken.execute_batch("DROP TRIGGER broken").unwrap();
    let again = Pickup {
        lease_epoch: 4,
        seq: 205,
        claimed_at: 2_000,
        ..pickup()
    };
    store.record_pickup(&again).unwrap();
    read().await.unwrap();
    assert_eq!(*rec.stops.lock().unwrap(), ["THE-1"]);
    assert_eq!(*rec.delivered.lock().unwrap(), [1]);
    let all = store.pickups_for_card(B, "THE-1").unwrap();
    assert!(all.iter().all(|p| p.released_at.is_some()), "{all:?}");
}

#[tokio::test]
async fn another_agents_pickup_of_the_card_is_not_touched() {
    let store = Store::open_in_memory().unwrap();
    let mut theirs = pickup();
    theirs.agent = "other@cave".into();
    store.record_pickup(&theirs).unwrap();
    let board = FakeBoard::with_page(EPOCH, vec![expire(1, 210, 3)]);
    let rec = Recording::default();
    sync(&store, board.as_ref(), &rec, B, &test_key(), AGENT, HOME)
        .await
        .unwrap();
    assert!(rec.stops.lock().unwrap().is_empty());
    assert_eq!(
        store.pickups_for_card(B, "THE-1").unwrap()[0].released_at,
        None
    );
}

/// An adapter whose runs never finish on their own, and that counts how
/// many were dropped: here every drop is a run being stopped.
#[derive(Default)]
struct Held {
    started: Mutex<Vec<Option<String>>>,
    dropped: Arc<AtomicUsize>,
}

struct OnDrop(Arc<AtomicUsize>, Arc<AtomicBool>);

impl Drop for OnDrop {
    fn drop(&mut self) {
        if !self.1.load(Ordering::SeqCst) {
            self.0.fetch_add(1, Ordering::SeqCst);
        }
    }
}

impl Adapter for Held {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            self.started.lock().unwrap().push(wake.card.clone());
            // The run never finishes, so its "finished" flag stays unset and
            // the drop is always counted.
            let guard = OnDrop(self.dropped.clone(), Arc::default());
            Ok(Box::pin(async move {
                let _guard = guard;
                std::future::pending::<()>().await;
            }) as Run)
        })
    }
}

fn wake_on(dseq: i64, card: &str) -> Wake {
    let to = Recipient {
        board: B,
        agent: AGENT,
        epoch: EPOCH,
        home: HOME,
    };
    wakes(to, &[common::item(dseq, "assign", Some(card))]).remove(0)
}

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
}

#[tokio::test]
async fn stopping_drops_the_cards_run_and_starts_the_next_wake() {
    let held = Arc::new(Held::default());
    let slots = Slots::new(held.clone());
    slots.wake(wake_on(1, "THE-1")).await.unwrap();
    // The wake with the news waits behind the stale run.
    slots.wake(wake_on(2, "THE-2")).await.unwrap();
    settle().await;
    // A run for another card is not stopped.
    assert!(!slots.stop(B, AGENT, "THE-2", 200));
    assert!(!slots.stop(B, "other@cave", "THE-1", 200));
    assert_eq!(held.dropped.load(Ordering::SeqCst), 0);

    assert!(slots.stop(B, AGENT, "THE-1", 200));
    settle().await;
    assert_eq!(held.dropped.load(Ordering::SeqCst), 1);
    assert_eq!(
        *held.started.lock().unwrap(),
        [Some("THE-1".to_owned()), Some("THE-2".to_owned())]
    );
    // The current run is now THE-2's.
    assert!(!slots.stop(B, AGENT, "THE-1", 200));
    assert!(slots.stop(B, AGENT, "THE-2", 200));
    settle().await;
    assert_eq!(held.dropped.load(Ordering::SeqCst), 2);
    assert_eq!(slots.busy(), 0);
}

/// An adapter whose first start waits until released, recording whether a
/// start was cut short; later starts are immediate and run until dropped.
#[derive(Default)]
struct SlowStart {
    attempts: AtomicUsize,
    cut_short: Arc<AtomicUsize>,
    started: Mutex<Vec<Option<String>>>,
    gate: tokio::sync::Notify,
}

impl Adapter for SlowStart {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                // Counts the start as cut short unless it gets past the gate.
                let done = Arc::new(AtomicBool::new(false));
                let _guard = OnDrop(self.cut_short.clone(), done.clone());
                self.gate.notified().await;
                done.store(true, Ordering::SeqCst);
            }
            self.started.lock().unwrap().push(wake.card.clone());
            Ok(Box::pin(std::future::pending::<()>()) as Run)
        })
    }
}

#[tokio::test]
async fn a_stop_while_the_wake_is_starting_cuts_the_start_short() {
    let slow = Arc::new(SlowStart::default());
    let slots = Arc::new(Slots::new(slow.clone()));
    let s = slots.clone();
    // The wake's start hangs at the gate (an ACP handshake, say).
    let waking = tokio::spawn(async move { s.wake(wake_on(1, "THE-1")).await });
    settle().await;
    assert!(slow.started.lock().unwrap().is_empty());
    // The lease moves on meanwhile: the stop is not lost.
    assert!(slots.stop(B, AGENT, "THE-1", 200));
    waking.await.unwrap().unwrap();
    settle().await;
    assert_eq!(slow.cut_short.load(Ordering::SeqCst), 1);
    // The wake was kept and started again, so the agent still hears of it.
    assert_eq!(slow.attempts.load(Ordering::SeqCst), 2);
    assert_eq!(*slow.started.lock().unwrap(), [Some("THE-1".to_owned())]);
    assert_eq!(slots.busy(), 1);
}
