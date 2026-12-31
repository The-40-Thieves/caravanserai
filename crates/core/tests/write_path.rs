//! The write path against spec/v1.md, item by item (section 16 numbers in brackets).

mod common;

use caravanserai_core::jcs::Value;
use caravanserai_core::{
    Approval, Board, CardQuery, Cascade, Ed25519Signer, Error, Host, Refusal, verify_chain,
};
use common::*;

const A: &str = "alice";
const B: &str = "bob";
const C: &str = "carol";

fn messaging() -> Fixture {
    let mut f = Fixture::new();
    for (s, r) in [(A, B), (B, A)] {
        f.host.allow(s, r, "message");
    }
    f.host.allow(A, B, "assign");
    f
}

fn cards() -> Fixture {
    let mut f = Fixture::new();
    for a in [A, B, C] {
        for k in [
            "card.create",
            "card.claim",
            "card.heartbeat",
            "card.transition",
            "card.link",
            "card.handoff",
        ] {
            f.host.allow(a, "@board", k);
        }
    }
    f
}

fn create(f: &mut Fixture, agent: &str, id: &str, payload: &str) -> Outcome {
    f.send(
        agent,
        &card_env(
            &format!("create-{id}"),
            "card.create",
            &format!(r#"{{"id":"{id}"}}"#),
            payload,
        ),
    )
}

fn card_state(f: &mut Fixture, id: &str) -> (String, i64, Option<String>, i64) {
    let r = f.query_one(&format!(
        "SELECT state, generation, holder, lease_epoch FROM cards WHERE id = '{id}'"
    ));
    (
        r[0].text().unwrap().to_owned(),
        r[1].int().unwrap(),
        r[2].text().map(str::to_owned),
        r[3].int().unwrap(),
    )
}

// ---------- section 2 and 4: parse and shape [1] ----------

#[test]
fn parse_refusals_in_order() {
    let mut f = messaging();
    let ok = env("m1", B, "message", "", "{}");
    assert_eq!(
        f.send(A, &ok.replace(r#""v":1"#, r#""v":2"#)).code(),
        "unsupported_version"
    );
    assert_eq!(
        f.send(A, &ok.replace(BOARD_ID, "01JF3Q2Z8X5V7W9Y0A1B2C3D4F"))
            .code(),
        "wrong_board"
    );
    assert_eq!(
        f.send(A, &env("m1", B, "message", r#""sender":"bob""#, "{}"))
            .code(),
        "sender_mismatch"
    );
    assert_eq!(
        f.send(A, &env("m1", B, "message", r#""sender":"@board""#, "{}"))
            .code(),
        "sender_mismatch"
    );
    assert_eq!(f.send("@board", &ok).code(), "unauthenticated");
    assert_eq!(f.send("not an agent", &ok).code(), "unauthenticated");

    let bad = [
        (
            env("m1", B, "message", r#""reply_to":null"#, "{}"),
            "/reply_to",
        ),
        (env("m1", B, "message", r#""extra":1"#, "{}"), "/extra"),
        (env("board.x", B, "message", "", "{}"), "/message_id"),
        (
            env(
                "m1",
                B,
                "card.expire",
                r#""card":{"id":"x"}"#,
                r#"{"lease_epoch":1}"#,
            ),
            "/kind",
        ),
        (env("m1", "@board", "message", "", "{}"), "/recipient"),
        (
            card_env("m1", "card.claim", r#"{"id":"x"}"#, "{}").replace("@board", B),
            "/recipient",
        ),
        (
            env("m1", B, "assign", r#""reply_to":"m0""#, "{}"),
            "/reply_to",
        ),
        (
            env("m1", B, "result", "", r#"{"status":"done"}"#),
            "/payload/status",
        ),
        (
            env(
                "m1",
                B,
                "message",
                r#""card":{"id":"x","generation":1}"#,
                "{}",
            ),
            "/card/generation",
        ),
        (env("m1", B, "nope", "", "{}"), "/kind"),
        (
            card_env("m1", "card.claim", r#"{"id":"x"}"#, "{}"),
            "/card/generation",
        ),
        (
            card_env(
                "m1",
                "card.claim",
                r#"{"id":"x","generation":1,"lease_epoch":0}"#,
                "{}",
            ),
            "/card/lease_epoch",
        ),
        (
            card_env(
                "m1",
                "card.heartbeat",
                r#"{"id":"x","lease_epoch":1}"#,
                r#"{"lease_ms":999}"#,
            ),
            "/payload/lease_ms",
        ),
        (
            card_env(
                "m1",
                "card.transition",
                r#"{"id":"x","generation":1}"#,
                r#"{"to":"input-required"}"#,
            ),
            "/payload/awaiting",
        ),
        (
            card_env(
                "m1",
                "card.transition",
                r#"{"id":"x","generation":1}"#,
                r#"{"to":"working","awaiting":"input"}"#,
            ),
            "/payload/awaiting",
        ),
        (
            card_env("m1", "card.create", r#"{"id":"x"}"#, r#"{"title":""}"#),
            "/payload/title",
        ),
        (
            card_env(
                "m1",
                "card.create",
                r#"{"id":"x"}"#,
                r#"{"title":"t","extra":1}"#,
            ),
            "/payload/extra",
        ),
    ];
    for (e, path) in bad {
        let o = f.send(A, &e);
        assert_eq!(o.code(), "bad_envelope", "{e}");
        assert_eq!(o.detail("path"), Value::String(path.into()), "{e}");
    }
    assert!(
        f.receipts.is_empty(),
        "refusals consume no sequence numbers"
    );
}

#[test]
fn not_plain_json_and_too_large() {
    let mut f = messaging();
    // Parsed values (the MCP path) are still checked for the integer range.
    let o = f.send(A, &env("m1", B, "message", "", r#"{"n":1e300}"#));
    assert_eq!(o.code(), "not_plain_json");
    assert_eq!(
        o.detail("reason"),
        Value::String("integer_out_of_range".into())
    );
    let big = "x".repeat(262_144);
    assert_eq!(
        f.send(
            A,
            &env("m1", B, "message", "", &format!(r#"{{"t":"{big}"}}"#))
        )
        .code(),
        "too_large"
    );
}

// ---------- section 5.4 and 7 step 6: edges [2] [3] ----------

#[test]
fn edges_are_direct_or_implied_only() {
    let mut f = messaging();
    f.host.allow(B, C, "message");
    // Reachable through bob, but no direct edge.
    assert_eq!(
        f.send(A, &env("m1", C, "message", "", "{}")).code(),
        "no_edge"
    );
    f.send(A, &env("m2", B, "message", "", "{}")).receipt();

    // assign implies progress and result back, and cancel forward.
    f.send(A, &env("job", B, "assign", "", r#"{"task":"t"}"#))
        .receipt();
    f.send(B, &env("p1", A, "progress", r#""reply_to":"job""#, "{}"))
        .receipt();
    f.send(A, &env("c1", B, "cancel", "", r#"{"target":"job"}"#))
        .receipt();
    f.send(
        B,
        &env(
            "r1",
            A,
            "result",
            r#""reply_to":"job""#,
            r#"{"status":"canceled"}"#,
        ),
    )
    .receipt();
    // No assign edge from bob to alice, so no implied progress from alice.
    assert_eq!(
        f.send(A, &env("p2", B, "progress", r#""reply_to":"x""#, "{}"))
            .code(),
        "no_edge"
    );
}

#[test]
fn naming_another_agent_needs_card_notify() {
    let mut f = cards();
    let o = create(&mut f, A, "T1", r#"{"title":"t","owner":"bob"}"#);
    assert_eq!(o.code(), "no_edge");
    assert_eq!(o.detail("agent"), Value::String(B.into()));
    f.host.allow(A, B, "card.notify");
    create(&mut f, A, "T1", r#"{"title":"t","owner":"bob"}"#).receipt();
    // Naming yourself needs nothing.
    create(&mut f, A, "T2", r#"{"title":"t","owner":"alice"}"#).receipt();
    // Handoff names the new owner.
    let o = f.send(
        B,
        &card_env(
            "h1",
            "card.handoff",
            r#"{"id":"T1","generation":1}"#,
            r#"{"to":"carol"}"#,
        ),
    );
    assert_eq!(o.code(), "no_edge");
    f.host.allow(B, C, "card.notify");
    f.send(
        B,
        &card_env(
            "h1",
            "card.handoff",
            r#"{"id":"T1","generation":1}"#,
            r#"{"to":"carol"}"#,
        ),
    )
    .receipt();
}

// ---------- step 4: idempotency [4] [5] [6] ----------

#[test]
fn duplicates_return_the_stored_receipt_byte_for_byte() {
    let mut f = messaging();
    let e = env("m1", B, "message", "", r#"{"text":"hi"}"#);
    let first = f.send(A, &e).receipt().to_owned();
    // Same value, different bytes on the wire (member order, whitespace, explicit sender).
    let again = format!(
        r#" {{ "payload" : {{ "text":"hi" }}, "sender":"alice", "recipient":"bob", "kind":"message", "message_id":"m1", "board":"{BOARD_ID}", "v":1.0 }} "#
    );
    match f.send(A, &again) {
        Outcome::Duplicate(r) => assert_eq!(r, first),
        o => panic!("{o:?}"),
    }
    // Revoked edge, rate limit: still the original receipt.
    f.host.revoke(A, B, "message");
    f.host.rate_limited.insert(A.into(), 5_000);
    assert_eq!(f.send(A, &e).receipt(), first);
    // New envelopes are refused.
    let o = f.send(A, &env("m2", B, "message", "", "{}"));
    assert_eq!(o.code(), "rate_limited");
    assert_eq!(num(&o.detail("retry_after_ms")), 5_000);
    f.host.rate_limited.clear();
    assert_eq!(
        f.send(A, &env("m2", B, "message", "", "{}")).code(),
        "no_edge"
    );
    assert_eq!(f.receipts.len(), 1);
}

#[test]
fn same_message_id_different_bytes_is_conflict() {
    let mut f = messaging();
    f.send(A, &env("m1", B, "message", "", r#"{"text":"hi"}"#))
        .receipt();
    let o = f.send(A, &env("m1", B, "message", "", r#"{"text":"bye"}"#));
    assert_eq!(o.code(), "conflict");
    assert!(text(&o.detail("stored")).starts_with("sha256:"));
    // Another sender may reuse the ID.
    f.send(B, &env("m1", A, "message", "", "{}")).receipt();
}

#[test]
fn tool_built_envelope_and_send_are_the_same_envelope() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    // What the claim tool builds, and the same envelope sent through send with sender filled in.
    let tool = card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}");
    let first = f.send(A, &tool).receipt().to_owned();
    let via_send = card_env("c1", "card.claim", r#"{"generation":1,"id":"T1"}"#, "{}")
        .replace(r#""v":1"#, r#""v":1,"sender":"alice""#);
    assert_eq!(f.send(A, &via_send).receipt(), first);
}

// ---------- reentrancy [7] ----------

struct Nested<'a> {
    inner: TestHost,
    board: &'a Board<Ed25519Signer>,
    seen: Option<Error>,
}

impl caravanserai_core::Host for Nested<'_> {
    fn sql(
        &mut self,
        s: &str,
        p: &[caravanserai_core::Sql],
    ) -> Result<Vec<Vec<caravanserai_core::Sql>>, caravanserai_core::HostError> {
        self.inner.sql(s, p)
    }
    fn now(&mut self) -> i64 {
        self.inner.now()
    }
    fn edge(&mut self, _: &str, _: &str, _: &str) -> bool {
        // A host that calls back into the board in the middle of a write.
        let mut other = TestHost::new();
        let e = parse(&env("x", B, "message", "", "{}"));
        self.seen = self.board.send(&mut other, A, &e).err();
        true
    }
    fn admit(
        &mut self,
        _: &caravanserai_core::Admission,
    ) -> Result<(), caravanserai_core::Limited> {
        Ok(())
    }
    fn approve(&mut self, _: &Value) -> Approval {
        Approval::Allow
    }
}

#[test]
fn reentrant_write_is_refused() {
    let f = Fixture::new();
    let mut nested = Nested {
        inner: f.host,
        board: &f.board,
        seen: None,
    };
    let e = parse(&env("m1", B, "message", "", "{}"));
    f.board.send(&mut nested, A, &e).unwrap();
    match nested.seen {
        Some(Error::Refused(Refusal {
            code: "reentrant_write",
            ..
        })) => {}
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_write_to_another_board_may_nest() {
    let f = Fixture::new();
    let other = Board::new(
        "01JF3Q2Z8X5V7W9Y0A1B2C3D4F",
        Ed25519Signer::from_seed(&[8; 32]),
    )
    .unwrap();
    let mut nested = Nested {
        inner: f.host,
        board: &other,
        seen: None,
    };
    let e = parse(&env("m1", B, "message", "", "{}"));
    f.board.send(&mut nested, A, &e).unwrap();
    // The nested write reached the other board's write path (its store is
    // empty, so it fails there), instead of being refused as reentrant.
    match nested.seen {
        Some(Error::Refused(Refusal {
            code: "reentrant_write",
            ..
        })) => panic!("a different board was refused as reentrant"),
        Some(_) => {}
        None => panic!("the nested write did not run"),
    }
}

/// A host whose card row moves between the core's read and its write.
struct Racing {
    inner: TestHost,
    /// The statement prefix to race against.
    on: &'static str,
    /// Run just before that statement: another writer's change.
    race: &'static str,
}

impl caravanserai_core::Host for Racing {
    fn sql(
        &mut self,
        s: &str,
        p: &[caravanserai_core::Sql],
    ) -> Result<Vec<Vec<caravanserai_core::Sql>>, caravanserai_core::HostError> {
        if s.starts_with(self.on) {
            self.inner.sql(self.race, &[])?;
        }
        self.inner.sql(s, p)
    }
    fn now(&mut self) -> i64 {
        self.inner.now()
    }
    fn edge(&mut self, s: &str, r: &str, a: &str) -> bool {
        self.inner.edge(s, r, a)
    }
    fn admit(
        &mut self,
        a: &caravanserai_core::Admission,
    ) -> Result<(), caravanserai_core::Limited> {
        self.inner.admit(a)
    }
    fn approve(&mut self, v: &Value) -> Approval {
        self.inner.approve(v)
    }
}

#[test]
fn a_card_that_moved_underneath_is_not_overwritten() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    let mut racing = Racing {
        inner: f.host,
        on: "UPDATE cards SET state",
        race: "UPDATE cards SET generation = generation + 1",
    };
    let e = parse(&card_env(
        "c1",
        "card.claim",
        r#"{"id":"T1","generation":1}"#,
        "{}",
    ));
    match f.board.send(&mut racing, B, &e) {
        Err(Error::Host(h)) => assert!(h.0.contains("changed underneath"), "{h:?}"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_heartbeat_does_not_overwrite_a_newer_lease() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    // A heartbeat keeps the generation; another writer extends the lease
    // in between. The older expiry must not win.
    let mut racing = Racing {
        inner: f.host,
        on: "UPDATE cards SET state",
        race: "UPDATE cards SET lease_expires_at = lease_expires_at + 1",
    };
    let e = parse(&card_env(
        "hb",
        "card.heartbeat",
        r#"{"id":"T1","lease_epoch":1}"#,
        "{}",
    ));
    match f.board.send(&mut racing, B, &e) {
        Err(Error::Host(h)) => assert!(h.0.contains("changed underneath"), "{h:?}"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_input_required_card_with_a_passed_lease_is_ready_and_claimable() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    f.send(
        B,
        &card_env(
            "t1",
            "card.transition",
            r#"{"id":"T1","generation":2,"lease_epoch":1}"#,
            r#"{"to":"input-required","awaiting":"input"}"#,
        ),
    )
    .receipt();
    f.host.now += 1_000;
    // Listed with the generation it will have once the expiry commits...
    let ready = f.board.ready(&mut f.host, C, None).unwrap();
    assert_eq!((ready[0].id.as_str(), ready[0].generation), ("T1", 4));
    // ...and a claim built from that succeeds: expire-first moves it to
    // submitted before the readiness check.
    f.send(
        C,
        &card_env("c2", "card.claim", r#"{"id":"T1","generation":4}"#, "{}"),
    )
    .receipt();
}

#[test]
fn an_ack_never_moves_the_cursor_back() {
    let mut f = messaging();
    for i in 1..=3 {
        f.send(A, &env(&format!("m{i}"), B, "message", "", "{}"))
            .receipt();
    }
    let inbox = f.board.inbox(&mut f.host, B, None).unwrap();
    let epoch = inbox.epoch.clone();
    let first = inbox.items[0].dseq;
    let last = inbox.items[2].dseq;
    // Another ack to the last delivery lands between this ack's check and
    // its write.
    let mut racing = Racing {
        inner: f.host,
        on: "INSERT INTO cursors",
        race: "INSERT INTO cursors (agent, cursor) VALUES ('bob', 3) \
               ON CONFLICT (agent) DO UPDATE SET cursor = 3",
    };
    assert_eq!(last, 3);
    match f.board.ack(&mut racing, B, &epoch, first) {
        Err(Error::Refused(r)) => {
            assert_eq!(r.code, "bad_request");
            assert!(r.message.contains("another ack"), "{}", r.message);
        }
        other => panic!("{other:?}"),
    }
    let cursor = racing
        .inner
        .sql("SELECT cursor FROM cursors WHERE agent = 'bob'", &[])
        .unwrap();
    assert_eq!(cursor[0][0].int(), Some(3));
}

// ---------- section 5.1 and 5.3: replies [8] ----------

#[test]
fn every_invalid_reply_reason() {
    let mut f = messaging();
    f.host.allow(C, A, "result");
    f.host.allow(B, A, "result");
    f.send(A, &env("job", B, "assign", "", "{}")).receipt();
    f.send(A, &env("note", B, "message", "", "{}")).receipt();

    let reason = |o: &Outcome| text(&o.detail("reason")).to_owned();
    let r = |id: &str, reply_to: &str| {
        env(
            id,
            A,
            "result",
            &format!(r#""reply_to":"{reply_to}""#),
            r#"{"status":"completed"}"#,
        )
    };
    assert_eq!(
        reason(&f.send(B, &env("r0", A, "result", "", r#"{"status":"completed"}"#))),
        "missing"
    );
    assert_eq!(reason(&f.send(B, &r("r1", "nope"))), "not_found");
    assert_eq!(reason(&f.send(C, &r("r1", "job"))), "not_addressed");
    assert_eq!(reason(&f.send(B, &r("r1", "note"))), "kind_mismatch");
    f.send(B, &r("r1", "job")).receipt();
    assert_eq!(reason(&f.send(B, &r("r2", "job"))), "closed");
    let p = env("p1", A, "progress", r#""reply_to":"job""#, "{}");
    assert_eq!(reason(&f.send(B, &p)), "closed");

    // A plain message reply only needs to exist and be addressed to the sender.
    f.send(B, &env("m9", A, "message", r#""reply_to":"note""#, "{}"))
        .receipt();
    assert_eq!(
        reason(&f.send(B, &env("m10", A, "message", r#""reply_to":"zzz""#, "{}"))),
        "not_found"
    );

    // cancel
    f.send(A, &env("job2", B, "assign", "", "{}")).receipt();
    let cancel = |id: &str, payload: &str| env(id, B, "cancel", "", payload);
    assert_eq!(reason(&f.send(A, &cancel("k0", "{}"))), "cancel_target");
    assert_eq!(
        reason(&f.send(A, &cancel("k1", r#"{"target":"nope"}"#))),
        "cancel_target"
    );
    assert_eq!(
        reason(&f.send(A, &cancel("k1", r#"{"target":"note"}"#))),
        "cancel_target"
    );
    assert_eq!(
        reason(&f.send(A, &cancel("k1", r#"{"target":"job"}"#))),
        "cancel_target",
        "job is closed"
    );
    f.send(A, &cancel("k1", r#"{"target":"job2"}"#)).receipt();
    f.send(A, &cancel("k2", r#"{"target":"job2"}"#)).receipt();
}

#[test]
fn agent_kind_card_context_must_exist() {
    let mut f = messaging();
    let o = f.send(A, &env("m1", B, "message", r#""card":{"id":"T9"}"#, "{}"));
    assert_eq!(o.code(), "unknown_card");
}

// ---------- section 6: cards ----------

#[test]
fn card_lifecycle_generations_and_receipts() {
    let mut f = cards();
    let r = parse(create(&mut f, A, "T1", r#"{"title":"build","body":{"x":1}}"#).receipt());
    assert_eq!(text(get(&r, &["card", "id"])), "T1");
    assert_eq!(num(get(&r, &["card", "generation"])), 1);
    assert_eq!(num(get(&r, &["card", "lease_epoch"])), 0);
    assert_eq!(
        create(&mut f, B, "T1", r#"{"title":"again"}"#).code(),
        "card_exists"
    );

    let r = parse(
        f.send(
            B,
            &card_env(
                "c1",
                "card.claim",
                r#"{"id":"T1","generation":1}"#,
                r#"{"lease_ms":60000}"#,
            ),
        )
        .receipt(),
    );
    assert_eq!(
        (
            num(get(&r, &["card", "generation"])),
            num(get(&r, &["card", "lease_epoch"]))
        ),
        (2, 1)
    );
    let r = parse(
        f.send(
            B,
            &card_env(
                "hb1",
                "card.heartbeat",
                r#"{"id":"T1","lease_epoch":1}"#,
                "{}",
            ),
        )
        .receipt(),
    );
    assert_eq!(
        num(get(&r, &["card", "generation"])),
        2,
        "heartbeat does not bump generation"
    );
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
    let (state, generation, holder, _) = card_state(&mut f, "T1");
    assert_eq!((state.as_str(), generation, holder), ("completed", 3, None));
    // Terminal: any card kind is illegal_transition, checked before generation.
    let o = f.send(
        A,
        &card_env(
            "h1",
            "card.handoff",
            r#"{"id":"T1","generation":1}"#,
            r#"{"to":"alice"}"#,
        ),
    );
    assert_eq!(o.code(), "illegal_transition");
    assert_eq!(
        f.send(
            A,
            &card_env("x", "card.claim", r#"{"id":"T0","generation":1}"#, "{}")
        )
        .code(),
        "unknown_card"
    );
    assert_eq!(
        f.query_one("SELECT lease_expires_at FROM cards WHERE id = 'T1'")[0],
        caravanserai_core::Sql::Null
    );
}

#[test]
fn stale_generation_stale_lease_and_reclaim() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    let o = f.send(
        B,
        &card_env("c0", "card.claim", r#"{"id":"T1","generation":5}"#, "{}"),
    );
    assert_eq!(o.code(), "stale_generation");
    assert_eq!(num(&o.detail("current")), 1);
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    let o = f.send(
        B,
        &card_env(
            "hb",
            "card.heartbeat",
            r#"{"id":"T1","lease_epoch":0}"#,
            "{}",
        ),
    );
    assert_eq!(o.code(), "stale_lease");
    assert_eq!(num(&o.detail("current")), 1);
    // The holder must send lease_epoch on transitions.
    let o = f.send(
        B,
        &card_env(
            "t0",
            "card.transition",
            r#"{"id":"T1","generation":2}"#,
            r#"{"to":"failed"}"#,
        ),
    );
    assert_eq!(o.code(), "bad_envelope");

    // The lease passes. ready shows the generation the card will have once
    // the expiry commits, so a claim built from it succeeds first time.
    f.host.now += 1_000;
    let ready = f.board.ready(&mut f.host, C, None).unwrap();
    assert_eq!((ready[0].id.as_str(), ready[0].generation), ("T1", 3));
    // The ex-holder writes as holder: the lease is expired first, then he
    // gets not_holder (role and holder come before generation).
    let o = f.send(
        B,
        &card_env(
            "t-late",
            "card.transition",
            r#"{"id":"T1","generation":2,"lease_epoch":1}"#,
            r#"{"to":"completed"}"#,
        ),
    );
    assert_eq!(o.code(), "not_holder");
    // Bob reclaims; his writes on the old epoch fail.
    f.send(
        B,
        &card_env("c2", "card.claim", r#"{"id":"T1","generation":3}"#, "{}"),
    )
    .receipt();
    let (_, _, holder, epoch) = card_state(&mut f, "T1");
    assert_eq!((holder.as_deref(), epoch), (Some(B), 2));
    let o = f.send(
        B,
        &card_env(
            "t1",
            "card.transition",
            r#"{"id":"T1","generation":4,"lease_epoch":1}"#,
            r#"{"to":"failed"}"#,
        ),
    );
    assert_eq!(o.code(), "stale_lease");
}

#[test]
fn expire_first_replay_and_stale_epoch() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    assert!(!f.expire("T1"), "lease has not passed");
    f.host.now += 1_000; // at lease_expires_at counts as passed
    let next = {
        let b = &f.board;
        b.next_expiry(&mut f.host).unwrap()
    };
    assert_eq!(next, Some((T0 + 1_000, "T1".to_owned())));
    // bob's heartbeat names the card: the board expires it first, then refuses.
    let before = f.receipts.len();
    assert_eq!(
        f.send(
            B,
            &card_env(
                "hb",
                "card.heartbeat",
                r#"{"id":"T1","lease_epoch":1}"#,
                "{}"
            )
        )
        .code(),
        "not_holder"
    );
    assert_eq!(
        f.receipts.len(),
        before + 1,
        "the expiry committed even though the heartbeat was refused"
    );
    let expire = parse(&f.receipts[before]);
    assert_eq!(text(get(&expire, &["sender"])), "@board");
    let mid = text(get(&expire, &["message_id"])).to_owned();
    assert!(
        mid.starts_with("board.expire.") && mid.ends_with(".1"),
        "{mid}"
    );
    let (state, generation, holder, _) = card_state(&mut f, "T1");
    assert_eq!((state.as_str(), generation, holder), ("submitted", 3, None));
    // Replays write nothing.
    assert!(!f.expire("T1"));
    // The stored expiry envelope has the exact section 6.6 bytes.
    let stored = f.query_one(&format!(
        "SELECT envelope FROM messages WHERE message_id = '{mid}'"
    ));
    let want = format!(
        r#"{{"board":"{BOARD_ID}","card":{{"id":"T1"}},"kind":"card.expire","message_id":"{mid}","payload":{{"lease_epoch":1}},"recipient":"@board","sender":"@board","v":1}}"#
    );
    assert_eq!(stored[0].text().unwrap(), want);
}

#[test]
fn readiness_prerequisites_and_cycles() {
    let mut f = cards();
    create(&mut f, A, "P", r#"{"title":"p"}"#).receipt();
    assert_eq!(
        create(
            &mut f,
            A,
            "Q",
            r#"{"title":"q","prerequisites":[{"card":"none","on_failure":"block"}]}"#
        )
        .code(),
        "undeclared_prerequisite"
    );
    assert_eq!(
        create(
            &mut f,
            A,
            "Q",
            r#"{"title":"q","prerequisites":[{"card":"P","on_failure":"block"},{"card":"P","on_failure":"cancel"}]}"#
        )
        .code(),
        "duplicate_prerequisite"
    );
    create(
        &mut f,
        A,
        "Q",
        r#"{"title":"q","prerequisites":[{"card":"P","on_failure":"block"}]}"#,
    )
    .receipt();
    let o = f.send(
        B,
        &card_env("cq", "card.claim", r#"{"id":"Q","generation":1}"#, "{}"),
    );
    assert_eq!(o.code(), "not_ready");
    assert_eq!(
        o.detail("blocked_by"),
        Value::Array(vec![Value::String("P".into())])
    );

    // Link: duplicate, cycle (with path), wrong role, then a valid link.
    let link = |id: &str, card: &str, g: i64, p: &str| {
        card_env(
            id,
            "card.link",
            &format!(r#"{{"id":"{card}","generation":{g}}}"#),
            &format!(r#"{{"prerequisite":"{p}"}}"#),
        )
    };
    assert_eq!(
        f.send(A, &link("l0", "Q", 1, "P")).code(),
        "duplicate_prerequisite"
    );
    let o = f.send(A, &link("l1", "P", 1, "Q"));
    assert_eq!(o.code(), "cycle");
    assert_eq!(
        o.detail("path"),
        Value::Array(["P", "Q", "P"].map(|s| Value::String(s.into())).to_vec())
    );
    assert_eq!(f.send(A, &link("l2", "P", 1, "P")).code(), "cycle");
    create(&mut f, A, "R", r#"{"title":"r"}"#).receipt();
    assert_eq!(f.send(B, &link("l3", "Q", 1, "R")).code(), "role_denied");
    f.send(A, &link("l3", "Q", 1, "R")).receipt();

    // Complete P and R: Q becomes ready.
    for (c, m) in [("P", "p"), ("R", "r")] {
        f.send(
            B,
            &card_env(
                &format!("claim-{m}"),
                "card.claim",
                &format!(r#"{{"id":"{c}","generation":1}}"#),
                "{}",
            ),
        )
        .receipt();
        f.send(
            B,
            &card_env(
                &format!("done-{m}"),
                "card.transition",
                &format!(r#"{{"id":"{c}","generation":2,"lease_epoch":1}}"#),
                r#"{"to":"completed"}"#,
            ),
        )
        .receipt();
    }
    let ready = {
        let b = &f.board;
        b.ready(&mut f.host, B, None).unwrap()
    };
    assert_eq!(
        ready.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["Q"]
    );
    // Linking a failed prerequisite is refused.
    create(&mut f, A, "F", r#"{"title":"f"}"#).receipt();
    f.send(
        A,
        &card_env(
            "rej",
            "card.transition",
            r#"{"id":"F","generation":1}"#,
            r#"{"to":"rejected"}"#,
        ),
    )
    .receipt();
    assert_eq!(
        f.send(A, &link("l4", "Q", 2, "F")).code(),
        "prerequisite_failed"
    );
}

#[test]
fn one_cascade_step_drops_a_bounded_number_of_finished_dependents() {
    let mut f = cards();
    create(&mut f, A, "root", r#"{"title":"root"}"#).receipt();
    create(&mut f, A, "z", r#"{"title":"z"}"#).receipt();
    // 250 entries for a card that has ended, then one for a card that has not.
    f.send(
        A,
        &card_env(
            "end",
            "card.transition",
            r#"{"id":"root","generation":1}"#,
            r#"{"to":"canceled"}"#,
        ),
    )
    .receipt();
    for i in 0..250 {
        f.query_one(&format!(
            "INSERT INTO cascade_queue (dependent, cause) VALUES ('root', 'c{i}') RETURNING pos"
        ));
    }
    f.query_one("INSERT INTO cascade_queue (dependent, cause) VALUES ('z', 'root') RETURNING pos");
    let step = |f: &mut Fixture| {
        let board = &f.board;
        tx(&mut f.host, |h| board.cascade_next(h)).unwrap()
    };
    let left = |f: &mut Fixture| f.query_one("SELECT COUNT(*) FROM cascade_queue")[0].int();
    assert_eq!(step(&mut f), Cascade::Dropped);
    assert_eq!(left(&mut f), Some(151));
    assert_eq!(step(&mut f), Cascade::Dropped);
    assert!(matches!(step(&mut f), Cascade::Committed(_)));
    assert_eq!(card_state(&mut f, "z").0, "canceled");
    assert_eq!(step(&mut f), Cascade::Empty);
}

#[test]
fn cascades_are_breadth_first_in_byte_order() {
    let mut f = cards();
    create(&mut f, A, "root", r#"{"title":"root"}"#).receipt();
    create(
        &mut f,
        A,
        "c2",
        r#"{"title":"c2","prerequisites":[{"card":"root","on_failure":"cancel"}]}"#,
    )
    .receipt();
    create(
        &mut f,
        A,
        "c1",
        r#"{"title":"c1","prerequisites":[{"card":"root","on_failure":"cancel"}]}"#,
    )
    .receipt();
    create(
        &mut f,
        A,
        "a9",
        r#"{"title":"a9","prerequisites":[{"card":"c1","on_failure":"cancel"}]}"#,
    )
    .receipt();
    create(
        &mut f,
        A,
        "blk",
        r#"{"title":"blk","prerequisites":[{"card":"root","on_failure":"block"}]}"#,
    )
    .receipt();
    let before = f.receipts.len();
    f.send(
        B,
        &card_env("cl", "card.claim", r#"{"id":"root","generation":1}"#, "{}"),
    )
    .receipt();
    f.send(
        B,
        &card_env(
            "fail",
            "card.transition",
            r#"{"id":"root","generation":2,"lease_epoch":1}"#,
            r#"{"to":"failed"}"#,
        ),
    )
    .receipt();
    let cascaded: Vec<(String, String)> = f.receipt_values()[before + 2..]
        .iter()
        .map(|r| {
            (
                text(get(r, &["card", "id"])).to_owned(),
                text(get(r, &["message_id"])).to_owned(),
            )
        })
        .collect();
    assert_eq!(
        cascaded.iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>(),
        ["c1", "c2", "a9"]
    );
    assert!(
        cascaded
            .iter()
            .all(|(_, m)| m.starts_with("board.cascade."))
    );
    for c in ["c1", "c2", "a9"] {
        assert_eq!(card_state(&mut f, c).0, "canceled");
    }
    // A block dependent stays submitted and is not ready.
    assert_eq!(card_state(&mut f, "blk").0, "submitted");
    let ready = {
        let b = &f.board;
        b.ready(&mut f.host, B, None).unwrap()
    };
    assert!(ready.is_empty());
    // Draining again writes nothing.
    let n = f.receipts.len();
    f.drain_cascades();
    assert_eq!(f.receipts.len(), n);
}

#[test]
fn reviewer_rules_and_transition_table() {
    let mut f = cards();
    f.host.allow(A, C, "card.notify");
    create(&mut f, A, "T1", r#"{"title":"t","reviewer":"carol"}"#).receipt();
    let o = f.send(
        C,
        &card_env("c0", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    );
    assert_eq!(
        (o.code(), text(&o.detail("role"))),
        ("role_denied", "reviewer")
    );
    let tr = |id: &str, g: i64, e: Option<i64>, payload: &str| {
        let e = e
            .map(|e| format!(r#","lease_epoch":{e}"#))
            .unwrap_or_default();
        card_env(
            id,
            "card.transition",
            &format!(r#"{{"id":"T1","generation":{g}{e}}}"#),
            payload,
        )
    };
    assert_eq!(
        f.send(B, &tr("t0", 1, None, r#"{"to":"working"}"#)).code(),
        "illegal_transition"
    );
    f.send(
        B,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    // Holder cannot complete a reviewed card.
    let o = f.send(B, &tr("t1", 2, Some(1), r#"{"to":"completed"}"#));
    assert_eq!(o.code(), "illegal_transition");
    // Non-holder transition: role_denied.
    assert_eq!(
        f.send(A, &tr("t2", 2, None, r#"{"to":"failed"}"#)).code(),
        "role_denied"
    );
    f.send(
        B,
        &tr(
            "t3",
            2,
            Some(1),
            r#"{"to":"input-required","awaiting":"review"}"#,
        ),
    )
    .receipt();
    let (_, _, holder, _) = card_state(&mut f, "T1");
    assert_eq!(holder, None, "review clears the lease");
    assert_eq!(
        f.send(B, &tr("t4", 3, None, r#"{"to":"completed"}"#))
            .code(),
        "role_denied"
    );
    f.send(C, &tr("t5", 3, None, r#"{"to":"completed"}"#))
        .receipt();
    assert_eq!(card_state(&mut f, "T1").0, "completed");

    // Review with no reviewer is illegal.
    create(&mut f, A, "T2", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env("c2", "card.claim", r#"{"id":"T2","generation":1}"#, "{}"),
    )
    .receipt();
    let o = f.send(
        B,
        &card_env(
            "t6",
            "card.transition",
            r#"{"id":"T2","generation":2,"lease_epoch":1}"#,
            r#"{"to":"input-required","awaiting":"review"}"#,
        ),
    );
    assert_eq!(o.code(), "illegal_transition");
}

// ---------- section 9: deliveries, inbox, ack, ready [16] ----------

#[test]
fn deliveries_inbox_and_ack() {
    let mut f = cards();
    f.host.allow(A, B, "message");
    f.host.allow(A, B, "card.notify");
    f.send(A, &env("m1", B, "message", "", r#"{"n":1}"#))
        .receipt();
    assert_eq!(
        f.send(A, &env("m2", C, "message", "", "{}")).code(),
        "no_edge"
    );
    create(&mut f, A, "T1", r#"{"title":"t","owner":"bob"}"#).receipt();
    f.send(
        C,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    let wake_before = f.wake.len();
    f.send(
        C,
        &card_env(
            "hb",
            "card.heartbeat",
            r#"{"id":"T1","lease_epoch":1}"#,
            "{}",
        ),
    )
    .receipt();
    assert_eq!(f.wake.len(), wake_before, "heartbeats deliver nothing");

    // bob: the message, the create (he is owner), the claim (owner) = dseq 1..3.
    let dseqs: Vec<i64> = f
        .wake
        .iter()
        .filter(|w| w.recipient == B)
        .map(|w| w.dseq)
        .collect();
    assert_eq!(dseqs, [1, 2, 3]);
    assert!(
        f.wake
            .iter()
            .all(|w| w.recipient != C || w.kind != "card.claim"),
        "the sender gets no delivery"
    );

    let inbox = {
        let b = &f.board;
        b.inbox(&mut f.host, B, Some(2)).unwrap()
    };
    assert_eq!((inbox.cursor, inbox.items.len()), (0, 2));
    assert!(inbox.items[0].envelope.contains(r#""message_id":"m1""#));
    let epoch = inbox.epoch.clone();
    assert!(caravanserai_core::is_board_id(&epoch));
    let board = &f.board;
    let ack = board.ack(&mut f.host, B, &epoch, 2).unwrap();
    assert_eq!(ack.cursor, 2);
    let inbox = board.inbox(&mut f.host, B, None).unwrap();
    assert_eq!(inbox.items.iter().map(|i| i.dseq).collect::<Vec<_>>(), [3]);
    let code = |r: Result<caravanserai_core::Ack, Error>| match r {
        Err(Error::Refused(r)) => r.code,
        o => panic!("{o:?}"),
    };
    assert_eq!(
        code(board.ack(&mut f.host, B, "01JF3Q2Z8X5V7W9Y0A1B2C3D4E", 3)),
        "stale_epoch"
    );
    assert_eq!(code(board.ack(&mut f.host, B, &epoch, 1)), "bad_request");
    assert_eq!(code(board.ack(&mut f.host, B, &epoch, 4)), "bad_request");
    assert_eq!(
        code(
            board
                .inbox(&mut f.host, B, Some(0))
                .map(|_| board.ack(&mut f.host, B, &epoch, 3).unwrap())
        ),
        "bad_request"
    );
}

#[test]
fn ready_needs_a_claim_edge_and_skips_reviewed_cards() {
    let mut f = cards();
    f.host.allow(A, C, "card.notify");
    create(&mut f, A, "T1", r#"{"title":"one"}"#).receipt();
    create(&mut f, A, "T2", r#"{"title":"two","reviewer":"carol"}"#).receipt();
    let board = &f.board;
    assert_eq!(
        board
            .ready(&mut f.host, C, None)
            .unwrap()
            .iter()
            .map(|c| c.id.as_str())
            .collect::<Vec<_>>(),
        ["T1"]
    );
    f.host.revoke(B, "@board", "card.claim");
    assert!(board.ready(&mut f.host, B, None).unwrap().is_empty());
    // A passed lease counts as released.
    f.send(
        A,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    assert!(f.board.ready(&mut f.host, C, None).unwrap().is_empty());
    f.host.now += 1_000;
    assert_eq!(f.board.ready(&mut f.host, C, None).unwrap()[0].id, "T1");
}

// ---------- section 7 step 7: approval [15] ----------

#[test]
fn approval_hold_deny_then_identical_retry() {
    let mut f = messaging();
    f.host.approvals.insert(
        "m1".into(),
        Approval::Hold {
            approval: "apr-1".into(),
        },
    );
    f.host
        .approvals
        .insert("m2".into(), Approval::Deny { limit: None });
    let e = env("m1", B, "message", "", "{}");
    let o = f.send(A, &e);
    assert_eq!(
        (o.code(), text(&o.detail("approval"))),
        ("approval_pending", "apr-1")
    );
    assert_eq!(
        f.send(A, &env("m2", B, "message", "", "{}")).code(),
        "approval_denied"
    );
    f.host.approvals.remove("m1");
    f.send(A, &e).receipt();
    assert!(
        f.wake.iter().all(|w| w.seq == 1),
        "refused writes emit no wake events"
    );
}

#[test]
fn a_denial_names_the_limit_only_when_the_gate_gave_one() {
    let mut f = messaging();
    f.host
        .approvals
        .insert("m1".into(), Approval::Deny { limit: None });
    let o = f.send(A, &env("m1", B, "message", "", "{}"));
    assert_eq!(o.code(), "approval_denied");
    assert_eq!(o.refusal().status(), 403);
    assert!(o.refusal().details.is_empty(), "{o:?}");

    let limit = Some("held_bytes".to_owned());
    f.host
        .approvals
        .insert("m2".into(), Approval::Deny { limit });
    let o = f.send(A, &env("m2", B, "message", "", "{}"));
    assert_eq!(o.code(), "approval_denied");
    assert_eq!(o.refusal().status(), 403);
    let details = [("limit".to_owned(), Value::String("held_bytes".into()))];
    assert_eq!(o.refusal().details, details);
}

#[test]
fn a_write_denied_by_a_limit_goes_through_the_gate_again() {
    let mut f = messaging();
    let e = env("m1", B, "message", "", "{}");
    let limit = Some("open_approvals".to_owned());
    f.host
        .approvals
        .insert("m1".into(), Approval::Deny { limit });
    for _ in 0..2 {
        let o = f.send(A, &e);
        assert_eq!(
            (o.code(), text(&o.detail("limit"))),
            ("approval_denied", "open_approvals")
        );
    }
    // The gate judges it anew: it may hold it, deny it or let it pass.
    let approval = "apr-1".to_owned();
    f.host
        .approvals
        .insert("m1".into(), Approval::Hold { approval });
    assert_eq!(f.send(A, &e).code(), "approval_pending");
    f.host.approvals.remove("m1");
    f.send(A, &e).receipt();
    assert_eq!(f.receipts.len(), 1);
    assert!(f.wake.iter().all(|w| w.seq == 1));
}

// ---------- section 8: receipt chain [14] ----------

#[test]
fn receipt_chain_verifies_and_every_tamper_fails() {
    let mut f = cards();
    f.host.allow(A, B, "message");
    f.send(A, &env("m1", B, "message", "", "{}")).receipt();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    let key = f.key();
    let receipts = f.receipt_values();
    let envelopes: Vec<Value> = (1..=3)
        .map(|seq| {
            parse(
                f.query_one(&format!("SELECT envelope FROM messages WHERE seq = {seq}"))[0]
                    .text()
                    .unwrap(),
            )
        })
        .collect();
    verify_chain(&receipts, &key, Some(&envelopes)).unwrap();

    let set = |rs: &[Value], i: usize, k: &str, v: Value| -> Vec<Value> {
        let mut rs = rs.to_vec();
        if let Value::Object(m) = &mut rs[i] {
            m.iter_mut().find(|(n, _)| n == k).unwrap().1 = v;
        }
        rs
    };
    let other = Ed25519Signer::from_seed(&[9; 32]);
    let cases = [
        (
            verify_chain(&receipts, &caravanserai_core::Signer::key_id(&other), None),
            1,
        ),
        (
            verify_chain(
                &set(
                    &receipts,
                    1,
                    "board",
                    Value::String("01JF3Q2Z8X5V7W9Y0A1B2C3D4F".into()),
                ),
                &key,
                None,
            ),
            2,
        ),
        (
            verify_chain(&set(&receipts, 0, "seq", Value::Number(2.0)), &key, None),
            3,
        ),
        (
            verify_chain(&set(&receipts, 1, "seq", Value::Number(3.0)), &key, None),
            4,
        ),
        (
            verify_chain(&set(&receipts, 2, "prev", receipts[0].clone()), &key, None),
            5,
        ),
        (
            verify_chain(
                &set(&receipts, 2, "committed_at", Value::Number(1.0)),
                &key,
                None,
            ),
            6,
        ),
        (
            verify_chain(
                &receipts,
                &key,
                Some(&[
                    envelopes[1].clone(),
                    envelopes[0].clone(),
                    envelopes[2].clone(),
                ]),
            ),
            7,
        ),
    ];
    for (i, (result, want)) in cases.into_iter().enumerate() {
        assert_eq!(result.map_err(|(n, _)| n), Err(want), "case {i}");
    }

    // Checks run in section 8.5 order across the whole chain: a bad signature
    // on receipt 1 and a foreign key on receipt 3 report check 1.
    let bad_sig = set(&receipts, 0, "sig", get(&receipts[1], &["sig"]).clone());
    let both = set(&bad_sig, 2, "key", Value::String("ed25519:x".into()));
    assert_eq!(
        verify_chain(&bad_sig, &key, None).map_err(|(n, _)| n),
        Err(6)
    );
    assert_eq!(verify_chain(&both, &key, None).map_err(|(n, _)| n), Err(1));
}

// ---------- receipts carry exactly the right card member ----------

#[test]
fn agent_kind_receipts_have_no_card_member() {
    let mut f = cards();
    f.host.allow(A, B, "message");
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    let r = parse(
        f.send(A, &env("m1", B, "message", r#""card":{"id":"T1"}"#, "{}"))
            .receipt(),
    );
    assert_eq!(*get(&r, &["card"]), Value::Null);
    assert_eq!(
        card_state(&mut f, "T1").1,
        1,
        "context does not bump the generation"
    );
}

// ---------- init and stored data ----------

#[test]
fn init_refuses_a_foreign_store_unchanged_and_epochs_differ() {
    let mut f = Fixture::new();
    let tables = |f: &mut Fixture| {
        f.query_one("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'")[0]
            .int()
            .unwrap()
    };
    let before = tables(&mut f);
    let other = Board::new(
        "01JF3Q2Z8X5V7W9Y0A1B2C3D4F",
        Ed25519Signer::from_seed(&[8; 32]),
    )
    .unwrap();
    let err = other.init(&mut f.host, &[1; 16]).unwrap_err();
    assert!(matches!(err, caravanserai_core::Error::Refused(ref r) if r.code == "bad_request"));
    assert_eq!(tables(&mut f), before);
    // Re-init of the same board is a no-op.
    let epoch = f.query_one("SELECT v FROM meta WHERE k = 'epoch'")[0]
        .text()
        .unwrap()
        .to_owned();
    f.board.init(&mut f.host, &[9; 16]).unwrap();
    assert_eq!(
        f.query_one("SELECT v FROM meta WHERE k = 'epoch'")[0]
            .text()
            .unwrap(),
        epoch
    );

    // Two fresh stores built in the same millisecond get different epochs.
    let mut g = TestHost::new();
    f.board.init(&mut g, &[1; 16]).unwrap();
    let e2 = g.sql("SELECT v FROM meta WHERE k = 'epoch'", &[]).unwrap()[0][0]
        .text()
        .unwrap()
        .to_owned();
    assert_ne!(e2, epoch);
}

#[test]
fn corrupt_stored_envelope_is_a_host_error() {
    let mut f = messaging();
    f.send(A, &env("m1", B, "message", "", "{}")).receipt();
    f.host
        .sql("UPDATE messages SET envelope = '{broken'", &[])
        .unwrap();
    let inbox = f.board.inbox(&mut f.host, B, None).unwrap();
    assert!(matches!(
        inbox.to_value(),
        Err(caravanserai_core::Error::Host(_))
    ));
}

#[test]
fn link_on_a_held_card_names_its_state() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    create(&mut f, A, "P1", r#"{"title":"p"}"#).receipt();
    f.send(
        B,
        &card_env("c1", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    let o = f.send(
        A,
        &card_env(
            "l1",
            "card.link",
            r#"{"id":"T1","generation":2}"#,
            r#"{"prerequisite":"P1"}"#,
        ),
    );
    assert_eq!(o.code(), "illegal_transition");
    assert_eq!(
        (text(&o.detail("from")), text(&o.detail("to"))),
        ("working", "working")
    );
}

#[test]
fn a_lease_epoch_that_never_existed_is_not_an_ex_holder() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    // The owner, who never held the card, sends a lease_epoch with an
    // illegal move: the real refusal is the table, not not_holder.
    let o = f.send(
        A,
        &card_env(
            "t1",
            "card.transition",
            r#"{"id":"T1","generation":1,"lease_epoch":1}"#,
            r#"{"to":"working"}"#,
        ),
    );
    assert_eq!(o.code(), "illegal_transition");
}

#[test]
fn only_the_ex_holder_of_a_lease_gets_not_holder() {
    let mut f = cards();
    create(&mut f, A, "T1", r#"{"title":"t"}"#).receipt();
    f.send(
        B,
        &card_env(
            "c1",
            "card.claim",
            r#"{"id":"T1","generation":1}"#,
            r#"{"lease_ms":1000}"#,
        ),
    )
    .receipt();
    f.host.now += 1_000;
    // The lease passes and is expired first; the card is submitted again,
    // so submitted -> completed has no row. Only Bob held lease 1.
    let late = |id: &str| {
        card_env(
            id,
            "card.transition",
            r#"{"id":"T1","generation":3,"lease_epoch":1}"#,
            r#"{"to":"completed"}"#,
        )
    };
    assert_eq!(f.send(A, &late("owner")).code(), "illegal_transition");
    assert_eq!(f.send(C, &late("other")).code(), "illegal_transition");
    assert_eq!(f.send(B, &late("ex")).code(), "not_holder");
}

#[test]
fn init_refuses_a_store_with_messages_but_no_marker() {
    let mut f = messaging();
    f.send(A, &env("m1", B, "message", "", "{}")).receipt();
    let meta = |f: &mut Fixture, k: &str| {
        f.query_one(&format!("SELECT v FROM meta WHERE k = '{k}'"))[0]
            .text()
            .unwrap()
            .to_owned()
    };
    let (head, seq) = (meta(&mut f, "head"), meta(&mut f, "seq"));
    f.host
        .sql("DELETE FROM meta WHERE k = 'board'", &[])
        .unwrap();
    let err = f.board.init(&mut f.host, &[1; 16]).unwrap_err();
    assert!(matches!(err, Error::Refused(ref r) if r.code == "bad_request"));
    assert_eq!((meta(&mut f, "head"), meta(&mut f, "seq")), (head, seq));

    // A half-done init with no messages is redone in full.
    let mut g = TestHost::new();
    f.board.init(&mut g, &[1; 16]).unwrap();
    g.sql("DELETE FROM meta WHERE k = 'board'", &[]).unwrap();
    f.board.init(&mut g, &[1; 16]).unwrap();
    assert_eq!(
        g.sql("SELECT v FROM meta WHERE k = 'board'", &[])
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn every_wake_event_reads_back() {
    use caravanserai_core::WakeEvent;
    let mut f = Fixture::new();
    f.host.allow(A, B, "message");
    f.send(A, &env("w1", B, "message", "", "{}")).receipt();
    assert!(!f.wake.is_empty());
    for w in &f.wake {
        let v = w.to_value("01JF3Q2Z8X5V7W9Y0A1B2C3D4E");
        let (board, back) = WakeEvent::from_value(&v).unwrap();
        assert_eq!(board, "01JF3Q2Z8X5V7W9Y0A1B2C3D4E");
        assert_eq!(&back, w);
    }
    let mut bad = f.wake[0].to_value("01JF3Q2Z8X5V7W9Y0A1B2C3D4E");
    if let caravanserai_core::jcs::Value::Object(m) = &mut bad {
        m.push(("payload".into(), caravanserai_core::jcs::Value::Null));
    }
    assert!(
        WakeEvent::from_value(&bad).is_none(),
        "events carry no payload"
    );
}

/// The inbox as one query for every row and then the byte cap, to compare
/// the bounded read against: `(dseq, envelope, receipt)` of each item.
fn whole_inbox(f: &mut Fixture, agent: &str, limit: usize) -> Vec<(i64, String, String)> {
    let rows = f
        .host
        .sql(
            "SELECT d.dseq, m.envelope, r.body FROM deliveries d \
             JOIN messages m ON m.seq = d.seq JOIN receipts r ON r.seq = d.seq \
             WHERE d.recipient = ? ORDER BY d.dseq",
            &[agent.into()],
        )
        .unwrap();
    let mut items = Vec::new();
    let mut bytes = 0;
    for r in rows.into_iter().take(limit) {
        let envelope = r[1].text().unwrap().to_owned();
        bytes += envelope.len();
        if bytes > 1_048_576 && !items.is_empty() {
            break;
        }
        items.push((
            r[0].int().unwrap(),
            envelope,
            r[2].text().unwrap().to_owned(),
        ));
    }
    items
}

#[test]
fn an_inbox_read_takes_from_the_store_only_what_it_returns() {
    let mut f = messaging();
    // Mostly large, some small, and some whose bytes outnumber their
    // characters, so the cap falls in a different place for each limit.
    for i in 0..30 {
        let pad = match i % 3 {
            0 => "x".repeat(250_000),
            1 => "\u{4e2d}".repeat(80_000),
            _ => "y".repeat(10),
        };
        f.send(
            A,
            &env(
                &format!("m{i}"),
                B,
                "message",
                "",
                &format!(r#"{{"pad":"{pad}"}}"#),
            ),
        )
        .receipt();
    }
    for limit in [1, 2, 7, 200] {
        let want = whole_inbox(&mut f, B, limit);
        f.host.sql_bytes = 0;
        let got = f.board.inbox(&mut f.host, B, Some(limit as i64)).unwrap();
        let read = f.host.sql_bytes;
        let returned: usize = got
            .items
            .iter()
            .map(|i| i.envelope.len() + i.receipt.len())
            .sum();
        let got: Vec<_> = got
            .items
            .into_iter()
            .map(|i| (i.dseq, i.envelope, i.receipt))
            .collect();
        assert_eq!(got, want, "limit {limit}");
        assert!(
            read <= returned + 1_024,
            "limit {limit}: read {read} bytes to return {returned}"
        );
    }
}

#[test]
fn an_inbox_page_may_hold_exactly_the_cap() {
    let mut f = messaging();
    let sized = |id: &str, total: usize| {
        let bare = env(id, B, "message", "", r#"{"pad":""}"#).len() + r#","sender":"alice""#.len();
        env(
            id,
            B,
            "message",
            "",
            &format!(r#"{{"pad":"{}"}}"#, "x".repeat(total - bare)),
        )
    };
    for i in 0..4 {
        f.send(A, &sized(&format!("m{i}"), 262_144)).receipt();
    }
    f.send(A, &env("m4", B, "message", "", "{}")).receipt();
    let inbox = f.board.inbox(&mut f.host, B, Some(200)).unwrap();
    assert_eq!(inbox.items.len(), 4);
    assert_eq!(
        inbox.items.iter().map(|i| i.envelope.len()).sum::<usize>(),
        1_048_576
    );
}

#[test]
fn ready_and_cards_stop_at_the_same_cap_as_the_inbox() {
    let mut f = cards();
    let title = "t".repeat(250_000);
    for i in 0..10 {
        create(
            &mut f,
            A,
            &format!("T{i}"),
            &format!(r#"{{"title":"{title}"}}"#),
        )
        .receipt();
    }
    f.host.sql_bytes = 0;
    let ready = f.board.ready(&mut f.host, B, Some(200)).unwrap();
    assert!(f.host.sql_bytes < 1_100_000, "{}", f.host.sql_bytes);
    assert_eq!(
        ready.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        ["T0", "T1", "T2", "T3"]
    );

    // `cards` pages: what one page leaves out, the next one starts with.
    let mut seen = Vec::new();
    let mut after: Option<(i64, String)> = None;
    loop {
        f.host.sql_bytes = 0;
        let page = f
            .board
            .cards(
                &mut f.host,
                B,
                CardQuery {
                    after_updated: after.as_ref().map(|a| a.0),
                    after: after.as_ref().map(|a| a.1.as_str()),
                    limit: Some(200),
                    ..CardQuery::default()
                },
            )
            .unwrap();
        assert!(f.host.sql_bytes < 1_100_000, "{}", f.host.sql_bytes);
        assert_eq!(page.total, 10);
        seen.extend(page.cards.iter().map(|c| c.id.clone()));
        let last = page.cards.last().unwrap();
        after = Some((last.updated, last.id.clone()));
        if !page.more {
            break;
        }
    }
    assert_eq!(
        seen,
        ["T9", "T8", "T7", "T6", "T5", "T4", "T3", "T2", "T1", "T0"]
    );
}

#[test]
fn a_create_prerequisite_must_say_what_its_failure_does() {
    let mut f = cards();
    create(&mut f, A, "P", r#"{"title":"p"}"#).receipt();
    let o = create(
        &mut f,
        A,
        "Q",
        r#"{"title":"q","prerequisites":[{"card":"P"}]}"#,
    );
    assert_eq!(o.code(), "bad_envelope");
    assert_eq!(
        text(&o.detail("path")),
        "/payload/prerequisites/0/on_failure"
    );
    // card.link has a default: block.
    create(&mut f, A, "Q2", r#"{"title":"q"}"#).receipt();
    f.send(
        A,
        &card_env(
            "l",
            "card.link",
            r#"{"id":"Q2","generation":1}"#,
            r#"{"prerequisite":"P"}"#,
        ),
    )
    .receipt();
    assert_eq!(
        f.query_one("SELECT on_failure FROM card_edges WHERE card = 'Q2'")[0].text(),
        Some("block")
    );
}

/// Section 3.1 refuses lone surrogates, not noncharacters; section 3.4
/// leaves a card's body free-form, nulls included.
#[test]
fn noncharacters_and_nulls_in_a_card_body_are_accepted() {
    let mut f = cards();
    let payload =
        r#"{"title":"\ufdd0","body":{"\uffff":"\udbff\udfff","deep":[{"x":null}],"n":null}}"#;
    create(&mut f, A, "T", payload).receipt();
    assert_eq!(
        f.query_one("SELECT title FROM cards WHERE id = 'T'")[0].text(),
        Some("\u{fdd0}")
    );
    // A null directly in the payload is still refused.
    let o = create(&mut f, A, "U", r#"{"title":"u","body":null}"#);
    assert_eq!(o.code(), "bad_envelope");
}
