//! Schema versions and migrations (THE-1935, spec/v1.md section 15): every
//! store records its version, an unversioned store is stamped without
//! rewriting data, a newer store is refused untouched, and no migration
//! changes a byte a receipt covers.

mod common;

use caravanserai_core::jcs::Value;
use caravanserai_core::{
    Error, Host, MIGRATIONS, Migration, SCHEMA_VERSION, Sql, VERSION_KEY, verify_chain,
};
use common::*;

const A: &str = "alice";
const B: &str = "bob";

/// A test-only next version: a new index on receipts, a column on messages
/// and on cards, and a new table. Nothing a receipt covers changes.
const NEXT: i64 = SCHEMA_VERSION + 1;

const V2: Migration = Migration {
    version: NEXT,
    name: "test-only",
    statements: &[
        "CREATE INDEX IF NOT EXISTS receipts_by_hash ON receipts (hash)",
        "ALTER TABLE messages ADD COLUMN note TEXT",
        "ALTER TABLE cards ADD COLUMN labels TEXT",
        "CREATE TABLE IF NOT EXISTS cosignatures (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)",
        "UPDATE cards SET labels = '[]'",
    ],
};

fn with_v2() -> Vec<Migration> {
    let mut all = MIGRATIONS.to_vec();
    all.push(V2);
    all
}

/// A board with a receipt chain: messages, a card, a claim, a cascade-free
/// transition, so receipts with and without a `card` member.
fn chain() -> Fixture {
    let mut f = Fixture::new();
    f.host.allow(A, B, "message");
    f.host.allow(B, A, "message");
    for k in ["card.create", "card.claim", "card.transition"] {
        f.host.allow(A, "@board", k);
    }
    f.send(A, &env("m1", B, "message", "", r#"{"text":"hi"}"#))
        .receipt();
    f.send(B, &env("m2", A, "message", "", r#"{"text":"hello"}"#))
        .receipt();
    f.send(
        A,
        &card_env(
            "c1",
            "card.create",
            r#"{"id":"T1"}"#,
            r#"{"title":"t","owner":"alice"}"#,
        ),
    )
    .receipt();
    f.send(
        A,
        &card_env("c2", "card.claim", r#"{"id":"T1","generation":1}"#, "{}"),
    )
    .receipt();
    assert_eq!(f.receipts.len(), 4);
    f
}

fn rows(f: &mut Fixture, sql: &str) -> Vec<Vec<Sql>> {
    f.host.sql(sql, &[]).unwrap()
}

/// Everything a receipt covers, as stored: receipt rows, the envelopes and
/// their hashes, and the chain head.
fn covered(f: &mut Fixture) -> Vec<Vec<Sql>> {
    let mut out = rows(f, "SELECT seq, hash, body FROM receipts ORDER BY seq");
    out.extend(rows(
        f,
        "SELECT seq, sender, message_id, hash, envelope FROM messages ORDER BY seq",
    ));
    out.extend(rows(
        f,
        "SELECT k, v FROM meta WHERE k IN ('board', 'head', 'seq', 'epoch') ORDER BY k",
    ));
    out
}

/// The whole schema and every meta row: what "touched" would change.
fn layout(f: &mut Fixture) -> Vec<Vec<Sql>> {
    let mut out = rows(
        f,
        "SELECT type, name, sql FROM sqlite_master ORDER BY type, name",
    );
    out.extend(rows(f, "SELECT k, v FROM meta ORDER BY k"));
    out
}

fn version(f: &mut Fixture) -> Option<String> {
    f.host
        .sql("SELECT v FROM meta WHERE k = ?", &[VERSION_KEY.into()])
        .unwrap()
        .first()
        .and_then(|r| r[0].text().map(str::to_owned))
}

fn verify(f: &mut Fixture) {
    let receipts: Vec<Value> = rows(f, "SELECT body FROM receipts ORDER BY seq")
        .iter()
        .map(|r| parse(r[0].text().unwrap()))
        .collect();
    let envs: Vec<Value> = rows(f, "SELECT envelope FROM messages ORDER BY seq")
        .iter()
        .map(|r| parse(r[0].text().unwrap()))
        .collect();
    assert_eq!(
        receipts,
        f.receipt_values(),
        "stored receipts are the issued ones"
    );
    verify_chain(&receipts, &f.key(), Some(&envs)).unwrap();
}

fn init(f: &mut Fixture, migrations: &[Migration]) -> Result<(), Error> {
    let board = &f.board;
    tx(&mut f.host, |h| board.init_with(h, &[7; 16], migrations))
}

fn refusal_message(e: Error) -> String {
    match e {
        Error::Refused(r) => {
            assert_eq!(r.code, "bad_request");
            r.message
        }
        Error::Host(h) => panic!("expected a refusal, got {h}"),
    }
}

#[test]
fn a_new_store_is_stamped_with_the_schema_version() {
    let mut f = Fixture::new();
    assert_eq!(version(&mut f), Some(SCHEMA_VERSION.to_string()));
    // Opening it again changes nothing.
    let before = layout(&mut f);
    init(&mut f, MIGRATIONS).unwrap();
    assert_eq!(layout(&mut f), before);
}

#[test]
fn an_unversioned_store_is_stamped_as_the_baseline_without_rewriting_data() {
    let mut f = chain();
    // A store made before versions existed has no version row.
    f.host
        .sql("DELETE FROM meta WHERE k = ?", &[VERSION_KEY.into()])
        .unwrap();
    let before = covered(&mut f);
    let schema = rows(&mut f, "SELECT name, sql FROM sqlite_master ORDER BY name");

    init(&mut f, MIGRATIONS).unwrap();
    assert_eq!(version(&mut f), Some(SCHEMA_VERSION.to_string()));
    assert_eq!(covered(&mut f), before, "byte for byte");
    assert_eq!(
        rows(&mut f, "SELECT name, sql FROM sqlite_master ORDER BY name"),
        schema
    );
    verify(&mut f);
    // And the board still writes, continuing the chain.
    f.send(A, &env("m3", B, "message", "", "{}")).receipt();
    verify(&mut f);
}

#[test]
fn migration_2_counts_the_stored_bytes_of_a_version_1_store() {
    let mut f = chain();
    // A version 1 store: no usage table yet.
    f.host.sql("DROP TABLE board_usage", &[]).unwrap();
    f.host
        .sql("UPDATE meta SET v = '1' WHERE k = ?", &[VERSION_KEY.into()])
        .unwrap();

    init(&mut f, MIGRATIONS).unwrap();
    assert_eq!(version(&mut f), Some(SCHEMA_VERSION.to_string()));
    // Counted by the migration, so no write (or refused write) counts it.
    assert_eq!(
        rows(&mut f, "SELECT v FROM board_usage WHERE k = 'stored_bytes'"),
        rows(
            &mut f,
            "SELECT SUM(length(CAST(envelope AS BLOB))) FROM messages"
        )
    );
}

#[test]
fn migration_3_counts_what_each_sender_stored_in_a_version_2_store() {
    let mut f = chain();
    // A lapsed lease, so the board has a write of its own.
    f.host.now += 3_600_000;
    assert!(f.expire("T1"));
    // A version 2 store: a total for the board, none per sender.
    f.host.sql("DROP TABLE sender_usage", &[]).unwrap();
    f.host
        .sql("UPDATE meta SET v = '2' WHERE k = ?", &[VERSION_KEY.into()])
        .unwrap();

    init(&mut f, MIGRATIONS).unwrap();
    assert_eq!(version(&mut f), Some(SCHEMA_VERSION.to_string()));
    let counted = rows(
        &mut f,
        "SELECT sender, SUM(length(CAST(envelope AS BLOB))) FROM messages \
         WHERE sender != '@board' GROUP BY sender",
    );
    assert_eq!(counted.len(), 2);
    assert_eq!(
        rows(
            &mut f,
            "SELECT sender, stored_bytes FROM sender_usage ORDER BY sender"
        ),
        counted
    );
    // The board's own total is still the sum of every envelope.
    assert_eq!(
        rows(&mut f, "SELECT v FROM board_usage WHERE k = 'stored_bytes'"),
        rows(
            &mut f,
            "SELECT SUM(length(CAST(envelope AS BLOB))) FROM messages"
        )
    );
}

#[test]
fn a_store_missing_a_baseline_table_gets_it_back() {
    let mut f = chain();
    f.host
        .sql("DELETE FROM meta WHERE k = ?", &[VERSION_KEY.into()])
        .unwrap();
    f.host
        .sql("DROP INDEX card_edges_by_prerequisite", &[])
        .unwrap();
    let before = covered(&mut f);
    init(&mut f, MIGRATIONS).unwrap();
    assert_eq!(
        rows(
            &mut f,
            "SELECT 1 FROM sqlite_master WHERE name = 'card_edges_by_prerequisite'"
        )
        .len(),
        1
    );
    assert_eq!(covered(&mut f), before);
}

#[test]
fn every_migration_keeps_the_receipt_chain_verifiable_byte_for_byte() {
    for from_unversioned in [false, true] {
        let mut f = chain();
        if from_unversioned {
            f.host
                .sql("DELETE FROM meta WHERE k = ?", &[VERSION_KEY.into()])
                .unwrap();
        }
        let before = covered(&mut f);
        init(&mut f, &with_v2()).unwrap();
        assert_eq!(version(&mut f), Some(NEXT.to_string()));
        assert_eq!(covered(&mut f), before, "byte for byte");
        verify(&mut f);
        // The migration did run.
        assert_eq!(
            rows(&mut f, "SELECT labels FROM cards")[0][0],
            Sql::Text("[]".to_owned())
        );
        // The board keeps writing on the migrated store.
        f.send(A, &env("m3", B, "message", "", "{}")).receipt();
        verify(&mut f);
        // Running the list again is a no-op.
        let after = layout(&mut f);
        init(&mut f, &with_v2()).unwrap();
        assert_eq!(layout(&mut f), after);
    }
}

#[test]
fn a_newer_store_is_refused_and_never_touched() {
    let mut f = chain();
    init(&mut f, &with_v2()).unwrap();
    let before = layout(&mut f);
    // This build does not know the next version. Run init outside any transaction, so
    // anything it wrote would stay.
    let board = &f.board;
    let e = board.init(&mut f.host, &[7; 16]).unwrap_err();
    let message = refusal_message(e);
    assert!(message.contains(&format!("version {NEXT}")), "{message}");
    assert!(
        message.contains(&format!("build's {SCHEMA_VERSION}")),
        "{message}"
    );
    assert_eq!(layout(&mut f), before);
}

#[test]
fn a_version_that_is_not_a_number_is_refused() {
    for bad in ["two", "-1", "01", ""] {
        let mut f = Fixture::new();
        f.host
            .sql(
                "UPDATE meta SET v = ? WHERE k = ?",
                &[bad.into(), VERSION_KEY.into()],
            )
            .unwrap();
        let before = layout(&mut f);
        let board = &f.board;
        let e = board.init(&mut f.host, &[7; 16]).unwrap_err();
        assert!(refusal_message(e).contains("not a version number"));
        assert_eq!(layout(&mut f), before);
    }
}

#[test]
fn a_migration_that_would_rewrite_a_receipt_is_refused_and_rolled_back() {
    let mut f = chain();
    let before = layout(&mut f);
    let covered_before = covered(&mut f);
    let bad = Migration {
        version: NEXT,
        name: "rewrites receipts",
        statements: &[
            "CREATE TABLE IF NOT EXISTS scratch (x INTEGER)",
            "UPDATE receipts SET body = body || ' '",
        ],
    };
    let mut list = MIGRATIONS.to_vec();
    list.push(bad);
    match init(&mut f, &list).unwrap_err() {
        Error::Host(e) => assert!(e.0.contains("receipts cover"), "{e}"),
        other => panic!("expected a host error, got {other:?}"),
    }
    assert_eq!(layout(&mut f), before, "the transaction rolled back");
    assert_eq!(covered(&mut f), covered_before);
    verify(&mut f);
}

#[test]
fn migrations_out_of_order_are_refused() {
    let mut f = chain();
    let before = layout(&mut f);
    let skipped = Migration {
        version: NEXT + 1,
        name: "skips a version",
        statements: &["CREATE TABLE IF NOT EXISTS scratch (x INTEGER)"],
    };
    let mut list = MIGRATIONS.to_vec();
    list.push(skipped);
    match init(&mut f, &list).unwrap_err() {
        Error::Host(e) => assert!(e.0.contains("out of order"), "{e}"),
        other => panic!("expected a host error, got {other:?}"),
    }
    assert_eq!(layout(&mut f), before);
}

#[test]
fn a_list_that_drops_a_shipped_step_is_refused() {
    let mut f = Fixture::new();
    for list in [&[][..], &[V2][..]] {
        match init(&mut f, list).unwrap_err() {
            Error::Host(e) => assert!(e.0.contains("must start with MIGRATIONS"), "{e}"),
            other => panic!("expected a host error, got {other:?}"),
        }
    }
}
