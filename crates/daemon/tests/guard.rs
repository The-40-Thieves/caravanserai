//! The git pre-push fencing guard (THE-1928).

mod common;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use caravanserai_daemon::api::{ApiError, Refusal};
use caravanserai_daemon::guard::{
    Binding, Bindings, MIN_RETRY, Update, confirm, heartbeat_envelope, held_pickup, held_until,
    lapsed, parse_updates, plan, refusal,
};
use caravanserai_daemon::store::{Pickup, Store};
use common::{B, FakeBoard, HeartbeatCall, board_key, h, other_prev, sign_receipt, test_key};
use serde_json::{Value, json};

const SHA: &str = "1111111111111111111111111111111111111111";
const ZERO: &str = "0000000000000000000000000000000000000000";
const WAIT: Duration = Duration::from_millis(200);

fn update(local: &str, local_sha: &str, remote: &str) -> Update {
    Update {
        local_ref: local.into(),
        local_sha: local_sha.into(),
        remote_ref: remote.into(),
        remote_sha: SHA.into(),
    }
}

struct Fixed(HashMap<String, Result<Option<Binding>, String>>);

impl Bindings for Fixed {
    fn binding(&self, branch: &str) -> Result<Option<Binding>, String> {
        self.0.get(branch).cloned().unwrap_or(Ok(None))
    }
}

fn bound(card: &str) -> Result<Option<Binding>, String> {
    Ok(Some(Binding {
        board: B.into(),
        card: card.into(),
    }))
}

fn pickup(card: &str, lease_epoch: i64, seq: i64) -> Pickup {
    Pickup {
        board: B.into(),
        card: card.into(),
        agent: "codex@cave".into(),
        session: "sess-a".into(),
        lease_epoch,
        seq,
        claimed_at: 100 + seq,
        released_at: None,
    }
}

/// A receipt for the heartbeat in `call`, as the home would sign it, for
/// `p`'s card at `epoch`, signed by the board key of `seed`.
fn heartbeat_receipt(p: &Pickup, call: &HeartbeatCall, epoch: i64, seed: u8) -> Value {
    let (k, key) = board_key(seed);
    let envelope = heartbeat_envelope(p, &call.0, call.3);
    sign_receipt(
        &k,
        &json!({
            "v": 1, "board": B, "seq": 41, "sender": p.agent, "message_id": call.0,
            "envelope": h(&envelope), "prev": other_prev(),
            "card": { "id": p.card, "generation": 3, "lease_epoch": epoch },
            "committed_at": 1_797_035_468_174_i64, "key": key
        }),
    )
}

fn board_replying(
    f: impl Fn(&HeartbeatCall) -> Result<Value, ApiError> + Send + Sync + 'static,
) -> Arc<FakeBoard> {
    let b = Arc::new(FakeBoard::default());
    *b.heartbeat_reply.lock().unwrap() = Some(Arc::new(f));
    b
}

fn refused(code: &str) -> ApiError {
    ApiError::Refused(Refusal {
        code: code.into(),
        message: "no".into(),
        details: None,
    })
}

#[test]
fn hook_lines_are_read_and_branches_found() {
    let stdin = format!(
        "refs/heads/feat {SHA} refs/heads/feat {ZERO}\n\
         (delete) {ZERO} refs/heads/old {SHA}\n\
         refs/tags/v1 {SHA} refs/tags/v1 {ZERO}\n\n"
    );
    let updates = parse_updates(&stdin).unwrap();
    assert_eq!(updates.len(), 3);
    assert_eq!(updates[0].branches(), ["feat"]);
    assert!(updates[1].is_delete());
    assert_eq!(updates[1].branches(), ["old"]);
    assert_eq!(updates[2].target(), None);
    assert!(updates[2].branches().is_empty());
    assert!(parse_updates("refs/heads/feat only-two").is_err());
    assert_eq!(parse_updates("").unwrap(), vec![]);
}

#[test]
fn the_plan_checks_each_bound_card_once() {
    let bindings = Fixed(HashMap::from([
        ("a".to_owned(), bound("THE-2")),
        ("b".to_owned(), bound("THE-1")),
        ("c".to_owned(), bound("THE-2")),
    ]));
    let updates = [
        update("refs/heads/a", SHA, "refs/heads/a"),
        update("refs/heads/b", SHA, "refs/heads/b"),
        update("refs/heads/c", SHA, "refs/heads/c"),
        update("refs/heads/free", SHA, "refs/heads/free"),
        update("refs/tags/v1", SHA, "refs/tags/v1"),
    ];
    let cards: Vec<String> = plan(&updates, &bindings, false)
        .unwrap()
        .into_iter()
        .map(|b| b.card)
        .collect();
    assert_eq!(cards, ["THE-1", "THE-2"]);
}

#[test]
fn an_unbound_branch_is_refused_only_when_cards_are_required() {
    let bindings = Fixed(HashMap::new());
    let updates = [
        update("refs/heads/free", SHA, "refs/heads/free"),
        update("refs/tags/v1", SHA, "refs/tags/v1"),
    ];
    assert_eq!(plan(&updates, &bindings, false).unwrap(), vec![]);
    let e = plan(&updates, &bindings, true).unwrap_err();
    assert!(e.contains("branch free is not tied to a card"), "{e}");
    // Tags are not branches, so even required they pass.
    let tags = [update("refs/tags/v1", SHA, "refs/tags/v1")];
    assert_eq!(plan(&tags, &bindings, true).unwrap(), vec![]);
}

#[test]
fn a_binding_that_cannot_be_read_refuses_the_push() {
    let bindings = Fixed(HashMap::from([(
        "a".to_owned(),
        Err("no board for card THE-1".to_owned()),
    )]));
    let updates = [update("refs/heads/a", SHA, "refs/heads/a")];
    assert!(plan(&updates, &bindings, false).is_err());
}

#[test]
fn a_delete_is_checked_against_the_deleted_branch() {
    let bindings = Fixed(HashMap::from([("old".to_owned(), bound("THE-1"))]));
    let updates = [update("(delete)", ZERO, "refs/heads/old")];
    assert_eq!(plan(&updates, &bindings, false).unwrap().len(), 1);
}

#[test]
fn the_newest_unreleased_pickup_is_the_one_checked() {
    let s = Store::open_in_memory().unwrap();
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    let e = held_pickup(&s, &b).unwrap_err();
    assert!(e.contains("never claimed"), "{e}");

    s.record_pickup(&pickup("THE-1", 1, 10)).unwrap();
    s.record_pickup(&pickup("THE-1", 2, 20)).unwrap();
    assert_eq!(held_pickup(&s, &b).unwrap().lease_epoch, 2);

    s.release(B, "THE-1", 2, 500).unwrap();
    let e = held_pickup(&s, &b).unwrap_err();
    assert!(e.contains("released"), "{e}");
}

#[tokio::test]
async fn a_held_lease_passes_with_a_receipt_for_the_heartbeat() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 3, 7)));
    let receipt = confirm(board.as_ref(), &test_key(), &p, Some(60_000), WAIT)
        .await
        .unwrap();
    assert_eq!(receipt.card.unwrap().lease_epoch, 3);
    let calls = board.heartbeats.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    let (id, card, epoch, lease_ms) = &calls[0];
    assert!(id.starts_with("pre-push."), "{id}");
    assert_eq!(
        (card.as_str(), *epoch, *lease_ms),
        ("THE-1", 3, Some(60_000))
    );
}

#[tokio::test]
async fn a_lost_lease_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    for code in ["stale_lease", "not_holder"] {
        let board = board_replying(move |_| Err(refused(code)));
        let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
            .await
            .unwrap_err();
        assert!(matches!(&e, ApiError::Refused(r) if r.code == code));
        let text = refusal(&b, &e);
        assert!(text.contains("no longer held"), "{text}");
    }
}

#[tokio::test]
async fn an_unreachable_home_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    let board = board_replying(|_| Err(ApiError::Transport("connection refused".into())));
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    let text = refusal(&b, &e);
    assert!(text.contains("cannot reach the home"), "{text}");
}

#[tokio::test]
async fn a_receipt_signed_by_another_key_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 3, 8)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("does not verify")),
        "{e}"
    );
}

#[tokio::test]
async fn a_receipt_for_another_heartbeat_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    // A good signature over a receipt for some earlier heartbeat.
    let pc = p.clone();
    let board = board_replying(move |call| {
        let mut other = call.clone();
        other.0 = "pre-push.EARLIER".into();
        Ok(heartbeat_receipt(&pc, &other, 3, 7))
    });
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("not for the heartbeat")),
        "{e}"
    );
}

#[tokio::test]
async fn a_receipt_at_another_epoch_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let board = board_replying(move |call| Ok(heartbeat_receipt(&pc, call, 4, 7)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    assert!(
        matches!(&e, ApiError::Protocol(m) if m.contains("lease epoch 3")),
        "{e}"
    );
}

fn rate_limited(after_ms: u64) -> ApiError {
    ApiError::Refused(Refusal {
        code: "rate_limited".into(),
        message: "too soon".into(),
        details: Some(json!({ "retry_after_ms": after_ms, "limit": "heartbeat" })),
    })
}

#[tokio::test]
async fn a_rate_limited_check_waits_and_asks_again() {
    let p = pickup("THE-1", 3, 10);
    let pc = p.clone();
    let tries = AtomicUsize::new(0);
    let board = board_replying(move |call| {
        if tries.fetch_add(1, Ordering::SeqCst) == 0 {
            Err(rate_limited(50))
        } else {
            Ok(heartbeat_receipt(&pc, call, 3, 7))
        }
    });
    confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap();
    let calls = board.heartbeats.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    // Each try is its own envelope.
    assert_ne!(calls[0].0, calls[1].0);
}

#[tokio::test]
async fn a_rate_limit_longer_than_the_wait_refuses_the_push() {
    let p = pickup("THE-1", 3, 10);
    let board = board_replying(|_| Err(rate_limited(30_000)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    assert!(matches!(&e, ApiError::Refused(r) if r.code == "rate_limited"));
    assert_eq!(board.heartbeats.lock().unwrap().len(), 1);
    let b = Binding {
        board: B.into(),
        card: "THE-1".into(),
    };
    assert!(refusal(&b, &e).contains("push again shortly"));
}

#[test]
fn a_push_is_checked_against_the_branch_it_writes_whatever_the_source() {
    let bindings = Fixed(HashMap::from([("feat".to_owned(), bound("THE-1"))]));
    // `git push origin HEAD:feat`, a tag pushed into a branch, and an
    // unbound local branch pushed into a bound one.
    for source in ["HEAD", "refs/tags/v1", "refs/heads/scratch", "main~2"] {
        let updates = [update(source, SHA, "refs/heads/feat")];
        let cards = plan(&updates, &bindings, false).unwrap();
        assert_eq!(cards.len(), 1, "{source}");
        assert_eq!(cards[0].card, "THE-1");
    }
}

#[test]
fn a_bound_local_branch_pushed_elsewhere_is_checked_too() {
    let bindings = Fixed(HashMap::from([("scratch".to_owned(), bound("THE-1"))]));
    let updates = [update("refs/heads/scratch", SHA, "refs/heads/feature-x")];
    assert_eq!(plan(&updates, &bindings, true).unwrap().len(), 1);
}

#[test]
fn required_cards_apply_to_symbolic_sources() {
    let bindings = Fixed(HashMap::new());
    let updates = [update("HEAD", SHA, "refs/heads/feat")];
    let e = plan(&updates, &bindings, true).unwrap_err();
    assert!(e.contains("branch feat is not tied to a card"), "{e}");
}

#[tokio::test]
async fn a_zero_retry_after_still_uses_up_the_wait() {
    let p = pickup("THE-1", 3, 10);
    let board = board_replying(|_| Err(rate_limited(0)));
    let e = confirm(board.as_ref(), &test_key(), &p, None, WAIT)
        .await
        .unwrap_err();
    assert!(matches!(&e, ApiError::Refused(r) if r.code == "rate_limited"));
    // One try, then one more per MIN_RETRY that fits in WAIT.
    let most = 1 + (WAIT.as_millis() / MIN_RETRY.as_millis()) as usize;
    assert_eq!(board.heartbeats.lock().unwrap().len(), most);
}

#[test]
fn a_lease_confirmed_earlier_lapses_after_its_length() {
    let start = Instant::now();
    let b = |card: &str| Binding {
        board: B.into(),
        card: card.into(),
    };
    let confirmed = [
        (b("THE-1"), held_until(start, Some(20_000))),
        (b("THE-2"), held_until(start, None)),
    ];
    assert!(lapsed(&confirmed, start + Duration::from_secs(19)).is_empty());
    let gone = lapsed(&confirmed, start + Duration::from_secs(31));
    assert_eq!(gone, [&confirmed[0].0]);
    assert_eq!(
        lapsed(&confirmed, start + Duration::from_secs(300)).len(),
        2
    );
}
