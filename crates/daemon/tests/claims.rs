//! `caravanserai-daemon claim` against the real write path: claims whose
//! answer was lost, claims two sessions make at once, and claims made with
//! another lease the second time.

mod common;
/// The core tests' board: the real write path on an in-memory store.
#[path = "../../core/tests/common/mod.rs"]
mod core_board;

use std::sync::Mutex;

use caravanserai_core::{Kind, jcs};
use caravanserai_daemon::BoxFut;
use caravanserai_daemon::api::{
    AckOutput, ApiError, BoardApi, InboxPage, ReadyCard, Receipt, Refusal,
};
use caravanserai_daemon::pickup::{Claim, ClaimError, claim, message_id};
use caravanserai_daemon::receipts::Check;
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{SyncError, sync};
use common::{Recorder, test_key};
use core_board::{BOARD_ID, Fixture, Outcome, card_env};
use serde_json::{Value, json};

const LEAD: &str = "lead@cave";
const BOB: &str = "codex@cave";
const CAROL: &str = "claude@cave";
const CARD: &str = "THE-1";

/// The board as one agent sees it.
struct Core {
    f: Mutex<Fixture>,
    /// How many of the next claims commit but lose their answer.
    lose: Mutex<usize>,
    /// How long the client waits for a claim's answer before it sends the
    /// claim once more by itself, on both clocks. The lease passes in that
    /// time, and another agent claims the card.
    resend_after: Option<u64>,
    /// What the next claim is refused with instead of being sent.
    refuse: Mutex<Option<ApiError>>,
    /// What the next heartbeats are refused with instead of being sent.
    no_heartbeat: Mutex<Option<ApiError>>,
    /// Every message ID and lease a claim was sent with.
    claims: Mutex<Vec<(String, Option<u64>)>>,
    heartbeats: Mutex<usize>,
    /// Holds each claim's answer back until this many have theirs.
    together: Option<tokio::sync::Barrier>,
    /// Let a claim's lease pass, and the daemon read the inbox into this
    /// store, before the claim's answer is back.
    overtaken: Option<Store>,
}

impl Core {
    /// A board with one ready card, THE-1 at generation 1.
    fn new() -> Core {
        let mut f = Fixture::new();
        for a in [LEAD, BOB, CAROL] {
            for k in Kind::ALL {
                f.host.allow(a, "@board", k.as_str());
            }
        }
        let create = card_env(
            "create",
            "card.create",
            r#"{"id":"THE-1"}"#,
            r#"{"title":"t"}"#,
        );
        f.send(LEAD, &create).receipt();
        Core {
            f: Mutex::new(f),
            lose: Mutex::new(0),
            resend_after: None,
            refuse: Mutex::new(None),
            no_heartbeat: Mutex::new(None),
            claims: Mutex::default(),
            heartbeats: Mutex::new(0),
            together: None,
            overtaken: None,
        }
    }

    fn write(&self, agent: &str, kind: &str, id: &str, card: Value, payload: Value) -> Outcome {
        let envelope = card_env(id, kind, &card.to_string(), &payload.to_string());
        self.f.lock().unwrap().send(agent, &envelope)
    }

    /// Let `ms` pass on the board's clock, and let it expire the card.
    fn pass(&self, ms: i64) {
        let mut f = self.f.lock().unwrap();
        f.host.now += ms;
        f.expire(CARD);
    }

    fn carol_claims(&self, generation: i64) {
        let card = json!({ "id": CARD, "generation": generation });
        self.write(CAROL, "card.claim", "carol-claims", card, json!({}))
            .receipt();
    }

    fn lose_answers(&self, n: usize) {
        *self.lose.lock().unwrap() = n;
    }

    fn sent(&self) -> Vec<(String, Option<u64>)> {
        self.claims.lock().unwrap().clone()
    }
}

/// A write's outcome as the daemon's client hands it on.
fn answer(o: &Outcome) -> Result<Receipt, ApiError> {
    match o {
        Outcome::Receipt(r) | Outcome::Duplicate(r) => {
            Receipt::from_value(&serde_json::from_str(r).unwrap())
        }
        Outcome::Refused(r) => {
            let details = jcs::canonicalize(&jcs::Value::Object(r.details.clone())).unwrap();
            Err(ApiError::Refused(Refusal {
                code: r.code.into(),
                message: r.message.clone(),
                details: Some(serde_json::from_str(&details).unwrap()),
            }))
        }
    }
}

fn refusal(code: &str) -> ApiError {
    ApiError::Refused(Refusal {
        code: code.into(),
        message: "not now".into(),
        details: None,
    })
}

fn payload(lease_ms: Option<u64>) -> Value {
    lease_ms.map_or_else(|| json!({}), |l| json!({ "lease_ms": l }))
}

impl BoardApi for Core {
    fn inbox(&self, limit: Option<u32>) -> BoxFut<'_, Result<InboxPage, ApiError>> {
        Box::pin(async move {
            let mut f = self.f.lock().unwrap();
            let f = &mut *f;
            let page = f
                .board
                .inbox(&mut f.host, BOB, limit.map(i64::from))
                .unwrap();
            let text = jcs::canonicalize(&page.to_value().unwrap()).unwrap();
            let page = caravanserai_daemon::json::plain(text.as_bytes()).unwrap();
            Ok(InboxPage::from_value(page).unwrap())
        })
    }

    fn ack<'a>(&'a self, _: &'a str, _: i64) -> BoxFut<'a, Result<AckOutput, ApiError>> {
        unreachable!("the daemon never acks")
    }

    fn ready(&self, _: Option<u32>) -> BoxFut<'_, Result<Vec<ReadyCard>, ApiError>> {
        unreachable!("not used here")
    }

    fn claim<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        generation: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            self.claims
                .lock()
                .unwrap()
                .push((message_id.into(), lease_ms));
            if let Some(e) = self.refuse.lock().unwrap().take() {
                return Err(e);
            }
            let card = json!({ "id": card_id, "generation": generation });
            let send = || {
                self.write(
                    BOB,
                    "card.claim",
                    message_id,
                    card.clone(),
                    payload(lease_ms),
                )
            };
            let mut o = send();
            if let Some(ms) = self.resend_after {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                self.pass(ms as i64);
                self.carol_claims(3);
                o = send();
            }
            if let Some(b) = &self.together {
                b.wait().await;
            }
            if let Some(store) = &self.overtaken {
                self.pass(1_000);
                read_inbox(store, self).await;
            }
            let mut lose = self.lose.lock().unwrap();
            if *lose > 0 {
                *lose -= 1;
                return Err(ApiError::Transport("the answer was lost".into()));
            }
            answer(&o)
        })
    }

    fn heartbeat<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        lease_epoch: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            *self.heartbeats.lock().unwrap() += 1;
            if let Some(e) = self.no_heartbeat.lock().unwrap().clone() {
                return Err(e);
            }
            let card = json!({ "id": card_id, "lease_epoch": lease_epoch });
            answer(&self.write(BOB, "card.heartbeat", message_id, card, payload(lease_ms)))
        })
    }
}

/// One sync of the agent's inbox; the `dseq`s it handed on.
async fn read_inbox(store: &Store, core: &Core) -> Vec<i64> {
    let rec = Recorder::default();
    sync(store, core, &rec, BOARD_ID, &test_key(), BOB, "h")
        .await
        .unwrap();
    rec.dseqs()
}

fn request(session: &str, lease_ms: Option<u64>) -> Claim {
    Claim {
        board: BOARD_ID.into(),
        agent: BOB.into(),
        card: CARD.into(),
        generation: 1,
        session: session.into(),
        lease_ms,
        message_id: message_id(),
    }
}

async fn try_claim(
    store: &Store,
    core: &Core,
    session: &str,
    lease_ms: Option<u64>,
) -> Result<i64, ClaimError> {
    claim(store, core, &request(session, lease_ms), &test_key())
        .await
        .map(|(_, p)| p.lease_epoch)
}

fn open_pickups(store: &Store) -> Vec<String> {
    store
        .pickups_for_card(BOARD_ID, CARD)
        .unwrap()
        .into_iter()
        .filter(|p| p.released_at.is_none())
        .map(|p| p.session)
        .collect()
}

#[tokio::test]
async fn only_one_of_two_sessions_that_claim_a_card_at_once_gets_it() {
    let store = Store::open_in_memory().unwrap();
    let mut core = Core::new();
    core.together = Some(tokio::sync::Barrier::new(2));
    let (a, b) = tokio::join!(
        try_claim(&store, &core, "sess-a", None),
        try_claim(&store, &core, "sess-b", None),
    );
    let [(winner, _), (_, loser)] = match (&a, &b) {
        (Ok(_), Err(_)) => [("sess-a", &a), ("sess-a", &b)],
        (Err(_), Ok(_)) => [("sess-b", &b), ("sess-b", &a)],
        _ => panic!("{a:?} {b:?}"),
    };
    assert_eq!(open_pickups(&store), [winner]);
    let e = loser.as_ref().unwrap_err().to_string();
    assert!(e.contains(&format!("another session ({winner})")), "{e}");
}

#[tokio::test]
async fn a_claim_one_session_makes_twice_at_once_succeeds_both_times() {
    let store = Store::open_in_memory().unwrap();
    let mut core = Core::new();
    core.together = Some(tokio::sync::Barrier::new(2));
    let (a, b) = tokio::join!(
        try_claim(&store, &core, "s", None),
        try_claim(&store, &core, "s", None),
    );
    assert_eq!((a, b), (Ok(1), Ok(1)));
    assert_eq!(open_pickups(&store), ["s"]);
}

#[tokio::test]
async fn a_claim_retried_after_its_lease_passed_is_not_reported_as_held() {
    // The card is free again, or another agent holds it.
    for taken in [false, true] {
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        core.lose_answers(1);
        assert!(try_claim(&store, &core, "s", Some(1_000)).await.is_err());
        core.pass(1_000);
        if taken {
            core.carol_claims(3);
        }
        // The delivery of the expiry is handed on before the retry.
        assert!(!read_inbox(&store, &core).await.is_empty());

        let e = try_claim(&store, &core, "s", Some(1_000))
            .await
            .expect_err("a lease that passed was reported as held");
        assert!(e.to_string().contains("lease has passed"), "{e}");
        assert!(open_pickups(&store).is_empty(), "taken {taken}");
        // The next try is a new claim, which the board judges afresh.
        let e = try_claim(&store, &core, "s", Some(1_000))
            .await
            .unwrap_err();
        assert!(e.to_string().contains("stale_generation"), "{e}");
        let ids = core.sent();
        assert_eq!(ids[0].0, ids[1].0);
        assert_ne!(ids[1].0, ids[2].0);
    }
}

#[tokio::test]
async fn a_claim_retried_after_its_card_was_canceled_is_settled() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.lose_answers(1);
    assert!(try_claim(&store, &core, "s", None).await.is_err());
    let card = json!({ "id": CARD, "generation": 2 });
    let to = json!({ "to": "canceled" });
    core.write(LEAD, "card.transition", "cancel", card, to)
        .receipt();
    let e = try_claim(&store, &core, "s", None).await.unwrap_err();
    assert!(matches!(e, ClaimError::Passed(_)), "{e}");
    assert!(open_pickups(&store).is_empty());
    // The next try is a new claim, which the board refuses for good.
    let e = try_claim(&store, &core, "s", None).await.unwrap_err();
    assert!(e.to_string().contains("illegal_transition"), "{e}");
    let ids = core.sent();
    assert_eq!(ids[0].0, ids[1].0);
    assert_ne!(ids[1].0, ids[2].0);
}

#[tokio::test]
async fn a_claim_retried_within_its_lease_is_confirmed_and_recorded() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.lose_answers(1);
    assert!(try_claim(&store, &core, "s", None).await.is_err());
    assert_eq!(try_claim(&store, &core, "s", None).await, Ok(1));
    assert_eq!(*core.heartbeats.lock().unwrap(), 1);
    assert_eq!(open_pickups(&store), ["s"]);
}

#[tokio::test]
async fn a_claim_answered_after_its_lease_is_confirmed_first() {
    let store = Store::open_in_memory().unwrap();
    let mut core = Core::new();
    core.resend_after = Some(1_100);
    let e = try_claim(&store, &core, "s", Some(1_000))
        .await
        .expect_err("a card another agent holds was reported as held");
    assert!(matches!(e, ClaimError::Passed(_)), "{e}");
    assert!(open_pickups(&store).is_empty());
}

#[tokio::test]
async fn a_claim_whose_lease_cannot_be_checked_stays_pending() {
    let busy = ApiError::Refused(Refusal {
        code: "rate_limited".into(),
        message: "too soon".into(),
        details: Some(json!({ "retry_after_ms": 3_600_000 })),
    });
    for e in [busy, ApiError::Transport("unreachable".into())] {
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        core.lose_answers(1);
        assert!(try_claim(&store, &core, "s", None).await.is_err());
        *core.no_heartbeat.lock().unwrap() = Some(e.clone());
        let why = try_claim(&store, &core, "s", None)
            .await
            .expect_err("a lease nobody confirmed was reported as held")
            .to_string();
        assert!(why.contains("could not be confirmed"), "{why}");
        assert!(open_pickups(&store).is_empty());
        // Once the board answers, the same command finishes the claim.
        *core.no_heartbeat.lock().unwrap() = None;
        assert_eq!(try_claim(&store, &core, "s", None).await, Ok(1));
        let ids = core.sent();
        assert!(ids.iter().all(|c| c.0 == ids[0].0), "{ids:?}");
        assert_eq!(open_pickups(&store), ["s"]);
    }
}

#[tokio::test]
async fn a_claim_retried_with_another_lease_is_sent_with_its_first_one() {
    for (first, second) in [
        (Some(60_000), Some(600_000)),
        (Some(60_000), None),
        (None, Some(60_000)),
    ] {
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        core.lose_answers(1);
        assert!(try_claim(&store, &core, "s", first).await.is_err());
        assert_eq!(try_claim(&store, &core, "s", second).await, Ok(1));
        let sent = core.sent();
        assert_eq!(sent[0], sent[1]);
        assert_eq!(open_pickups(&store), ["s"]);
    }
}

#[tokio::test]
async fn a_claim_held_for_approval_is_retried_with_the_lease_to_approve() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    *core.refuse.lock().unwrap() = Some(refusal("approval_pending"));
    let e = try_claim(&store, &core, "s", Some(60_000)).await;
    assert_eq!(e, Err(ClaimError::Api(refusal("approval_pending"))));
    let again = try_claim(&store, &core, "s", Some(600_000)).await;
    assert_eq!(again, Ok(1));
    let sent = core.sent();
    assert_eq!(sent[0], sent[1]);
    assert_eq!(sent[1].1, Some(60_000));
    // Nothing was committed before, so its receipt is a new one.
    assert_eq!(*core.heartbeats.lock().unwrap(), 0);
}

#[tokio::test]
async fn a_claim_denied_while_too_many_writes_wait_is_sent_again_as_it_was() {
    let denied = |details: Option<Value>| {
        ApiError::Refused(Refusal {
            code: "approval_denied".into(),
            message: "denied".into(),
            details,
        })
    };
    for (details, kept) in [
        (Some(json!({ "limit": "open_approvals" })), true),
        (Some(json!({ "limit": "held_bytes" })), false),
        (Some(json!({ "limit": 7 })), false),
        (None, false),
    ] {
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        *core.refuse.lock().unwrap() = Some(denied(details.clone()));
        let e = try_claim(&store, &core, "s", Some(60_000)).await;
        assert_eq!(e, Err(ClaimError::Api(denied(details.clone()))));
        let again = try_claim(&store, &core, "s", Some(600_000)).await;
        assert_eq!(again, Ok(1), "{details:?}");
        let sent = core.sent();
        assert_eq!(sent[0] == sent[1], kept, "{details:?}: {sent:?}");
        assert_eq!(sent[0].0 == sent[1].0, kept, "{details:?}: {sent:?}");
        // Nothing was committed before, so its receipt is a new one.
        assert_eq!(*core.heartbeats.lock().unwrap(), 0);
    }
}

#[tokio::test]
async fn a_move_before_the_lease_is_confirmed_is_reported_as_one() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.lose_answers(1);
    assert!(try_claim(&store, &core, "s", None).await.is_err());
    // The caller follows a `moved` and claims again at the new home.
    *core.no_heartbeat.lock().unwrap() = Some(refusal("moved"));
    let e = try_claim(&store, &core, "s", None).await;
    assert_eq!(e, Err(ClaimError::Api(refusal("moved"))));
    assert!(open_pickups(&store).is_empty());
    *core.no_heartbeat.lock().unwrap() = None;
    assert_eq!(try_claim(&store, &core, "s", None).await, Ok(1));
    let ids = core.sent();
    assert!(ids.iter().all(|c| c.0 == ids[0].0), "{ids:?}");
}

#[tokio::test]
async fn a_claim_whose_loss_was_read_before_it_was_recorded_is_not_held() {
    let store = Store::open_in_memory().unwrap();
    let mut core = Core::new();
    core.overtaken = Some(store.clone());
    let e = try_claim(&store, &core, "s", Some(1_000))
        .await
        .expect_err("a lease that ended was reported as held");
    assert!(e.to_string().contains("expired"), "{e}");
    let pickups = store.pickups_for_card(BOARD_ID, CARD).unwrap();
    assert_eq!(pickups.len(), 1);
    assert_eq!(
        pickups[0].released_at,
        Some(core.f.lock().unwrap().host.now),
        "released at the expiry's board time"
    );
}

#[tokio::test]
async fn a_claim_refused_before_it_was_stored_is_not_checked_as_an_old_one() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.f
        .lock()
        .unwrap()
        .host
        .rate_limited
        .insert(BOB.into(), 5_000);
    let e = try_claim(&store, &core, "s", Some(3_600_000)).await;
    assert!(
        matches!(&e, Err(ClaimError::Api(ApiError::Refused(r))) if r.code == "rate_limited"),
        "{e:?}"
    );
    core.f.lock().unwrap().host.rate_limited.clear();
    // Nothing was committed, so the retry may ask for a shorter lease, and
    // its receipt is a new one.
    assert_eq!(try_claim(&store, &core, "s", Some(60_000)).await, Ok(1));
    let sent = core.sent();
    assert_eq!(sent[0].0, sent[1].0);
    assert_eq!(sent[1].1, Some(60_000));
    assert_eq!(*core.heartbeats.lock().unwrap(), 0);
}

#[tokio::test]
async fn a_refusal_that_says_nothing_of_an_earlier_try_keeps_its_claim() {
    // The home gives these before it looks for the message ID.
    for code in ["unauthenticated", "wrong_board", "reentrant_write"] {
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        core.lose_answers(1);
        assert!(try_claim(&store, &core, "s", Some(60_000)).await.is_err());
        *core.refuse.lock().unwrap() = Some(refusal(code));
        let e = try_claim(&store, &core, "s", None).await;
        assert_eq!(e, Err(ClaimError::Api(refusal(code))));
        // Once the home takes this machine's calls again, the same command
        // finishes the claim it committed.
        assert_eq!(try_claim(&store, &core, "s", None).await, Ok(1), "{code}");
        let sent = core.sent();
        assert!(sent.iter().all(|c| *c == sent[0]), "{code}: {sent:?}");
        assert_eq!(open_pickups(&store), ["s"]);

        // On the first try it does say that nothing was committed.
        let store = Store::open_in_memory().unwrap();
        let core = Core::new();
        *core.refuse.lock().unwrap() = Some(refusal(code));
        assert!(try_claim(&store, &core, "s", None).await.is_err());
        assert_eq!(try_claim(&store, &core, "s", Some(60_000)).await, Ok(1));
        assert_ne!(core.sent()[0].0, core.sent()[1].0, "{code}");
        assert_eq!(*core.heartbeats.lock().unwrap(), 0, "{code}");
    }
}

#[tokio::test]
async fn a_claim_the_board_can_never_take_does_not_stay_pending() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.lose_answers(1);
    // The lease is too short, but the refusal is lost.
    for _ in 0..2 {
        assert!(try_claim(&store, &core, "s", Some(5)).await.is_err());
    }
    assert_eq!(try_claim(&store, &core, "s", Some(60_000)).await, Ok(1));
    let ids = core.sent();
    assert_eq!(ids[0].0, ids[1].0);
    assert_ne!(ids[1].0, ids[2].0);
}

#[tokio::test]
async fn a_conflict_keeps_the_claim_and_asks_for_its_first_lease() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    core.lose_answers(1);
    let first = request("s", Some(60_000));
    assert!(claim(&store, &core, &first, &test_key()).await.is_err());
    // The stored lease is not the one the board has, as after an update from
    // a version that did not store it.
    store.pending_claim_conflicted(&first).unwrap();
    let e = try_claim(&store, &core, "s", None).await.unwrap_err();
    assert_eq!(e, ClaimError::OtherLease);
    assert!(e.to_string().contains("original --lease-ms"), "{e}");
    assert_eq!(try_claim(&store, &core, "s", Some(60_000)).await, Ok(1));
    assert_eq!(open_pickups(&store), ["s"]);
}

/// Commit a message to `to`; its receipt.
fn message(core: &Core, id: &str, to: &str) -> Receipt {
    let e = core_board::env(id, to, "message", "", r#"{"text":"x"}"#);
    let mut f = core.f.lock().unwrap();
    f.host.allow(LEAD, to, "message");
    answer(&f.send(LEAD, &e)).unwrap()
}

fn ack(core: &Core, through: i64) {
    let mut f = core.f.lock().unwrap();
    let f = &mut *f;
    let page = f.board.inbox(&mut f.host, BOB, None).unwrap();
    f.board.ack(&mut f.host, BOB, &page.epoch, through).unwrap();
}

#[tokio::test]
async fn a_restored_board_whose_new_receipts_miss_the_ones_seen_is_noticed() {
    // As the home's backup has it: one message to the agent.
    let backup = || {
        let core = Core::new();
        message(&core, "b0", BOB);
        core
    };
    let store = Store::open_in_memory().unwrap();
    let first = backup();
    for i in 1..5 {
        for n in 0..3 {
            message(&first, &format!("c{i}{n}"), CAROL);
        }
        message(&first, &format!("b{i}"), BOB);
        // A board in order passes however it is read: again, with new
        // deliveries, and from a cursor that moved.
        read_inbox(&store, &first).await;
        if i == 2 {
            ack(&first, 2);
        }
        assert!(read_inbox(&store, &first).await.is_empty());
    }
    assert_eq!(
        store.dispatched(BOARD_ID, BOB).unwrap().unwrap().dseq,
        5,
        "all handed on"
    );

    // The restored home signs another delivery 2, at a seq that is neither
    // one this machine saw nor next to one.
    let restored = backup();
    for i in 0..5 {
        message(&restored, &format!("new-c{i}"), CAROL);
    }
    assert_eq!(message(&restored, "new-b", BOB).seq, 8);
    let sync = |rec: Recorder| {
        let (store, restored) = (&store, &restored);
        async move {
            let r = sync(store, restored, &rec, BOARD_ID, &test_key(), BOB, "h").await;
            (r, rec.dseqs())
        }
    };
    let (r, handed_on) = sync(Recorder::default()).await;
    match r {
        Err(SyncError::Receipt(bad)) => assert_eq!((bad.check, bad.dseq), (Check::Seq, 2)),
        other => panic!("nobody hears of new-b: {other:?}"),
    }
    assert!(handed_on.is_empty());

    // The operator's way out hands the agent what the board has.
    store.forget_receipts(BOARD_ID).unwrap();
    let (r, handed_on) = sync(Recorder::default()).await;
    assert!(r.is_ok(), "{r:?}");
    assert_eq!(handed_on, [1, 2]);
}

#[tokio::test]
async fn a_claim_sent_again_after_its_pickup_was_released_is_not_held() {
    let store = Store::open_in_memory().unwrap();
    let core = Core::new();
    let c = request("s", None);
    let (_, p) = claim(&store, &core, &c, &test_key()).await.unwrap();
    // The board answers with the same receipt, which says nothing of the lease.
    assert!(claim(&store, &core, &c, &test_key()).await.is_ok());
    store
        .release(BOARD_ID, CARD, p.lease_epoch, p.claimed_at + 1)
        .unwrap();
    let e = claim(&store, &core, &c, &test_key()).await.unwrap_err();
    assert!(matches!(e, ClaimError::Lost(_)), "{e}");
    let sent = core.sent();
    assert!(sent.iter().all(|s| s.0 == sent[0].0), "{sent:?}");
}
