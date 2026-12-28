//! Federation (spec/v1.md section 12.5): frames and their receiver checks
//! (section 16 item 18), peer policy on `forward` (item 19) and `query`
//! frames for `inbox`, `ack`, `ready`, `get_card`, `list_cards` and `whoami`
//! (item 22).

mod common;

use caravanserai_core::federation::{
    self, Dropped, FrameType, MAX_FRAME_BYTES, MAX_SEEN_PER_PEER, MAX_SEEN_UNKNOWN, MachineKey,
    QueryTool, Seen, check_frame, check_time, frame, ulid_ms, verify_reply,
};
use caravanserai_core::jcs::Value;
use caravanserai_core::{
    Board, Ed25519Signer, Edge, EdgeList, Error, ReadyCard, Refusal, obj, ready_value,
};
use common::*;

const A: &str = "alice";
const B: &str = "bob";

fn machine(seed: u8) -> MachineKey {
    MachineKey::from_seed(&[seed; 32])
}

/// A ULID whose time part is `ms`; `n` fills the random part.
fn ulid(ms: i64, n: u64) -> String {
    const C: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut out = String::new();
    for i in (0..10).rev() {
        out.push(C[((ms >> (5 * i)) & 31) as usize] as char);
    }
    for i in (0..16).rev() {
        // 16 characters of 5 bits: an 80-bit field, so shifts past 63 are 0.
        out.push(C[(n.checked_shr(5 * i).unwrap_or(0) & 31) as usize] as char);
    }
    out
}

fn messaging() -> Fixture {
    let mut f = Fixture::new();
    f.host.allow(A, B, "message");
    f.host.allow(B, A, "message");
    f
}

fn msg(id: &str) -> String {
    env(id, B, "message", "", r#"{"text":"hi"}"#)
}

fn refusal(e: Error) -> Refusal {
    match e {
        Error::Refused(r) => r,
        Error::Host(h) => panic!("{h}"),
    }
}

fn query(
    f: &mut Fixture,
    m: &str,
    agent: &str,
    tool: QueryTool,
    args: &str,
) -> Result<Value, Refusal> {
    query_named(f, m, agent, tool.as_str(), args)
}

/// [`query`], for a tool this version may not have.
fn query_named(
    f: &mut Fixture,
    m: &str,
    agent: &str,
    tool: &str,
    args: &str,
) -> Result<Value, Refusal> {
    let args = parse(args);
    let board = &f.board;
    tx(&mut f.host, |h| board.query(h, m, agent, tool, &args)).map_err(refusal)
}

// ---- peer policy on forward (item 19) ----

#[test]
fn an_allowed_machine_forwards_for_its_agent() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), A);
    let r = f.forward(m.key_id(), A, &msg("m1"));
    let receipt = r.receipt().to_owned();
    assert!(matches!(r, Outcome::Receipt(_)));
    // The forward wrote the envelope as alice: alice's own identical send
    // is a duplicate of it, byte for byte.
    match f.send(A, &msg("m1")) {
        Outcome::Duplicate(d) => assert_eq!(d, receipt),
        other => panic!("{other:?}"),
    }
    let inbox = query(&mut f, m.key_id(), A, QueryTool::Inbox, "{}");
    assert!(inbox.is_ok(), "{inbox:?}");
}

#[test]
fn a_machine_peer_policy_does_not_allow_is_refused_before_the_duplicate_check() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), B);
    // alice commits with her own token.
    let stored = f.send(A, &msg("m1")).receipt().to_owned();
    // m may speak for bob only. Replaying alice's envelope must not return
    // alice's receipt.
    let r = f.forward(m.key_id(), A, &msg("m1"));
    assert_eq!(r.code(), "unauthenticated");
    // A brand-new envelope is refused the same way.
    assert_eq!(
        f.forward(m.key_id(), A, &msg("m2")).code(),
        "unauthenticated"
    );
    assert_eq!(f.receipts.len(), 1);
    // Allowed, the replay gets the stored receipt.
    f.host.peer_allow(m.key_id(), A);
    match f.forward(m.key_id(), A, &msg("m1")) {
        Outcome::Duplicate(d) => assert_eq!(d, stored),
        other => panic!("{other:?}"),
    }
}

#[test]
fn peer_policy_runs_before_the_board_reads_the_envelope() {
    let mut f = messaging();
    let m = machine(1);
    // Not an envelope at all: still unauthenticated, not bad_envelope,
    // since peer policy runs first.
    let before = f.host.sql_calls;
    let r = f.forward(m.key_id(), A, r#"{"v":1}"#);
    assert_eq!(r.code(), "unauthenticated");
    // The only SQL before peer policy is the moved check (one statement),
    // and no admission request was made.
    let (_, _, at) = f.host.peer_calls.last().cloned().unwrap();
    assert_eq!(at - before, 1);
    assert!(f.host.admitted.is_empty());
    f.host.peer_allow(m.key_id(), A);
    let r = f.forward(m.key_id(), A, r#"{"v":1}"#);
    assert_eq!(r.code(), "bad_envelope");
}

#[test]
fn a_malformed_machine_or_agent_is_refused_without_asking_policy() {
    let mut f = messaging();
    assert_eq!(
        f.forward("ed25519:short", A, &msg("m1")).code(),
        "unauthenticated"
    );
    assert_eq!(
        f.forward(machine(1).key_id(), "@board", &msg("m1")).code(),
        "unauthenticated"
    );
    assert!(f.host.peer_calls.is_empty());
}

#[test]
fn a_policy_change_takes_effect_at_the_next_write() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), A);
    f.forward(m.key_id(), A, &msg("m1")).receipt();
    f.host.peer_revoke(m.key_id(), A);
    assert_eq!(
        f.forward(m.key_id(), A, &msg("m2")).code(),
        "unauthenticated"
    );
    // Writes forwarded before the removal stay valid: alice's retry of m1
    // still returns its receipt.
    assert!(matches!(f.send(A, &msg("m1")), Outcome::Duplicate(_)));
}

#[test]
fn a_former_home_answers_forwards_and_queries_with_moved() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), A);
    let new = format!("iroh:{}", machine(9).key_id());
    let board = &f.board;
    tx(&mut f.host, |h| board.move_to(h, &new, None)).unwrap();
    assert_eq!(f.forward(m.key_id(), A, &msg("m1")).code(), "moved");
    // moved comes before peer policy: a former home tells anyone where the
    // board went, as its home record does.
    let other = machine(2);
    assert_eq!(f.forward(other.key_id(), A, &msg("m1")).code(), "moved");
    let q = query(&mut f, m.key_id(), A, QueryTool::Inbox, "{}").unwrap_err();
    assert_eq!(q.code, "moved");
}

// ---- queries (item 22) ----

#[test]
fn inbox_ack_and_ready_cross_as_queries() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), B);
    f.send(A, &msg("m1")).receipt();
    f.send(A, &msg("m2")).receipt();

    let inbox = query(&mut f, m.key_id(), B, QueryTool::Inbox, r#"{"limit":1}"#).unwrap();
    let items = match get(&inbox, &["items"]) {
        Value::Array(i) => i.clone(),
        other => panic!("{other:?}"),
    };
    assert_eq!(items.len(), 1);
    let epoch = text(get(&inbox, &["epoch"])).to_owned();
    let dseq = num(get(&items[0], &["dseq"]));

    let ack = query(
        &mut f,
        m.key_id(),
        B,
        QueryTool::Ack,
        &format!(r#"{{"epoch":"{epoch}","through":{dseq}}}"#),
    )
    .unwrap();
    assert_eq!(num(get(&ack, &["cursor"])), dseq);

    let ready = query(&mut f, m.key_id(), B, QueryTool::Ready, "{}").unwrap();
    assert_eq!(get(&ready, &["cards"]), &Value::Array(vec![]));
}

#[test]
fn a_query_checks_peer_policy_and_its_arguments() {
    let mut f = messaging();
    let m = machine(1);
    f.host.peer_allow(m.key_id(), B);
    let q = query(&mut f, m.key_id(), A, QueryTool::Inbox, "{}").unwrap_err();
    assert_eq!(q.code, "unauthenticated");
    let q = query(&mut f, m.key_id(), B, QueryTool::Inbox, r#"{"limit":0}"#).unwrap_err();
    assert_eq!(q.code, "bad_request");
    let q = query(&mut f, m.key_id(), B, QueryTool::Inbox, r#"{"board":"x"}"#).unwrap_err();
    assert_eq!(q.code, "bad_request");
    let q = query(&mut f, m.key_id(), B, QueryTool::Ack, r#"{"epoch":"x"}"#).unwrap_err();
    assert_eq!(q.code, "bad_request");
    for args in ["{}", r#"{"card_id":7}"#, r#"{"card_id":"T1","limit":1}"#] {
        let q = query(&mut f, m.key_id(), B, QueryTool::GetCard, args).unwrap_err();
        assert_eq!(q.code, "bad_request", "{args}");
    }
    let q = query(
        &mut f,
        m.key_id(),
        A,
        QueryTool::GetCard,
        r#"{"card_id":"T1"}"#,
    )
    .unwrap_err();
    assert_eq!(q.code, "unauthenticated");
    for args in [r#"{"agent":"alice"}"#, r#"{"limit":1}"#, "[]"] {
        let q = query(&mut f, m.key_id(), B, QueryTool::Whoami, args).unwrap_err();
        assert_eq!(q.code, "bad_request", "{args}");
    }
    let q = query(&mut f, m.key_id(), B, QueryTool::Home, "{}").unwrap_err();
    assert_eq!(q.code, "bad_request");
}

#[test]
fn whoami_crosses_as_a_query_and_its_largest_answer_fits_a_frame() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    f.host.listed = Some(EdgeList {
        edges: (0..10_000)
            .map(|i| Edge {
                action: "send:message".into(),
                resource: format!("a{i:0>4}"),
            })
            .collect(),
        complete: true,
    });
    let got = query(&mut f, asker.key_id(), B, QueryTool::Whoami, "{}").unwrap();
    assert_eq!(text(get(&got, &["agent"])), B);
    assert_eq!(get(&got, &["complete"]), &Value::Bool(false));
    let answer = answer_frame(&home, asker.key_id(), got);
    assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
    let answer = check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();
    verify_reply(&answer, &f.key(), Some(QueryTool::Whoami)).unwrap();
}

#[test]
fn list_cards_crosses_as_a_query_and_its_pages_fit_a_frame() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    f.host.allow(B, "@board", "card.create");
    // Each quote is one byte and two canonical ones.
    let title = r#"\""#.repeat(100_000);
    for id in ["T1", "T2"] {
        f.send(
            B,
            &card_env(
                &format!("create-{id}"),
                "card.create",
                &format!(r#"{{"id":"{id}"}}"#),
                &format!(r#"{{"title":"{title}"}}"#),
            ),
        )
        .receipt();
    }
    let mut ask = |args: &str| query(&mut f, asker.key_id(), B, QueryTool::ListCards, args);
    let first = ask("{}").unwrap();
    assert_eq!(text(get(&first, &["next"])), "T1");
    let second = ask(r#"{"role":"owner","state":"submitted","after":"T1","limit":1}"#).unwrap();
    assert_eq!(get(&second, &["next"]), &Value::Null);
    for (bad, path) in [
        (r#"{"role":5}"#, "role"),
        (r#"{"role":"all"}"#, "role"),
        (r#"{"state":null}"#, "state"),
        (r#"{"state":"lost"}"#, "state"),
        (r#"{"after":1}"#, "after"),
        (r#"{"after":"not a card"}"#, "after"),
        (r#"{"limit":"5"}"#, "limit"),
        (r#"{"limit":0}"#, "limit"),
        (r#"{"limit":201}"#, "limit"),
        (r#"{"agent":"alice"}"#, "agent"),
    ] {
        let r = ask(bad).unwrap_err();
        assert_eq!(r.code, "bad_request", "{bad}");
        let path = Value::String(path.to_owned());
        assert_eq!(r.details, [("path".to_owned(), path)], "{bad}");
    }
    for page in [first, second] {
        let answer = answer_frame(&home, asker.key_id(), page);
        assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
        let answer = check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();
        verify_reply(&answer, &f.key(), Some(QueryTool::ListCards)).unwrap();
    }
}

/// `moved`, then peer policy, then the tool: a machine that speaks for nobody
/// here does not learn which tools the home has.
#[test]
fn a_tool_the_home_does_not_have_is_refused_after_moved_and_peer_policy() {
    let mut f = messaging();
    let (m, stranger) = (machine(1), machine(2));
    f.host.peer_allow(m.key_id(), B);
    let path = |r: &Refusal| match &r.details[..] {
        [(name, Value::String(path))] if name == "path" => path.clone(),
        other => panic!("{other:?}"),
    };
    // Whatever its arguments are: the tool comes first.
    for args in ["{}", r#"{"limit":"x","page":7}"#] {
        for tool in ["later_tool", "send", "home"] {
            let q = query_named(&mut f, m.key_id(), B, tool, args).unwrap_err();
            assert_eq!((q.code, path(&q).as_str()), ("bad_request", "tool"));
        }
        let known = query(&mut f, stranger.key_id(), B, QueryTool::Inbox, "{}").unwrap_err();
        assert_eq!(known.code, "unauthenticated");
        let q = query_named(&mut f, stranger.key_id(), B, "later_tool", args).unwrap_err();
        assert_eq!(q, known);
    }

    let new = format!("iroh:{}", machine(9).key_id());
    let board = &f.board;
    tx(&mut f.host, |h| board.move_to(h, &new, None)).unwrap();
    for machine in [&m, &stranger] {
        let q = query_named(&mut f, machine.key_id(), B, "later_tool", "{}").unwrap_err();
        assert_eq!(q.code, "moved");
    }
}

/// Create card `id` as alice, with `payload`, and let bob claim cards.
fn card_for_bob(f: &mut Fixture, id: &str, payload: &str) {
    f.host.allow(A, "@board", "card.create");
    f.host.allow(B, "@board", "card.claim");
    f.send(
        A,
        &card_env(
            &format!("create-{id}"),
            "card.create",
            &format!(r#"{{"id":"{id}"}}"#),
            payload,
        ),
    )
    .receipt();
}

#[test]
fn get_card_crosses_as_a_query_and_its_largest_answer_fits_a_frame() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    // A body near the 262,144-byte envelope limit, and more prerequisites
    // than fit with it.
    let big = "x".repeat(261_000);
    card_for_bob(
        &mut f,
        "T1",
        &format!(r#"{{"title":"t","body":{{"text":"{big}"}}}}"#),
    );
    for n in 0..2_000 {
        let row = [format!("{n:0>128}")];
        for sql in [
            "INSERT INTO card_edges (card, prerequisite, on_failure) VALUES ('T1', ?1, 'block')",
            "INSERT INTO cards (id, state, generation, lease_epoch, owner, title) VALUES (?1, 'completed', 1, 0, 'alice', 't')",
        ] {
            f.host
                .db
                .execute(sql, rusqlite::params_from_iter(&row))
                .unwrap();
        }
    }
    let args = r#"{"card_id":"T1"}"#;
    let card = query(&mut f, asker.key_id(), B, QueryTool::GetCard, args).unwrap();
    assert_eq!(text(get(&card, &["body", "text"])).len(), big.len());
    assert_eq!(get(&card, &["more_prerequisites"]), &Value::Bool(true));
    let answer = answer_frame(&home, asker.key_id(), card);
    assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
    let answer = check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();
    verify_reply(&answer, &f.key(), Some(QueryTool::GetCard)).unwrap();
}

/// Sign an `answer` to a query for `result`, from the home to `to`.
fn answer_frame(home: &MachineKey, to: &str, result: Value) -> String {
    let body = federation::answer_body(&ulid(T0, 1), Ok(result));
    home.sign(frame(
        FrameType::Answer,
        home.key_id(),
        to,
        BOARD_ID,
        &ulid(T0, 2),
        body,
    ))
}

fn items(inbox: &Value) -> usize {
    match get(inbox, &["items"]) {
        Value::Array(i) => i.len(),
        other => panic!("{other:?}"),
    }
}

#[test]
fn an_inbox_answer_stays_within_the_federation_limit() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    let big = "x".repeat(150_000);
    for i in 0..5 {
        f.send(
            A,
            &env(
                &format!("m{i}"),
                B,
                "message",
                "",
                &format!(r#"{{"text":"{big}"}}"#),
            ),
        )
        .receipt();
    }
    let inbox = query(&mut f, asker.key_id(), B, QueryTool::Inbox, "{}").unwrap();
    let n = items(&inbox);
    assert!((1..5).contains(&n), "{n} items");
    let answer = answer_frame(&home, asker.key_id(), inbox);
    assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
    check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();

    // The token-side inbox is not cut to the frame limit.
    let board = &f.board;
    let plain = tx(&mut f.host, |h| board.inbox(h, B, None)).unwrap();
    assert!(plain.items.len() > n);
}

#[test]
fn one_waiting_item_is_always_returned_and_fits() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    // Two stored envelopes near the 262,144-byte limit: only one fits.
    let big = "x".repeat(261_000);
    for id in ["m1", "m2"] {
        f.send(
            A,
            &env(id, B, "message", "", &format!(r#"{{"text":"{big}"}}"#)),
        )
        .receipt();
    }
    let inbox = query(&mut f, asker.key_id(), B, QueryTool::Inbox, "{}").unwrap();
    assert_eq!(items(&inbox), 1);
    let answer = answer_frame(&home, asker.key_id(), inbox);
    assert!(answer.len() <= MAX_FRAME_BYTES);
}

// ---- frames and the receiver checks (item 18) ----

fn forward_frame(from: &MachineKey, to: &str, id: &str) -> String {
    let body = federation::forward_body(A, parse(&msg("m1")));
    from.sign(frame(
        FrameType::Forward,
        from.key_id(),
        to,
        BOARD_ID,
        id,
        body,
    ))
}

#[test]
fn every_frame_type_round_trips() {
    let (a, b) = (machine(1), machine(2));
    let id = ulid(T0, 7);
    let wake = obj([
        ("v", Some(Value::Number(1.0))),
        ("board", Some(Value::String(BOARD_ID.into()))),
        ("recipient", Some(Value::String(B.into()))),
        ("epoch", Some(Value::String(ulid(T0, 3)))),
        ("dseq", Some(Value::Number(4.0))),
        ("seq", Some(Value::Number(9.0))),
        ("kind", Some(Value::String("message".into()))),
    ]);
    let no = Refusal::new("moved", "gone");
    let bodies = [
        (
            FrameType::Forward,
            federation::forward_body(A, parse(&msg("m1"))),
        ),
        (FrameType::Result, federation::result_body(&id, Err(&no))),
        (
            FrameType::Query,
            federation::query_body(B, QueryTool::Inbox, parse("{}")),
        ),
        (FrameType::Query, federation::home_query_body()),
        (
            FrameType::Answer,
            federation::answer_body(&id, Ok(parse(r#"{"cards":[]}"#))),
        ),
        (FrameType::Answer, federation::answer_body(&id, Err(&no))),
        (FrameType::Event, wake),
    ];
    for (i, (kind, body)) in bodies.into_iter().enumerate() {
        let text = a.sign(frame(
            kind,
            a.key_id(),
            b.key_id(),
            BOARD_ID,
            &ulid(T0, i as u64),
            body.clone(),
        ));
        let got = check_frame(text.as_bytes(), b.key_id(), T0)
            .unwrap_or_else(|e| panic!("{kind:?}: {e}"));
        let canon = |v: &Value| caravanserai_core::jcs::canonicalize(v).unwrap();
        assert_eq!(
            (got.kind, got.from.as_str(), canon(&got.body)),
            (kind, a.key_id(), canon(&body))
        );
    }
}

fn dropped(bytes: &str, me: &str, now: i64) -> Dropped {
    check_frame(bytes.as_bytes(), me, now).unwrap_err()
}

fn resign(key: &MachineKey, text: &str, f: impl FnOnce(&mut Vec<(String, Value)>)) -> String {
    let Value::Object(mut m) = parse(text) else {
        unreachable!()
    };
    m.retain(|(k, _)| k != "sig");
    f(&mut m);
    key.sign(Value::Object(m))
}

fn set(m: &mut [(String, Value)], name: &str, v: Value) {
    m.iter_mut().find(|(k, _)| k == name).unwrap().1 = v;
}

#[test]
fn each_receiver_check_drops_the_frame() {
    let (a, b, c) = (machine(1), machine(2), machine(3));
    let good = forward_frame(&a, b.key_id(), &ulid(T0, 1));
    check_frame(good.as_bytes(), b.key_id(), T0).unwrap();

    // 1. size, plain JSON, shape.
    assert_eq!(
        dropped(&"x".repeat(2 * MAX_FRAME_BYTES + 1), b.key_id(), T0).check,
        1
    );
    assert_eq!(dropped(r#"{"v":1,"v":1}"#, b.key_id(), T0).check, 1);
    assert_eq!(
        dropped(&good.replacen('{', r#"{"x":1,"#, 1), b.key_id(), T0).check,
        1
    );
    let huge = a.sign(frame(
        FrameType::Forward,
        a.key_id(),
        b.key_id(),
        BOARD_ID,
        &ulid(T0, 1),
        federation::forward_body(
            A,
            parse(&format!(
                r#"{{"board":"{BOARD_ID}","pad":"{}"}}"#,
                "x".repeat(MAX_FRAME_BYTES)
            )),
        ),
    ));
    assert_eq!(dropped(&huge, b.key_id(), T0).check, 1);
    for (name, v) in [
        ("v", Value::Number(2.0)),
        ("type", Value::String("gossip".into())),
        ("from", Value::String("ed25519:short".into())),
        ("id", Value::String("not-a-ulid".into())),
        ("body", parse(r#"{"agent":"@board","envelope":{}}"#)),
    ] {
        let bad = resign(&a, &good, |m| set(m, name, v));
        assert_eq!(dropped(&bad, b.key_id(), T0).check, 1, "{name}");
    }

    // 3. addressed to someone else.
    assert_eq!(dropped(&good, c.key_id(), T0).check, 3);

    // 4. sig: tampered, or signed by another key claiming `from`.
    let tampered = good.replace("\"m1\"", "\"m9\"");
    assert_eq!(dropped(&tampered, b.key_id(), T0).check, 4);
    let forged = resign(&c, &good, |_| {});
    assert_eq!(dropped(&forged, b.key_id(), T0).check, 4);

    // 5. id time within 300 seconds.
    assert_eq!(dropped(&good, b.key_id(), T0 + 300_001).check, 5);
    assert_eq!(dropped(&good, b.key_id(), T0 - 300_001).check, 5);
    check_frame(good.as_bytes(), b.key_id(), T0 + 300_000).unwrap();

    // 7. a forward for another board than its envelope's.
    let other = resign(&a, &good, |m| {
        set(
            m,
            "board",
            Value::String("01JF3Q2Z8X5V7W9Y0A1B2C3D4F".into()),
        )
    });
    assert_eq!(dropped(&other, b.key_id(), T0).check, 7);

    // 9. an event for another board than its own.
    let wake = parse(&format!(
        r#"{{"v":1,"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4F","recipient":"bob","epoch":"{}","dseq":1,"seq":1,"kind":"message"}}"#,
        ulid(T0, 3)
    ));
    let event = a.sign(frame(
        FrameType::Event,
        a.key_id(),
        b.key_id(),
        BOARD_ID,
        &ulid(T0, 4),
        wake,
    ));
    assert_eq!(dropped(&event, b.key_id(), T0).check, 9);
}

#[test]
fn reply_and_query_bodies_are_checked() {
    let (a, b) = (machine(1), machine(2));
    for (kind, body) in [
        (FrameType::Result, r#"{"re":"x","receipt":{}}"#),
        (
            FrameType::Result,
            r#"{"re":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","receipt":{},"error":{"error":"x","message":"y"}}"#,
        ),
        (
            FrameType::Result,
            r#"{"re":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","receipt":1}"#,
        ),
        (
            FrameType::Answer,
            r#"{"re":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","error":{"error":"x"}}"#,
        ),
        (FrameType::Query, r#"{"tool":"home","agent":"bob"}"#),
        (
            FrameType::Query,
            r#"{"tool":"send","agent":"bob","args":{}}"#,
        ),
        (FrameType::Query, r#"{"tool":"inbox","agent":"bob"}"#),
        // No tool takes a nested argument.
        (
            FrameType::Query,
            r#"{"tool":"inbox","agent":"bob","args":{"limit":[1]}}"#,
        ),
        // A code this version of the protocol does not have.
        (
            FrameType::Result,
            r#"{"re":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","error":{"error":"teapot","message":"y"}}"#,
        ),
        (FrameType::Event, r#"{"v":1}"#),
    ] {
        let text = a.sign(frame(
            kind,
            a.key_id(),
            b.key_id(),
            BOARD_ID,
            &ulid(T0, 1),
            parse(body),
        ));
        assert_eq!(dropped(&text, b.key_id(), T0).check, 1, "{body}");
    }
}

/// What the home checks and answers is no reason to drop a frame: its sender
/// would hear nothing (section 12.5 check 1).
#[test]
fn a_bad_envelope_or_argument_does_not_drop_the_frame() {
    let (a, b) = (machine(1), machine(2));
    for (kind, body) in [
        (
            FrameType::Query,
            r#"{"tool":"inbox","agent":"bob","args":{"wait_ms":5}}"#,
        ),
        (
            FrameType::Query,
            r#"{"tool":"inbox","agent":"bob","args":{"limit":"x"}}"#,
        ),
        (
            FrameType::Forward,
            r#"{"agent":"bob","envelope":{"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","extra":1}}"#,
        ),
    ] {
        let id = ulid(T0, 1);
        let text = a.sign(frame(
            kind,
            a.key_id(),
            b.key_id(),
            BOARD_ID,
            &id,
            parse(body),
        ));
        assert!(
            check_frame(text.as_bytes(), b.key_id(), T0).is_ok(),
            "{body}"
        );
    }
}

/// A query frame from `a` to `b` with this body, checked by `b`.
fn checked_query(body: &str) -> Result<federation::Frame, Dropped> {
    let (a, b) = (machine(1), machine(2));
    let text = a.sign(frame(
        FrameType::Query,
        a.key_id(),
        b.key_id(),
        BOARD_ID,
        &ulid(T0, 1),
        parse(body),
    ));
    check_frame(text.as_bytes(), b.key_id(), T0)
}

/// A later version may add a tool that reads, so a query for one this version
/// does not have reaches the home, which refuses it.
#[test]
fn a_query_for_a_tool_of_a_later_version_does_not_drop_the_frame() {
    let longest = "a".repeat(64);
    for tool in ["later_tool", "x", "2", "_", &longest] {
        let body = format!(r#"{{"tool":"{tool}","agent":"bob","args":{{"role":"owner"}}}}"#);
        let got = checked_query(&body).unwrap_or_else(|e| panic!("{tool}: {e}"));
        assert_eq!(got.tool(), None, "{tool}");
        assert_eq!(got.tool_name(), Some(tool));
        assert_eq!(got.agent(), Some("bob"));
    }
    let got = checked_query(r#"{"tool":"ready","agent":"bob","args":{}}"#).unwrap();
    assert_eq!(got.tool(), Some(QueryTool::Ready));
    assert_eq!(got.tool_name(), Some("ready"));
}

#[test]
fn a_query_whose_tool_or_shape_no_version_has_drops_the_frame() {
    let long = "a".repeat(65);
    let names = [
        "",
        "Whoami",
        "who-ami",
        "who ami",
        "who.ami",
        "whoami\\n",
        "caf\u{e9}",
        &long,
        // Tools of this version that no query carries.
        "home",
        "send",
        "claim",
        "heartbeat",
        "transition",
        "link",
    ];
    let mut bodies: Vec<String> = names
        .iter()
        .map(|tool| format!(r#"{{"tool":"{tool}","agent":"bob","args":{{}}}}"#))
        .collect();
    bodies.extend(
        [
            r#"{"tool":7,"agent":"bob","args":{}}"#,
            r#"{"agent":"bob","args":{}}"#,
            // Only `home` goes without an agent.
            r#"{"tool":"whoami"}"#,
            r#"{"tool":"whoami","args":{}}"#,
            r#"{"tool":"whoami","agent":"bob"}"#,
            r#"{"tool":"whoami","agent":"@board","args":{}}"#,
            r#"{"tool":"whoami","agent":"bob","args":[]}"#,
            r#"{"tool":"whoami","agent":"bob","args":{"a":{}}}"#,
            r#"{"tool":"whoami","agent":"bob","args":{"a":[1]}}"#,
            r#"{"tool":"whoami","agent":"bob","args":{},"more":1}"#,
        ]
        .map(str::to_owned),
    );
    for body in bodies {
        let dropped = checked_query(&body).map(|f| f.body).unwrap_err();
        assert_eq!(dropped.check, 1, "{body}");
    }
}

/// The two that do drop it: an envelope or arguments that are no object
/// (check 1), and an envelope for another board, or for none (check 7).
#[test]
fn an_envelope_that_is_no_object_or_not_for_the_board_drops_the_frame() {
    let (a, b) = (machine(1), machine(2));
    for (kind, body, check) in [
        (
            FrameType::Query,
            r#"{"tool":"inbox","agent":"bob","args":"x"}"#,
            1,
        ),
        (FrameType::Forward, r#"{"agent":"bob","envelope":"x"}"#, 1),
        (FrameType::Forward, r#"{"agent":"bob","envelope":{}}"#, 7),
        (
            FrameType::Forward,
            r#"{"agent":"bob","envelope":{"board":7}}"#,
            7,
        ),
        (
            FrameType::Forward,
            r#"{"agent":"bob","envelope":{"board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4F"}}"#,
            7,
        ),
    ] {
        let id = ulid(T0, 1);
        let text = a.sign(frame(
            kind,
            a.key_id(),
            b.key_id(),
            BOARD_ID,
            &id,
            parse(body),
        ));
        assert_eq!(dropped(&text, b.key_id(), T0).check, check, "{body}");
    }
}

#[test]
fn a_replay_inside_the_window_is_seen() {
    let mut seen = Seen::new();
    let id = ulid(T0, 1);
    assert!(seen.insert("m", &id, T0));
    assert!(!seen.insert("m", &id, T0 + 599_999));
    assert!(seen.insert("other", &id, T0));
    // Remembered through 600 seconds, forgotten after; check 5 refuses the
    // id by then.
    assert!(!seen.insert("m", &id, T0 + 600_000));
    assert!(seen.insert("m", &id, T0 + 600_001));
    assert!(check_time(&id, T0 + 600_001).is_err());
    assert_eq!(seen.len(), 1);
}

#[test]
fn a_full_peer_is_dropped_until_its_ids_leave_the_window() {
    let mut seen = Seen::new();
    // The first id arrives alone, the rest a second later.
    assert!(seen.insert("m", &ulid(T0, 0), T0));
    for n in 1..MAX_SEEN_PER_PEER as u64 {
        assert!(seen.insert("m", &ulid(T0, n), T0 + 1_000));
    }
    let new = ulid(T0, MAX_SEEN_PER_PEER as u64);
    assert!(!seen.insert("m", &new, T0 + 1_000));
    assert_eq!(seen.len(), MAX_SEEN_PER_PEER);
    // Nothing was forgotten to make room, and other peers are not affected.
    assert!(!seen.insert("m", &ulid(T0, 0), T0 + 600_000));
    assert!(seen.insert("other", &new, T0 + 600_000));
    // One id leaves the window: there is room for one more.
    assert!(seen.insert("m", &new, T0 + 600_001));
    assert!(!seen.insert("m", &ulid(T0, 999_999), T0 + 600_001));
}

#[test]
fn replies_are_remembered_but_take_none_of_the_peers_room() {
    let mut seen = Seen::new();
    for n in 0..1_000 {
        assert!(seen.insert_reply("m", &ulid(T0, n), T0));
    }
    for n in 1_000..1_000 + MAX_SEEN_PER_PEER as u64 {
        assert!(seen.insert("m", &ulid(T0, n), T0 + 1));
    }
    // The peer's table is full, and it can still answer.
    assert!(!seen.insert("m", &ulid(T0, 900_000), T0 + 1));
    let reply = ulid(T0, 900_001);
    assert!(seen.insert_reply("m", &reply, T0 + 1));
    // Check 6 holds for replies, whichever way the id comes back.
    assert!(!seen.insert_reply("m", &reply, T0 + 1));
    assert!(!seen.insert_reply("m", &ulid(T0, 1_000), T0 + 1));
    // Replies leaving the window free no room for frames.
    assert!(!seen.insert("m", &ulid(T0, 900_000), T0 + 600_001));
    assert_eq!(seen.len(), MAX_SEEN_PER_PEER + 1);
    // An id seen in a reply is seen for a frame as well.
    assert!(seen.insert("m", &ulid(T0, 900_000), T0 + 600_002));
    seen.expire(T0 + 1_200_003);
    assert!(seen.is_empty());
    assert!(seen.insert_reply("m", &reply, T0));
    assert!(!seen.insert("m", &reply, T0));
}

#[test]
fn unknown_machines_share_one_small_part_of_the_table() {
    let mut seen = Seen::new();
    // A new machine for every id, the first a second before the rest.
    assert!(seen.insert_unknown("m0", &ulid(T0, 0), T0));
    for n in 1..MAX_SEEN_UNKNOWN as u64 {
        assert!(seen.insert_unknown(&format!("m{n}"), &ulid(T0, n), T0 + 1_000));
    }
    let new = ulid(T0, 900_000);
    assert!(!seen.insert_unknown("another", &new, T0 + 1_000));
    assert_eq!(seen.len(), MAX_SEEN_UNKNOWN);
    // Machines this one knows, and replies, have their own room.
    assert!(seen.insert("known", &new, T0 + 1_000));
    assert!(seen.insert_reply("another", &new, T0 + 1_000));
    // No id leaves early, and check 6 holds once the machine is known.
    assert!(!seen.insert_unknown("m0", &ulid(T0, 0), T0 + 600_000));
    assert!(!seen.insert("m0", &ulid(T0, 0), T0 + 600_000));
    // An id leaves the window: there is room for one more.
    assert!(seen.insert_unknown("m0", &ulid(T0, 1), T0 + 600_001));
    assert!(!seen.insert_unknown("m0", &ulid(T0, 2), T0 + 600_001));
}

#[test]
fn ids_leave_the_table_with_no_new_frame() {
    let mut seen = Seen::new();
    for n in 0..1_000 {
        assert!(seen.insert("m", &ulid(T0, n), T0));
    }
    seen.expire(T0 + 600_000);
    assert_eq!(seen.len(), 1_000);
    seen.expire(T0 + 600_001);
    assert!(seen.is_empty());
    assert!(seen.insert("m", &ulid(T0, 1), T0 + 600_001));
}

#[test]
fn the_table_drains_again_after_the_clock_is_set_back() {
    const HOUR: i64 = 3_600_000;
    let mut seen = Seen::new();
    // The clock ran an hour fast when this one arrived, and is then put right.
    let fast = ulid(T0 + HOUR, 1);
    assert!(seen.insert_unknown("m", &fast, T0 + HOUR));
    // Two ids a second, a tenth of what unknown machines may send, for longer
    // than the clock was ahead.
    let mut n = 1;
    for now in (T0..T0 + HOUR + 1_200_000).step_by(500) {
        n += 1;
        assert!(seen.insert_unknown("m", &ulid(now, n), now), "at {now}");
        assert!(seen.len() <= 1_202, "{} at {now}", seen.len());
        // Check 5 takes the first id again when the clock gets there.
        if check_time(&fast, now).is_ok() {
            assert!(!seen.insert_unknown("m", &fast, now), "at {now}");
        }
    }
}

#[test]
fn ids_from_before_the_clock_was_set_back_take_no_room_and_are_kept() {
    let back = T0 - 3_600_000;
    let mut seen = Seen::new();
    for n in 0..MAX_SEEN_UNKNOWN as u64 {
        assert!(seen.insert_unknown("m", &ulid(T0, n), T0));
    }
    for n in 0..MAX_SEEN_PER_PEER as u64 {
        assert!(seen.insert("known", &ulid(T0, n), T0));
    }
    // Two threads may read the clock in one order and get here in the other:
    // that frees nothing.
    assert!(!seen.insert_unknown("m", &ulid(T0, 900_000), T0 - 5));
    assert!(!seen.insert("known", &ulid(T0, 900_000), T0 - 5));
    // Set back by an hour, both have their full room again, and no more.
    for n in 0..MAX_SEEN_UNKNOWN as u64 {
        assert!(seen.insert_unknown("m", &ulid(back, n), back));
    }
    assert!(!seen.insert_unknown("m", &ulid(back, 900_000), back));
    assert!(seen.insert("known", &ulid(back, 1), back));
    // The new ids leave after 600 seconds, the old ones when the clock is
    // past them, and only the new ones give room back.
    let old = MAX_SEEN_UNKNOWN + MAX_SEEN_PER_PEER;
    seen.expire(back + 600_001);
    assert_eq!(seen.len(), old);
    assert!(!seen.insert_unknown("m", &ulid(T0, 1), T0));
    assert!(!seen.insert("known", &ulid(T0, 1), T0 + 600_000));
    for n in 0..MAX_SEEN_UNKNOWN as u64 {
        assert!(seen.insert_unknown("n", &ulid(T0, n), T0 + 600_000));
    }
    assert!(!seen.insert_unknown("n", &ulid(T0, 900_000), T0 + 600_000));
    seen.expire(T0 + 600_001);
    assert_eq!(seen.len(), MAX_SEEN_UNKNOWN);
    assert!(!seen.insert_unknown("n", &ulid(T0, 900_000), T0 + 600_001));
}

#[test]
fn a_future_dated_id_is_remembered_while_check_5_still_takes_it() {
    let mut seen = Seen::new();
    // Dated 300 seconds ahead of the clock that receives it.
    let id = ulid(T0 + 300_000, 1);
    check_time(&id, T0).unwrap();
    assert!(seen.insert("m", &id, T0));
    // 600 seconds later the id is exactly 300 seconds old: check 5 still
    // takes it, so the replay table must not have forgotten it.
    check_time(&id, T0 + 600_000).unwrap();
    assert!(!seen.insert("m", &id, T0 + 600_000));
}

#[test]
fn the_test_ulid_encodes_its_random_part_in_base_32() {
    assert!(ulid(T0, 1).ends_with("0001"));
    assert!(ulid(T0, 32).ends_with("0010"));
    assert!(ulid(T0, 1025).ends_with("0101"));
}

#[test]
fn ulid_time_is_decoded() {
    assert_eq!(ulid_ms(&ulid(T0, 5)), Some(T0));
    assert_eq!(
        ulid_ms("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
        Some(1_469_922_850_259)
    );
    assert_eq!(ulid_ms("nope"), None);
}

#[test]
fn a_result_receipt_must_verify_against_the_board_key() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    let receipt = parse(f.send(A, &msg("m1")).receipt());
    let result = |r: Value| {
        let text = home.sign(frame(
            FrameType::Result,
            home.key_id(),
            asker.key_id(),
            BOARD_ID,
            &ulid(T0, 2),
            federation::result_body(&ulid(T0, 1), Ok(r)),
        ));
        check_frame(text.as_bytes(), asker.key_id(), T0).unwrap()
    };
    let key = f.key();
    verify_reply(&result(receipt.clone()), &key, None).unwrap();
    let other = Board::new(BOARD_ID, Ed25519Signer::from_seed(&[8; 32])).unwrap();
    let wrong = caravanserai_core::Signer::key_id(other.signer());
    assert_eq!(
        verify_reply(&result(receipt.clone()), &wrong, None)
            .unwrap_err()
            .check,
        8
    );
    let Value::Object(mut m) = receipt else {
        unreachable!()
    };
    set(&mut m, "seq", Value::Number(99.0));
    assert_eq!(
        verify_reply(&result(Value::Object(m)), &key, None)
            .unwrap_err()
            .check,
        8
    );
}

#[test]
fn a_home_answer_must_carry_a_valid_record() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    let locator = format!("iroh:{}", home.key_id());
    let board = &f.board;
    let record = tx(&mut f.host, |h| board.home_record(h, &locator)).unwrap();
    let answer = |r: Value| {
        let text = home.sign(frame(
            FrameType::Answer,
            home.key_id(),
            asker.key_id(),
            BOARD_ID,
            &ulid(T0, 2),
            federation::answer_body(&ulid(T0, 1), Ok(r)),
        ));
        check_frame(text.as_bytes(), asker.key_id(), T0).unwrap()
    };
    let key = f.key();
    verify_reply(&answer(parse(&record)), &key, Some(QueryTool::Home)).unwrap();
    let forged = record.replace("\"since\":1", "\"since\":2");
    assert_eq!(
        verify_reply(&answer(parse(&forged)), &key, Some(QueryTool::Home))
            .unwrap_err()
            .check,
        8
    );
    // An error answer carries no signature to check.
    let no = Refusal::new("wrong_board", "no record");
    let text = home.sign(frame(
        FrameType::Answer,
        home.key_id(),
        asker.key_id(),
        BOARD_ID,
        &ulid(T0, 3),
        federation::answer_body(&ulid(T0, 1), Err(&no)),
    ));
    let err = check_frame(text.as_bytes(), asker.key_id(), T0).unwrap();
    verify_reply(&err, &key, Some(QueryTool::Home)).unwrap();
}

#[test]
fn an_answer_has_the_shape_of_the_tool_that_was_asked() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    f.send(A, &msg("m1")).receipt();
    let key = f.key();
    let check = |tool: QueryTool, result: Value| {
        let text = answer_frame(&home, asker.key_id(), result);
        let frame = check_frame(text.as_bytes(), asker.key_id(), T0).unwrap();
        verify_reply(&frame, &key, Some(tool))
    };
    // What the board itself answers passes, for its own tool only.
    let inbox = query(&mut f, asker.key_id(), B, QueryTool::Inbox, "{}").unwrap();
    assert_eq!(items(&inbox), 1);
    let epoch = text(get(&inbox, &["epoch"])).to_owned();
    let ack = query(
        &mut f,
        asker.key_id(),
        B,
        QueryTool::Ack,
        &format!(r#"{{"epoch":"{epoch}","through":0}}"#),
    )
    .unwrap();
    let ready = ready_value(&[ReadyCard {
        id: "T1".into(),
        generation: 1,
        title: "t".into(),
        owner: A.into(),
    }]);
    f.host.allow(A, "carol", "card.notify");
    card_for_bob(
        &mut f,
        "T1",
        r#"{"title":"t","reviewer":"carol","body":{}}"#,
    );
    let card = query(
        &mut f,
        asker.key_id(),
        B,
        QueryTool::GetCard,
        r#"{"card_id":"T1"}"#,
    )
    .unwrap();
    let whoami = query(&mut f, asker.key_id(), B, QueryTool::Whoami, "{}").unwrap();
    let list = query(&mut f, asker.key_id(), B, QueryTool::ListCards, "{}").unwrap();
    let real = [
        (QueryTool::ListCards, list),
        (QueryTool::GetCard, card),
        (QueryTool::Whoami, whoami),
        (QueryTool::Inbox, inbox),
        (QueryTool::Ack, ack),
        (QueryTool::Ready, ready),
    ];
    for (tool, _) in &real {
        for (of, result) in &real {
            let got = check(*tool, result.clone());
            assert_eq!(got.is_ok(), tool == of, "{tool:?} answered with {of:?}");
        }
    }
    for (tool, result) in [
        (QueryTool::Inbox, r#"{"epoch":"EP","cursor":0,"items":[]}"#),
        (
            QueryTool::Inbox,
            r#"{"epoch":"EPOCH","cursor":-1,"items":[]}"#,
        ),
        (
            QueryTool::Inbox,
            r#"{"epoch":"EPOCH","cursor":0,"items":{}}"#,
        ),
        (QueryTool::Inbox, r#"{"epoch":"EPOCH","cursor":0}"#),
        (
            QueryTool::Inbox,
            r#"{"epoch":"EPOCH","cursor":0,"items":[{"dseq":0,"envelope":{},"receipt":{}}]}"#,
        ),
        (
            QueryTool::Inbox,
            r#"{"epoch":"EPOCH","cursor":0,"items":[{"dseq":1,"envelope":{}}]}"#,
        ),
        (QueryTool::Ack, r#"{"epoch":"EPOCH","cursor":1.5}"#),
        (QueryTool::Ack, r#"{"epoch":"EPOCH","cursor":1,"x":1}"#),
        (QueryTool::Ready, r#"{"cards":[{"id":"T1"}]}"#),
        (
            QueryTool::Ready,
            r#"{"cards":[{"id":"T1","generation":0,"title":"t","owner":"alice"}]}"#,
        ),
        (
            QueryTool::Ready,
            r#"{"cards":[{"id":"T1","generation":1,"title":"t","owner":"@board"}]}"#,
        ),
    ] {
        let result = result.replace("EPOCH", &epoch);
        assert_eq!(
            check(tool, parse(&result)).unwrap_err().check,
            8,
            "{result}"
        );
    }
}

#[test]
fn a_ready_answer_stays_within_the_federation_limit() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    for k in ["card.create", "card.claim"] {
        f.host.allow(A, "@board", k);
        f.host.allow(B, "@board", k);
    }
    // Two cards whose titles are each over half the frame limit once
    // escaped, though each is only 40,000 characters.
    // Each \u0001 is one character but six canonical bytes.
    let title = "\\u0001".repeat(40_000);
    for id in ["T1", "T2"] {
        f.send(
            A,
            &card_env(
                &format!("create-{id}"),
                "card.create",
                &format!(r#"{{"id":"{id}"}}"#),
                &format!(r#"{{"title":"{title}","owner":"alice"}}"#),
            ),
        )
        .receipt();
    }
    let ready = query(&mut f, asker.key_id(), B, QueryTool::Ready, "{}").unwrap();
    match get(&ready, &["cards"]) {
        Value::Array(c) => assert_eq!(c.len(), 1),
        other => panic!("{other:?}"),
    }
    let answer = answer_frame(&home, asker.key_id(), ready);
    assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
    check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();
}

#[test]
fn a_list_cards_answer_has_every_member_and_no_other() {
    let f = messaging();
    let (home, asker) = (machine(1), machine(2));
    let key = f.key();
    let check = |result: &str| {
        let text = answer_frame(&home, asker.key_id(), parse(result));
        let frame = check_frame(text.as_bytes(), asker.key_id(), T0).unwrap();
        verify_reply(&frame, &key, Some(QueryTool::ListCards))
    };
    let full = r#"{"cards":[{"id":"T1","state":"input-required","generation":2,"title":"t","owner":"alice","reviewer":"carol","holder":"bob","awaiting":"review"}],"next":"T1"}"#;
    check(full).unwrap();
    for optional in [
        r#","next":"T1""#,
        r#","reviewer":"carol""#,
        r#","holder":"bob""#,
        r#","awaiting":"review""#,
    ] {
        check(&full.replace(optional, "")).unwrap();
    }
    for (from, to) in [
        (r#""next":"T1""#, r#""next":"a b""#),
        (r#""next":"T1""#, r#""next":null"#),
        (r#""next":"T1""#, r#""more":true"#),
        (r#""cards":["#, r#""list":["#),
        (r#""id":"T1","#, ""),
        (r#""state":"input-required","#, ""),
        ("input-required", "paused"),
        (r#""generation":2"#, r#""generation":0"#),
        (r#""title":"t","#, ""),
        (r#""title":"t""#, r#""title":1"#),
        (r#""owner":"alice","#, ""),
        (r#""holder":"bob""#, r#""holder":null"#),
        (r#""awaiting":"review""#, r#""awaiting":"tea""#),
        // What only get_card has.
        (r#""title":"t""#, r#""title":"t","body":{}"#),
        (r#""title":"t""#, r#""title":"t","lease_epoch":1"#),
        (r#""title":"t""#, r#""title":"t","prerequisites":[]"#),
    ] {
        let bad = full.replace(from, to);
        assert_ne!(bad, full, "{from}");
        assert_eq!(check(&bad).unwrap_err().check, 8, "{bad}");
    }
}

#[test]
fn a_whoami_answer_has_every_member_and_no_other() {
    let f = messaging();
    let (home, asker) = (machine(1), machine(2));
    let key = f.key();
    let check = |result: &str| {
        let text = answer_frame(&home, asker.key_id(), parse(result));
        let frame = check_frame(text.as_bytes(), asker.key_id(), T0).unwrap();
        verify_reply(&frame, &key, Some(QueryTool::Whoami))
    };
    let full = r#"{"agent":"bob","board":"01JF3Q2Z8X5V7W9Y0A1B2C3D4E","inbox":{"cursor":1,"waiting":2},"edges":[{"action":"send:message","resource":"alice"}],"complete":true}"#;
    check(full).unwrap();
    for (from, to) in [
        (r#","complete":true"#, ""),
        (r#""complete":true"#, r#""complete":true,"peer":"bob""#),
        (r#""complete":true"#, r#""complete":1"#),
        (r#""agent":"bob","#, ""),
        (r#""agent":"bob""#, r#""agent":"@board""#),
        ("01JF3Q2Z8X5V7W9Y0A1B2C3D4E", "here"),
        (r#""cursor":1"#, r#""cursor":-1"#),
        (r#","waiting":2"#, ""),
        (r#""waiting":2"#, r#""waiting":2,"epoch":"e""#),
        (r#"[{"action":"send:message","resource":"alice"}]"#, "{}"),
        (
            r#""resource":"alice""#,
            r#""resource":"alice","subject":"bob""#,
        ),
        (r#","resource":"alice""#, ""),
        ("send:message", "message"),
        ("send:message", "send:card.expire"),
        (r#""resource":"alice""#, r#""resource":"a b""#),
    ] {
        let bad = full.replace(from, to);
        assert_ne!(bad, full, "{from}");
        assert_eq!(check(&bad).unwrap_err().check, 8, "{bad}");
    }
}

#[test]
fn a_get_card_answer_has_every_member_a_card_must_and_no_other() {
    let f = messaging();
    let (home, asker) = (machine(1), machine(2));
    let key = f.key();
    let check = |result: &str| {
        let text = answer_frame(&home, asker.key_id(), parse(result));
        let frame = check_frame(text.as_bytes(), asker.key_id(), T0).unwrap();
        verify_reply(&frame, &key, Some(QueryTool::GetCard))
    };
    let full = r#"{"id":"T1","state":"input-required","generation":2,"lease_epoch":1,"owner":"alice","reviewer":"carol","holder":"bob","lease_expires_at":5,"awaiting":"review","title":"t","body":{"a":1},"prerequisites":[{"card":"P","on_failure":"block"}],"more_prerequisites":true}"#;
    check(full).unwrap();
    for (from, to) in [
        (r#""id":"T1","#, ""),
        (r#""title":"t","#, ""),
        (r#""lease_epoch":1,"#, ""),
        (r#"[{"card":"P","on_failure":"block"}]"#, "{}"),
        (r#""id":"T1""#, r#""id":"a b""#),
        ("input-required", "paused"),
        (r#""generation":2"#, r#""generation":0"#),
        (r#""lease_expires_at":5"#, r#""lease_expires_at":"5""#),
        (r#""owner":"alice""#, r#""owner":"@board""#),
        (r#""holder":"bob""#, r#""holder":null"#),
        (r#""awaiting":"review""#, r#""awaiting":"lunch""#),
        (r#"{"a":1}"#, r#""text""#),
        (r#""on_failure":"block""#, r#""on_failure":"retry""#),
        (
            r#""more_prerequisites":true"#,
            r#""more_prerequisites":false"#,
        ),
        (r#""title":"t""#, r#""title":"t","extra":1"#),
    ] {
        let bad = full.replace(from, to);
        assert_ne!(bad, full);
        assert_eq!(check(&bad).unwrap_err().check, 8, "{bad}");
    }
}

/// A message to bob whose envelope nests 32 deep, the most the board takes.
fn deepest(id: &str) -> String {
    // envelope 1, payload 2, d 3 .. 32.
    let d = format!("{}{{}}{}", r#"{"a":"#.repeat(29), "}".repeat(29));
    env(id, B, "message", "", &format!(r#"{{"text":"hi","d":{d}}}"#))
}

#[test]
fn the_deepest_envelope_still_crosses_in_a_forward_and_an_answer() {
    let mut f = messaging();
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), A);
    f.host.peer_allow(asker.key_id(), B);

    let forward = asker.sign(frame(
        FrameType::Forward,
        asker.key_id(),
        home.key_id(),
        BOARD_ID,
        &ulid(T0, 1),
        federation::forward_body(A, parse(&deepest("m1"))),
    ));
    let got = check_frame(forward.as_bytes(), home.key_id(), T0).unwrap();
    let envelope = caravanserai_core::jcs::canonicalize(got.envelope().unwrap()).unwrap();
    f.forward(asker.key_id(), A, &envelope).receipt();

    let inbox = query(&mut f, asker.key_id(), B, QueryTool::Inbox, "{}").unwrap();
    assert_eq!(items(&inbox), 1);
    let answer = answer_frame(&home, asker.key_id(), inbox);
    check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();

    // A frame past its own limit is still dropped.
    let past = format!(
        r#"{{"v":1,"pad":{}{{}}{}}}"#,
        "[".repeat(federation::FRAME_DEPTH),
        "]".repeat(federation::FRAME_DEPTH)
    );
    assert_eq!(dropped(&past, asker.key_id(), T0).check, 1);
}

#[test]
fn a_ready_answer_keeps_every_card_that_fits_with_one_wrapper() {
    let mut f = messaging();
    let asker = machine(2);
    f.host.peer_allow(asker.key_id(), B);
    for k in ["card.create", "card.claim"] {
        f.host.allow(A, "@board", k);
        f.host.allow(B, "@board", k);
    }
    // Pick the second title so the whole answer result is 5 bytes under
    // the budget: both cards fit, but only if the wrapper counts once.
    let card = |id: &str, len: usize| ReadyCard {
        id: id.into(),
        generation: 1,
        title: "t".repeat(len),
        owner: A.into(),
    };
    let size = |b: usize| {
        caravanserai_core::jcs::canonicalize(&ready_value(&[card("T1", 200_000), card("T2", b)]))
            .unwrap()
            .len()
    };
    let second = 1 + (federation::QUERY_INBOX_BYTES - 5 - size(1));
    assert_eq!(size(second), federation::QUERY_INBOX_BYTES - 5);
    for (id, len) in [("T1", 200_000), ("T2", second)] {
        f.send(
            A,
            &card_env(
                &format!("create-{id}"),
                "card.create",
                &format!(r#"{{"id":"{id}"}}"#),
                &format!(r#"{{"title":"{}","owner":"alice"}}"#, "t".repeat(len)),
            ),
        )
        .receipt();
    }
    let ready = query(&mut f, asker.key_id(), B, QueryTool::Ready, "{}").unwrap();
    match get(&ready, &["cards"]) {
        Value::Array(c) => assert_eq!(c.len(), 2),
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_largest_inbox_item_fits_an_answer() {
    // The longest sender and message_id, and a payload of characters that
    // escape to six canonical bytes each, close to the envelope limit.
    let sender = "a".repeat(256);
    let mut f = Fixture::new();
    f.host.allow(&sender, B, "message");
    let (home, asker) = (machine(1), machine(2));
    f.host.peer_allow(asker.key_id(), B);
    let id = "m".repeat(128);
    let text = "\\u0001".repeat(43_000);
    f.send(
        &sender,
        &env(&id, B, "message", "", &format!(r#"{{"text":"{text}"}}"#)),
    )
    .receipt();
    let inbox = query(&mut f, asker.key_id(), B, QueryTool::Inbox, "{}").unwrap();
    assert_eq!(items(&inbox), 1);
    let answer = answer_frame(&home, asker.key_id(), inbox);
    assert!(answer.len() > 258_000, "{} bytes", answer.len());
    assert!(answer.len() <= MAX_FRAME_BYTES, "{} bytes", answer.len());
    check_frame(answer.as_bytes(), asker.key_id(), T0).unwrap();
}
