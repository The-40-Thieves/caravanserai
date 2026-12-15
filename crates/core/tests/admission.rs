//! What the core hands admission policy (section 7 step 5): the facts the
//! threat model's limits need (design/0002-threat-model.md section 6).

mod common;

use caravanserai_core::Admission;
use common::*;

const A: &str = "alice";
const B: &str = "bob";

fn board() -> Fixture {
    let mut f = Fixture::new();
    for (s, r) in [(A, B), (B, A)] {
        f.host.allow(s, r, "message");
    }
    f.host.allow(A, B, "assign");
    for a in [A, B] {
        for k in [
            "card.create",
            "card.claim",
            "card.heartbeat",
            "card.transition",
        ] {
            f.host.allow(a, "@board", k);
        }
    }
    f
}

fn last(f: &Fixture) -> Admission {
    f.host
        .admitted
        .last()
        .cloned()
        .expect("an admission request")
}

fn stored_total(f: &mut Fixture) -> i64 {
    f.query_one("SELECT COALESCE(SUM(length(CAST(envelope AS BLOB))), 0) FROM messages")[0]
        .int()
        .unwrap()
}

#[test]
fn an_agent_send_carries_its_size_the_board_total_and_the_recipients_backlog() {
    let mut f = board();
    let first = env("m1", B, "message", "", r#"{"text":"hi"}"#);
    f.send(A, &first).receipt();
    let a = last(&f);
    assert_eq!(
        (a.board.as_str(), a.sender.as_str(), a.kind.as_str()),
        (BOARD_ID, A, "message")
    );
    assert_eq!(a.recipient, B);
    assert_eq!(a.card, None);
    assert_eq!(a.waiting, Some(0));
    assert_eq!(a.stored_bytes, 0);
    assert_eq!(a.lease_ms, None);
    assert!(!a.finishing);
    let size = stored_total(&mut f);
    assert_eq!(a.bytes, size);

    f.send(A, &env("m2", B, "message", "", "{}")).receipt();
    let a = last(&f);
    assert_eq!(a.waiting, Some(1));
    assert_eq!(a.stored_bytes, size);

    // Once bob acknowledges, nothing is waiting for him.
    let inbox = f.board.inbox(&mut f.host, B, None).unwrap();
    let through = inbox.items.last().unwrap().dseq;
    tx(&mut f.host, |h| f.board.ack(h, B, &inbox.epoch, through)).unwrap();
    f.send(A, &env("m3", B, "message", "", "{}")).receipt();
    assert_eq!(last(&f).waiting, Some(0));
    assert_eq!(last(&f).stored_bytes, stored_total(&mut f) - last(&f).bytes);
}

#[test]
fn the_running_total_is_counted_again_when_missing() {
    let mut f = board();
    f.send(A, &env("m1", B, "message", "", "{}")).receipt();
    f.send(A, &env("m2", B, "message", "", "{}")).receipt();
    f.query_one("DELETE FROM board_usage RETURNING k");
    f.send(A, &env("m3", B, "message", "", "{}")).receipt();
    let a = last(&f);
    assert_eq!(a.stored_bytes, stored_total(&mut f) - a.bytes);
    // And it keeps counting from there.
    f.send(A, &env("m4", B, "message", "", "{}")).receipt();
    let a = last(&f);
    assert_eq!(a.stored_bytes, stored_total(&mut f) - a.bytes);
}

#[test]
fn opening_a_board_counts_a_missing_total() {
    let mut f = board();
    f.send(A, &env("m1", B, "message", "", "{}")).receipt();
    f.query_one("DELETE FROM board_usage RETURNING k");
    // `init` is what the hosts call on every open.
    tx(&mut f.host, |h| f.board.init(h, &[7; 16])).unwrap();
    assert_eq!(
        f.query_one("SELECT v FROM board_usage WHERE k = 'stored_bytes'")[0].int(),
        Some(stored_total(&mut f))
    );
}

#[test]
fn a_heartbeat_carries_when_its_lease_was_set_and_for_how_long() {
    let mut f = board();
    f.send(
        A,
        &card_env(
            "create-T1",
            "card.create",
            r#"{"id":"T1"}"#,
            r#"{"title":"t"}"#,
        ),
    )
    .receipt();
    assert_eq!(last(&f).card.as_deref(), Some("T1"));
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":60000}"#,
        ),
    )
    .receipt();
    let claim = last(&f);
    assert_eq!(claim.lease_ms, Some(60_000));
    assert_eq!(claim.renewed_at, None);
    let claimed_at = f.host.now;

    f.host.now += 5_000;
    f.send(
        B,
        &card_env(
            "hb1",
            "card.heartbeat",
            r#"{"id":"T1","lease_epoch":1}"#,
            "{}",
        ),
    )
    .receipt();
    let hb = last(&f);
    assert_eq!(hb.renewed_at, Some(claimed_at));
    assert_eq!(hb.held_lease_ms, Some(60_000));
    // No lease_ms in the payload: the default.
    assert_eq!(hb.lease_ms, Some(300_000));
    assert!(hb.finishing);

    // The next heartbeat sees the lease the last one set.
    f.host.now += 1_000;
    f.send(
        B,
        &card_env(
            "hb2",
            "card.heartbeat",
            r#"{"id":"T1","lease_epoch":1}"#,
            "{}",
        ),
    )
    .receipt();
    let hb = last(&f);
    assert_eq!(hb.renewed_at, Some(claimed_at + 5_000));
    assert_eq!(hb.held_lease_ms, Some(300_000));
}

#[test]
fn finishing_writes_are_marked() {
    let mut f = board();
    f.send(
        A,
        &card_env(
            "create-T1",
            "card.create",
            r#"{"id":"T1"}"#,
            r#"{"title":"t"}"#,
        ),
    )
    .receipt();
    f.send(
        B,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    f.send(
        B,
        &card_env(
            "t1",
            "card.transition",
            r#"{"id":"T1","generation":2,"lease_epoch":1}"#,
            r#"{"to":"completed"}"#,
        ),
    )
    .receipt();
    assert!(last(&f).finishing);

    // A reply to an open assign sent to the sender finishes work in flight;
    // once the assign is closed, another reply does not.
    f.send(A, &env("job", B, "assign", "", r#"{"task":"t"}"#))
        .receipt();
    assert!(!last(&f).finishing);
    f.send(B, &env("p1", A, "progress", r#""reply_to":"job""#, "{}"))
        .receipt();
    assert!(last(&f).finishing);
    f.send(
        B,
        &env(
            "r1",
            A,
            "result",
            r#""reply_to":"job""#,
            r#"{"status":"completed"}"#,
        ),
    )
    .receipt();
    assert!(last(&f).finishing);
    let _ = f.send(B, &env("p2", A, "progress", r#""reply_to":"job""#, "{}"));
    assert!(!last(&f).finishing);
}

#[test]
fn a_refusal_names_the_limit_when_the_host_does() {
    let mut f = board();
    f.host.rate_limited.insert(A.into(), 250);
    f.host.limit_name = Some("writes_per_sender".into());
    let o = f.send(A, &env("m1", B, "message", "", "{}"));
    assert_eq!(o.code(), "rate_limited");
    assert_eq!(num(&o.detail("retry_after_ms")), 250);
    assert_eq!(
        o.detail("limit"),
        caravanserai_core::jcs::Value::String("writes_per_sender".into())
    );
    // Nothing committed, so the running total did not move.
    assert_eq!(stored_total(&mut f), 0);
}
