//! A board's home (spec/v1.md section 12): home records, `board.move`, the
//! `moved` refusal, and export and verified import (section 16 items 20, 21).

mod common;

use caravanserai_core::jcs::{self, Value};
use caravanserai_core::{
    Board, EXPORT_DOMAIN, Ed25519Signer, Error, HOME_DOMAIN, Host, RECEIPT_DOMAIN, Refusal, Sent,
    Signer, b64url, b64url_decode, hash, verify_chain,
};
use common::*;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};

const A: &str = "alice";
const B: &str = "bob";
const OLD: &str = "https://old.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const NEW: &str = "https://new.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

fn messaging() -> Fixture {
    let mut f = Fixture::new();
    f.host.allow(A, B, "message");
    f.host.allow(B, A, "message");
    f
}

fn msg(id: &str) -> String {
    env(id, B, "message", "", r#"{"text":"hi"}"#)
}

fn home(f: &mut Fixture, locator: &str) -> String {
    let board = &f.board;
    tx(&mut f.host, |h| board.home_record(h, locator)).unwrap()
}

fn do_move(f: &mut Fixture, locator: &str) -> Result<(String, String), Error> {
    let board = &f.board;
    let (c, record) = tx(&mut f.host, |h| board.move_to(h, locator, None))?;
    f.receipts.push(c.receipt.clone());
    Ok((c.receipt, record))
}

fn export(f: &mut Fixture) -> Value {
    let board = &f.board;
    tx(&mut f.host, |h| board.export(h)).unwrap()
}

/// A fresh store for the same board, with the given seed.
fn new_home(seed: u8) -> (TestHost, Board<Ed25519Signer>) {
    let mut host = TestHost::new();
    let board = Board::new(BOARD_ID, Ed25519Signer::from_seed(&[seed; 32])).unwrap();
    tx(&mut host, |h| board.init(h, &[9; 16])).unwrap();
    host.allow(A, B, "message");
    host.allow(B, A, "message");
    (host, board)
}

fn import(
    host: &mut TestHost,
    board: &Board<Ed25519Signer>,
    dump: &Value,
    locator: &str,
) -> Result<String, Error> {
    tx(host, |h| board.import(h, dump, locator))
}

/// Sign an altered export again with the key of `seed`, so the checks behind
/// the signature are reached.
fn resign(dump: &mut Value, seed: u8) {
    let Value::Object(m) = dump else { panic!() };
    m.retain(|(k, _)| k != "sig");
    let mut statement = m.clone();
    let tables = statement.iter_mut().find(|(k, _)| k == "tables").unwrap();
    tables.1 = Value::String(hash(&tables.1));
    let mut message = EXPORT_DOMAIN.to_vec();
    message.extend_from_slice(
        jcs::canonicalize(&Value::Object(statement))
            .unwrap()
            .as_bytes(),
    );
    let sig = SigningKey::from_bytes(&[seed; 32]).sign(&message);
    m.push(("sig".into(), Value::String(b64url(&sig.to_bytes()))));
}

/// Verify a home record against a board key (section 12.3).
fn verify_record(record: &str, key: &str) -> Value {
    let v = parse(record);
    let Value::Object(members) = &v else { panic!() };
    let body = Value::Object(
        members
            .iter()
            .filter(|(k, _)| k != "sig")
            .cloned()
            .collect(),
    );
    let mut message = HOME_DOMAIN.to_vec();
    message.extend_from_slice(jcs::canonicalize(&body).unwrap().as_bytes());
    let sig: [u8; 64] = b64url_decode(text(get(&v, &["sig"])))
        .unwrap()
        .try_into()
        .unwrap();
    let pk: [u8; 32] = b64url_decode(key.strip_prefix("ed25519:").unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    VerifyingKey::from_bytes(&pk)
        .unwrap()
        .verify_strict(&message, &Signature::from_bytes(&sig))
        .expect("home record signature verifies");
    assert_eq!(text(get(&v, &["key"])), key);
    v
}

/// A bad_request refusal whose message contains `why`.
fn refused_because(e: Error, why: &str) -> Refusal {
    match e {
        Error::Refused(r) => {
            assert_eq!(r.code, "bad_request", "{}", r.message);
            assert!(
                r.message.contains(why),
                "{:?} does not say {why:?}",
                r.message
            );
            r
        }
        Error::Host(h) => panic!("host error: {h}"),
    }
}

fn refusal_code(e: Error) -> &'static str {
    match e {
        Error::Refused(r) => r.code,
        Error::Host(h) => panic!("host error: {h}"),
    }
}

#[test]
fn a_new_home_signs_a_record_from_seq_1_and_keeps_it() {
    let mut f = messaging();
    let record = home(&mut f, OLD);
    let v = verify_record(&record, &f.key());
    assert_eq!(text(get(&v, &["home"])), OLD);
    assert_eq!(num(get(&v, &["since"])), 1);
    assert_eq!(text(get(&v, &["board"])), BOARD_ID);
    // Stored: a later call returns the same bytes, whatever locator it names.
    assert_eq!(home(&mut f, NEW), record);
}

#[test]
fn a_home_record_needs_a_locator() {
    let mut f = messaging();
    let board = &f.board;
    for bad in [
        "http://old.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
        "https://old.example/x",
        "https://a@b/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E",
        "iroh:ed25519:AB",
        "",
    ] {
        let e = tx(&mut f.host, |h| board.home_record(h, bad)).unwrap_err();
        assert_eq!(refusal_code(e), "bad_request", "{bad}");
    }
}

#[test]
fn a_client_cannot_send_board_move() {
    let mut f = messaging();
    f.host.allow(A, "@board", "board.move");
    let out = f.send(
        A,
        &env(
            "m1",
            "@board",
            "board.move",
            "",
            &format!(r#"{{"home":"{NEW}"}}"#),
        ),
    );
    assert_eq!(out.code(), "bad_envelope");
}

#[test]
fn a_move_is_the_last_write_and_everything_after_is_moved() {
    let mut f = messaging();
    f.send(A, &msg("m1")).receipt();
    home(&mut f, OLD);
    let (receipt, record) = do_move(&mut f, NEW).unwrap();

    let r = parse(&receipt);
    assert_eq!(num(get(&r, &["seq"])), 2);
    assert_eq!(text(get(&r, &["message_id"])), "board.move.2");
    assert_eq!(text(get(&r, &["sender"])), "@board");
    assert_eq!(get(&r, &["card"]), &Value::Null, "board.move names no card");
    // No deliveries for a move.
    assert_eq!(
        f.query_one("SELECT COUNT(*) FROM deliveries WHERE seq = 2")[0].int(),
        Some(0)
    );

    // The record now points at the new home, from the next seq.
    let v = verify_record(&record, &f.key());
    assert_eq!(text(get(&v, &["home"])), NEW);
    assert_eq!(num(get(&v, &["since"])), 3);
    assert_eq!(home(&mut f, OLD), record);

    // Every write and every tool read is refused with moved.
    let out = f.send(A, &msg("m2"));
    assert_eq!(out.code(), "moved");
    assert_eq!(text(&out.detail("home")), NEW);
    // Even a retry of a stored envelope: the new home answers that one.
    assert_eq!(f.send(A, &msg("m1")).code(), "moved");
    let board = &f.board;
    let e = tx(&mut f.host, |h| board.inbox(h, B, None)).unwrap_err();
    assert_eq!(refusal_code(e), "moved");
    let e = tx(&mut f.host, |h| board.ready(h, B, None)).unwrap_err();
    assert_eq!(refusal_code(e), "moved");
    let e = tx(&mut f.host, |h| board.ack(h, B, "x", 0)).unwrap_err();
    assert_eq!(refusal_code(e), "moved");
    // A second move is refused too: the board never commits two.
    assert_eq!(refusal_code(do_move(&mut f, OLD).unwrap_err()), "moved");

    // The chain, move included, still verifies.
    let envs: Vec<Value> = f
        .host
        .sql("SELECT envelope FROM messages ORDER BY seq", &[])
        .unwrap()
        .iter()
        .map(|r| parse(r[0].text().unwrap()))
        .collect();
    verify_chain(&f.receipt_values(), &f.key(), Some(&envs)).unwrap();
}

#[test]
fn a_move_to_its_own_locator_or_a_bad_one_is_refused() {
    let mut f = messaging();
    home(&mut f, OLD);
    assert_eq!(
        refusal_code(do_move(&mut f, OLD).unwrap_err()),
        "bad_request"
    );
    assert_eq!(
        refusal_code(do_move(&mut f, "https://new.example/").unwrap_err()),
        "bad_request"
    );
    // A locator for another board, and one with no usable port.
    refused_because(
        do_move(
            &mut f,
            "https://new.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4F",
        )
        .unwrap_err(),
        "names another board",
    );
    refused_because(
        do_move(&mut f, &NEW.replace("new.example", "new.example:99999")).unwrap_err(),
        "not a home locator",
    );
    assert!(f.board.moved(&mut f.host).unwrap().is_none());
}

#[test]
fn a_move_waits_for_queued_cascades() {
    let mut f = Fixture::new();
    for k in ["card.create", "card.claim", "card.transition"] {
        f.host.allow(A, "@board", k);
    }
    f.send(
        A,
        &card_env("c-p", "card.create", r#"{"id":"P"}"#, r#"{"title":"p"}"#),
    )
    .receipt();
    f.send(
        A,
        &card_env(
            "c-d",
            "card.create",
            r#"{"id":"D"}"#,
            r#"{"title":"d","prerequisites":[{"card":"P","on_failure":"cancel"}]}"#,
        ),
    )
    .receipt();
    f.send(
        A,
        &card_env(
            "claim-p",
            "card.claim",
            r#"{"id":"P","generation":1}"#,
            "{}",
        ),
    )
    .receipt();
    // Fail P without draining, so D's cascade stays queued.
    let fail = parse(&card_env(
        "fail-p",
        "card.transition",
        r#"{"id":"P","generation":2,"lease_epoch":1}"#,
        r#"{"to":"failed"}"#,
    ));
    let board = &f.board;
    match tx(&mut f.host, |h| board.send(h, A, &fail)).unwrap() {
        Sent::Committed(c) => assert!(c.cascades),
        other => panic!("{other:?}"),
    }
    assert_eq!(
        refusal_code(do_move(&mut f, NEW).unwrap_err()),
        "bad_request"
    );
    f.drain_cascades();
    do_move(&mut f, NEW).unwrap();
}

#[test]
fn only_a_moved_board_exports() {
    let mut f = messaging();
    let board = &f.board;
    let e = tx(&mut f.host, |h| board.export(h)).unwrap_err();
    assert_eq!(refusal_code(e), "bad_request");
}

#[test]
fn the_new_home_continues_the_chain_and_answers_old_retries() {
    let mut f = messaging();
    let first = f.send(A, &msg("m1")).receipt().to_owned();
    f.send(B, &env("m2", A, "message", "", "{}")).receipt();
    let (move_receipt, _) = do_move(&mut f, NEW).unwrap();
    let dump = export(&mut f);

    let (mut host, board) = new_home(7);
    let record = import(&mut host, &board, &dump, NEW).unwrap();
    let v = verify_record(&record, &board.signer().key_id());
    assert_eq!(text(get(&v, &["home"])), NEW);
    assert_eq!(num(get(&v, &["since"])), 4);
    assert!(board.moved(&mut host).unwrap().is_none());

    // A write sent before the move, retried here: its original receipt.
    let m1 = parse(&msg("m1"));
    match tx(&mut host, |h| board.send(h, A, &m1)).unwrap() {
        Sent::Duplicate(r) => assert_eq!(r, first),
        other => panic!("{other:?}"),
    }
    // The inbox carried over, under the same delivery epoch.
    let inbox = tx(&mut host, |h| board.inbox(h, B, None)).unwrap();
    assert_eq!(inbox.items.len(), 1);
    let old_epoch = f.query_one("SELECT v FROM meta WHERE k = 'epoch'")[0]
        .text()
        .unwrap()
        .to_owned();
    assert_eq!(inbox.epoch, old_epoch);

    // A new write continues from the move.
    let m3 = parse(&msg("m3"));
    let Sent::Committed(c) = tx(&mut host, |h| board.send(h, A, &m3)).unwrap() else {
        panic!()
    };
    let r = parse(&c.receipt);
    assert_eq!(num(get(&r, &["seq"])), 4);
    let move_body = {
        let Value::Object(m) = parse(&move_receipt) else {
            panic!()
        };
        Value::Object(m.into_iter().filter(|(k, _)| k != "sig").collect())
    };
    assert_eq!(
        text(get(&r, &["prev"])),
        format!(
            "sha256:{}",
            sha256_hex(jcs::canonicalize(&move_body).unwrap().as_bytes())
        )
    );

    // The whole chain verifies at the new home.
    let rows = host
        .sql("SELECT r.body, m.envelope FROM receipts r JOIN messages m ON m.seq = r.seq ORDER BY r.seq", &[])
        .unwrap();
    let receipts: Vec<Value> = rows.iter().map(|r| parse(r[0].text().unwrap())).collect();
    let envs: Vec<Value> = rows.iter().map(|r| parse(r[1].text().unwrap())).collect();
    verify_chain(&receipts, &board.signer().key_id(), Some(&envs)).unwrap();
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[test]
fn import_refuses_what_it_cannot_verify() {
    let mut f = messaging();
    f.send(A, &msg("m1")).receipt();
    do_move(&mut f, NEW).unwrap();
    let dump = export(&mut f);

    // A locator other than the one the move names.
    let (mut host, board) = new_home(7);
    refused_because(
        import(&mut host, &board, &dump, OLD).unwrap_err(),
        "not a board.move naming this home",
    );
    // Nothing was written by the refused import.
    assert_eq!(
        host.sql("SELECT COUNT(*) FROM messages", &[]).unwrap()[0][0].int(),
        Some(0)
    );

    // Another board key: check 1 fails.
    let (mut host, board) = new_home(8);
    let r = refused_because(
        import(&mut host, &board, &dump, NEW).unwrap_err(),
        "check 1",
    );
    assert!(
        r.details
            .iter()
            .any(|(k, v)| k == "check" && *v == Value::Number(1.0))
    );

    // A tampered envelope: its hash no longer matches.
    let canonical = jcs::canonicalize(&dump).unwrap();
    let tampered = canonical.replace(r#"\"text\":\"hi\""#, r#"\"text\":\"ho\""#);
    assert_ne!(tampered, canonical);
    let mut tampered = parse(&tampered);
    resign(&mut tampered, 7);
    let (mut host, board) = new_home(7);
    refused_because(
        import(&mut host, &board, &tampered, NEW).unwrap_err(),
        "hash does not match its envelope",
    );

    // A message row whose lookup columns disagree with its envelope.
    let mut dump2 = parse(&canonical);
    if let Value::Object(m) = &mut dump2
        && let Some((_, Value::Object(tables))) = m.iter_mut().find(|(k, _)| k == "tables")
        && let Some((_, Value::Array(rows))) = tables.iter_mut().find(|(k, _)| k == "messages")
        && let Some(Value::Array(cells)) = rows.first_mut()
    {
        cells[2] = Value::String("not-m1".into());
    }
    resign(&mut dump2, 7);
    let (mut host, board) = new_home(7);
    refused_because(
        import(&mut host, &board, &dump2, NEW).unwrap_err(),
        "columns do not match its envelope",
    );

    // Another board's chain, with the export relabelled for this board:
    // the same key, but every write names the other board.
    const OTHER: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let mut dump3 = parse(&canonical);
    if let Value::Object(m) = &mut dump3
        && let Some((_, v)) = m.iter_mut().find(|(k, _)| k == "board")
    {
        *v = Value::String(OTHER.into());
    }
    resign(&mut dump3, 7);
    let mut host = TestHost::new();
    let other = Board::new(OTHER, Ed25519Signer::from_seed(&[7; 32])).unwrap();
    tx(&mut host, |h| other.init(h, &[9; 16])).unwrap();
    let other_new = NEW.replace(BOARD_ID, OTHER);
    refused_because(
        import(&mut host, &other, &dump3, &other_new).unwrap_err(),
        "write 1 is for another board",
    );

    // A store that already has writes.
    let (mut host, board) = new_home(7);
    let m = parse(&msg("x"));
    tx(&mut host, |h| board.send(h, A, &m)).unwrap();
    refused_because(
        import(&mut host, &board, &dump, NEW).unwrap_err(),
        "freshly initialized store",
    );
}

#[test]
fn a_move_from_its_own_locator_is_refused_before_any_record() {
    // No home record yet: the host passes its own locator as `from`.
    let mut f = messaging();
    let board = &f.board;
    let err = tx(&mut f.host, |h| board.move_to(h, OLD, Some(OLD))).unwrap_err();
    refused_because(err, "already lives at that locator");
    // A `from` that disagrees with the stored home is refused too.
    home(&mut f, OLD);
    let board = &f.board;
    let err = tx(&mut f.host, |h| board.move_to(h, NEW, Some(NEW))).unwrap_err();
    refused_because(err, "not this board's home locator");
    assert!(board.moved(&mut f.host).unwrap().is_none());
    // The right `from` moves it.
    tx(&mut f.host, |h| board.move_to(h, NEW, Some(OLD))).unwrap();
}

#[test]
fn a_lease_timer_after_the_move_is_refused_with_moved() {
    let mut f = messaging();
    do_move(&mut f, NEW).unwrap();
    let board = &f.board;
    let err = tx(&mut f.host, |h| board.expire(h, "any")).unwrap_err();
    assert_eq!(refusal_code(err), "moved");
}

#[test]
fn an_export_without_a_move_at_its_end_is_refused() {
    // Build an export by hand from a board that never moved: its last write
    // is not a board.move, so a new home must not continue it.
    let mut f = messaging();
    f.send(A, &msg("m1")).receipt();
    do_move(&mut f, NEW).unwrap();
    let mut dump = export(&mut f);
    if let Value::Object(m) = &mut dump
        && let Some((_, Value::Object(tables))) = m.iter_mut().find(|(k, _)| k == "tables")
    {
        for (_, rows) in tables.iter_mut() {
            if let Value::Array(rows) = rows {
                rows.retain(
                    |r| !matches!(r, Value::Array(c) if c.first() == Some(&Value::Number(2.0))),
                );
            }
        }
    }
    resign(&mut dump, 7);
    let (mut host, board) = new_home(7);
    refused_because(
        import(&mut host, &board, &dump, NEW).unwrap_err(),
        "not a board.move naming this home",
    );
}

#[test]
fn a_reader_follows_the_records_to_the_new_home() {
    use caravanserai_core::{HomeChoice, choose_home, verify_home_record};
    const ID: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    let mut f = messaging();
    let key = f.board.signer().key_id();
    let before = home(&mut f, OLD);
    f.send(A, &msg("m1")).receipt();
    let (_, after) = do_move(&mut f, NEW).unwrap();

    // The records a home signs pass the client-side check (section 12.3).
    assert_eq!(verify_home_record(&before, &key, ID).unwrap().home, OLD);
    let r = verify_home_record(&after, &key, ID).unwrap();
    assert_eq!((r.home.as_str(), r.since), (NEW, 3));
    match choose_home([after.as_str(), before.as_str()], &key, ID) {
        HomeChoice::Home(r) => assert_eq!(r.home, NEW),
        other => panic!("{other:?}"),
    }
}

/// The rows of one exported table.
fn rows<'a>(dump: &'a mut Value, table: &str) -> &'a mut Vec<Value> {
    let Value::Object(m) = dump else { panic!() };
    let Some((_, Value::Object(tables))) = m.iter_mut().find(|(k, _)| k == "tables") else {
        panic!()
    };
    match tables.iter_mut().find(|(k, _)| k == table) {
        Some((_, Value::Array(rows))) => rows,
        _ => panic!("no {table}"),
    }
}

fn set(dump: &mut Value, name: &str, value: Value) {
    let Value::Object(m) = dump else { panic!() };
    m.iter_mut().find(|(k, _)| k == name).unwrap().1 = value;
}

fn s(v: &str) -> Value {
    Value::String(v.to_owned())
}

fn i(v: i64) -> Value {
    Value::Number(v as f64)
}

/// A moved board with a card, two messages, and a cursor.
fn moved_with_state() -> (Fixture, Value) {
    let mut f = messaging();
    f.host.allow(A, "@board", "card.create");
    f.send(A, &msg("m1")).receipt();
    f.send(A, &msg("m2")).receipt();
    f.send(
        A,
        &card_env("c", "card.create", r#"{"id":"T"}"#, r#"{"title":"t"}"#),
    )
    .receipt();
    let board = &f.board;
    let epoch = board.inbox(&mut f.host, B, None).unwrap().epoch;
    tx(&mut f.host, |h| board.ack(h, B, &epoch, 1)).unwrap();
    do_move(&mut f, NEW).unwrap();
    let dump = export(&mut f);
    (f, dump)
}

#[test]
fn an_export_changed_after_the_old_home_made_it_is_refused() {
    let (_, dump) = moved_with_state();
    type Change = fn(&mut Value);
    let changes: [(&str, Change); 7] = [
        ("a delivery added for another agent", |d| {
            rows(d, "deliveries").push(Value::Array(vec![s("carol"), i(1), i(1)]));
        }),
        ("a delivery dropped", |d| {
            rows(d, "deliveries").pop();
        }),
        ("a cursor moved", |d| {
            rows(d, "cursors")[0] = Value::Array(vec![s(B), i(2)]);
        }),
        ("a card's owner changed", |d| {
            let Value::Array(card) = &mut rows(d, "cards")[0] else {
                panic!()
            };
            card[3] = s("carol");
        }),
        ("a prerequisite added", |d| {
            rows(d, "card_edges").push(Value::Array(vec![s("T"), s("T"), s("cancel")]));
        }),
        ("another delivery epoch", |d| {
            set(d, "epoch", s("01JF3Q2Z8X5V7W9Y0A1B2C3D4F"));
        }),
        ("a member added", |d| {
            let Value::Object(m) = d else { panic!() };
            m.push(("extra".into(), Value::Null));
        }),
    ];
    for (what, change) in changes {
        let mut altered = dump.clone();
        change(&mut altered);
        let (mut host, board) = new_home(7);
        let out = import(&mut host, &board, &altered, NEW);
        assert!(out.is_err(), "{what} was imported");
        refused_because(out.unwrap_err(), "signature");
        for table in ["messages", "deliveries", "cards"] {
            assert_eq!(
                host.sql(&format!("SELECT COUNT(*) FROM {table}"), &[])
                    .unwrap()[0][0]
                    .int(),
                Some(0),
                "{what}: {table}"
            );
        }
    }
    // Untouched, it imports.
    let (mut host, board) = new_home(7);
    import(&mut host, &board, &dump, NEW).unwrap();
}

#[test]
fn an_export_is_signed_for_one_board_and_one_home() {
    let (mut f, dump) = moved_with_state();
    // Exporting again gives the same bytes: nothing can change after a move.
    assert_eq!(export(&mut f), dump);

    type Change = fn(&mut Value);
    let changes: [(&str, Change); 4] = [
        ("no signature", |d| {
            let Value::Object(m) = d else { panic!() };
            m.retain(|(k, _)| k != "sig");
        }),
        ("a signature that is not one", |d| set(d, "sig", s("AAAA"))),
        ("another home", |d| set(d, "home", s(OLD))),
        ("signed by another key", |d| resign(d, 8)),
    ];
    for (what, change) in changes {
        let mut altered = dump.clone();
        change(&mut altered);
        let (mut host, board) = new_home(7);
        let out = import(&mut host, &board, &altered, NEW);
        assert!(out.is_err(), "{what} was imported");
        refused_because(out.unwrap_err(), "signature");
    }

    // A signature for another home is not enough: the move decides.
    let mut altered = dump.clone();
    set(&mut altered, "home", s(OLD));
    resign(&mut altered, 7);
    let (mut host, board) = new_home(7);
    refused_because(
        import(&mut host, &board, &altered, NEW).unwrap_err(),
        "naming this home",
    );
}

/// The text in one cell of an exported table.
fn cell(dump: &mut Value, table: &str, row: usize, col: usize) -> String {
    let Value::Array(cells) = &rows(dump, table)[row] else {
        panic!()
    };
    text(&cells[col]).to_owned()
}

fn set_cell(dump: &mut Value, table: &str, row: usize, col: usize, value: Value) {
    let Value::Array(cells) = &mut rows(dump, table)[row] else {
        panic!()
    };
    cells[col] = value;
}

/// The altered export, signed again, is refused because of `why`, and
/// nothing of it is stored.
fn refuses_resigned(mut dump: Value, why: &str) {
    resign(&mut dump, 7);
    let (mut host, board) = new_home(7);
    let out = import(&mut host, &board, &dump, NEW);
    assert!(out.is_err(), "imported in spite of: {why}");
    refused_because(out.unwrap_err(), why);
    assert_eq!(
        host.sql("SELECT COUNT(*) FROM messages", &[]).unwrap()[0][0].int(),
        Some(0),
        "{why}"
    );
}

#[test]
fn import_refuses_a_broken_chain_and_a_bad_cell() {
    let (_, dump) = moved_with_state();

    // Receipt 2 with another signature.
    let mut d = dump.clone();
    let mut body = cell(&mut d, "receipts", 1, 2);
    let at = body.find(r#""sig":""#).unwrap() + 7;
    let other = if &body[at..=at] == "A" { "B" } else { "A" };
    body.replace_range(at..=at, other);
    set_cell(&mut d, "receipts", 1, 2, s(&body));
    refuses_resigned(d, "check 6");

    // Receipt 3 linked to receipt 1.
    let mut d = dump.clone();
    let first = cell(&mut d, "receipts", 0, 1);
    let second = cell(&mut d, "receipts", 1, 1);
    let body = cell(&mut d, "receipts", 2, 2).replace(&second, &first);
    set_cell(&mut d, "receipts", 2, 2, s(&body));
    refuses_resigned(d, "check 5");

    // A receipt whose stored hash is another one.
    let mut d = dump.clone();
    let zero = format!("sha256:{}", "0".repeat(64));
    set_cell(&mut d, "receipts", 1, 1, s(&zero));
    refuses_resigned(d, "stored receipt hash");

    // Cells that are not what a store holds.
    let mut d = dump.clone();
    set_cell(&mut d, "deliveries", 0, 1, Value::Number(1.5));
    refuses_resigned(d, "not an integer");
    let mut d = dump.clone();
    set_cell(&mut d, "deliveries", 0, 0, Value::Bool(true));
    refuses_resigned(d, "not text, integer or null");
}

#[test]
fn import_refuses_a_move_the_board_did_not_send() {
    let (_, mut dump) = moved_with_state();
    let last = rows(&mut dump, "messages").len() - 1;
    // The last write as an agent's own: its envelope, columns and receipt
    // agree, and the receipt is signed by the board key.
    let mut envelope = parse(&cell(&mut dump, "messages", last, 8));
    set(&mut envelope, "sender", s(A));
    let mut receipt = parse(&cell(&mut dump, "receipts", last, 2));
    let Value::Object(members) = &mut receipt else {
        panic!()
    };
    members.retain(|(k, _)| k != "sig");
    set(&mut receipt, "sender", s(A));
    set(&mut receipt, "envelope", s(&hash(&envelope)));
    let receipt_hash = hash(&receipt);
    let mut message = RECEIPT_DOMAIN.to_vec();
    message.extend_from_slice(jcs::canonicalize(&receipt).unwrap().as_bytes());
    let sig = SigningKey::from_bytes(&[7; 32]).sign(&message);
    let Value::Object(members) = &mut receipt else {
        panic!()
    };
    members.push(("sig".into(), s(&b64url(&sig.to_bytes()))));

    let envelope_text = jcs::canonicalize(&envelope).unwrap();
    set_cell(&mut dump, "messages", last, 1, s(A));
    set_cell(&mut dump, "messages", last, 7, s(&hash(&envelope)));
    set_cell(&mut dump, "messages", last, 8, s(&envelope_text));
    let receipt_text = jcs::canonicalize(&receipt).unwrap();
    set_cell(&mut dump, "receipts", last, 1, s(&receipt_hash));
    set_cell(&mut dump, "receipts", last, 2, s(&receipt_text));
    refuses_resigned(dump, "not a board.move naming this home");
}

#[test]
fn an_imported_delivery_names_a_message() {
    let (_, dump) = moved_with_state();
    for seq in [i(0), i(99), Value::Null] {
        let mut altered = dump.clone();
        rows(&mut altered, "deliveries").push(Value::Array(vec![s("carol"), i(1), seq]));
        resign(&mut altered, 7);
        let (mut host, board) = new_home(7);
        refused_because(
            import(&mut host, &board, &altered, NEW).unwrap_err(),
            "a delivery names a message that is not there",
        );
    }
}

#[test]
fn an_import_counts_what_each_sender_stored() {
    let (mut f, dump) = moved_with_state();
    let usage = |host: &mut TestHost| {
        host.sql(
            "SELECT sender, stored_bytes FROM sender_usage ORDER BY sender",
            &[],
        )
        .unwrap()
    };
    let before = usage(&mut f.host);
    // Alice sent everything; the move is the board's own write.
    assert_eq!(before.len(), 1);
    let (mut host, board) = new_home(7);
    import(&mut host, &board, &dump, NEW).unwrap();
    assert_eq!(usage(&mut host), before);

    tx(&mut host, |h| board.send(h, A, &parse(&msg("m9")))).unwrap();
    let sent = host.admitted.last().unwrap();
    assert_eq!(Some(sent.sender_stored_bytes), before[0][1].int());
}

#[test]
fn a_board_can_move_and_be_exported_again() {
    const THIRD: &str = "https://third.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    let (_, dump) = moved_with_state();
    let (mut host, board) = new_home(7);
    import(&mut host, &board, &dump, NEW).unwrap();
    let m = parse(&msg("m9"));
    tx(&mut host, |h| board.send(h, A, &m)).unwrap();
    tx(&mut host, |h| board.move_to(h, THIRD, None)).unwrap();
    let again = tx(&mut host, |h| board.export(h)).unwrap();

    // The second home takes only its own export, not the first one.
    let (mut third, board) = new_home(7);
    refused_because(
        import(&mut third, &board, &dump, THIRD).unwrap_err(),
        "naming this home",
    );
    import(&mut third, &board, &again, THIRD).unwrap();
}
