mod common;

use caravanserai_core::verify_home_record;
use caravanserai_daemon::receipts::{Check, KEPT, Seen};
use caravanserai_daemon::store::{Dispatched, Pickup, SCHEMA_VERSION, Store};
use common::{B, board_key, home_record};
use partyline_client::Cursor;

#[test]
fn the_schema_is_created_once_and_survives_reopening() {
    let dir = common::temp_dir("store");
    let path = dir.join("nested").join("daemon.sqlite");
    {
        let s = Store::open(&path).unwrap();
        assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        s.set_dispatched(B, "codex@cave", "E1", 4).unwrap();
        s.checkpoint().unwrap();
    }
    let s = Store::open(&path).unwrap();
    assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(
        s.dispatched(B, "codex@cave").unwrap(),
        Some(Dispatched {
            epoch: "E1".into(),
            dseq: 4
        })
    );
}

#[test]
fn a_checkpoint_blocked_by_a_reader_is_an_error() {
    let dir = common::temp_dir("store-busy");
    let path = dir.join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    // Fail at once instead of waiting out the five-second default.
    s.set_busy_timeout(std::time::Duration::ZERO).unwrap();
    s.set_dispatched(B, "codex@cave", "E1", 1).unwrap();

    // Another process holds a read transaction open on the WAL.
    let mut other = rusqlite::Connection::open(&path).unwrap();
    other
        .busy_timeout(std::time::Duration::from_millis(50))
        .unwrap();
    let reader = other.transaction().unwrap();
    let n: i64 = reader
        .query_row("SELECT count(*) FROM schema_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 1);
    s.set_dispatched(B, "codex@cave", "E1", 2).unwrap();
    assert!(s.checkpoint().is_err());

    drop(reader);
    s.checkpoint().unwrap();
}

#[test]
fn a_version_2_store_gains_the_pending_claims_table() {
    let dir = common::temp_dir("store-v2");
    let path = dir.join("daemon.sqlite");
    {
        let s = Store::open(&path).unwrap();
        s.set_dispatched(B, "codex@cave", "E1", 3).unwrap();
    }
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("DROP TABLE pending_claims; UPDATE schema_version SET version = 2;")
        .unwrap();
    drop(conn);
    let s = Store::open(&path).unwrap();
    assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(s.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 3);
    // The first ID is kept; a second one offered for the same claim is not.
    assert_eq!(
        s.pending_claim(B, "codex@cave", "THE-1", 3, "A", 1)
            .unwrap(),
        "A"
    );
    assert_eq!(
        s.pending_claim(B, "codex@cave", "THE-1", 3, "B", 2)
            .unwrap(),
        "A"
    );
    // Another generation is another claim.
    assert_eq!(
        s.pending_claim(B, "codex@cave", "THE-1", 4, "C", 3)
            .unwrap(),
        "C"
    );
}

#[test]
fn a_version_1_store_gains_the_receipt_tables() {
    let dir = common::temp_dir("store-v1");
    let path = dir.join("daemon.sqlite");
    {
        let s = Store::open(&path).unwrap();
        s.set_dispatched(B, "codex@cave", "E1", 3).unwrap();
    }
    // Make it a version 1 store: no receipt or pending-claim tables yet.
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "DROP TABLE receipts_seen; DROP TABLE receipt_order; DROP TABLE pending_claims;
         UPDATE schema_version SET version = 1;",
    )
    .unwrap();
    drop(conn);
    let s = Store::open(&path).unwrap();
    assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(s.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 3);
    // Both new tables are used: seq 2 is remembered, and a different seq 2
    // is then a fork.
    let seen = |hash: &str| Seen {
        dseq: 1,
        seq: 2,
        hash: hash.into(),
        prev: "p".into(),
    };
    assert_eq!(
        s.check_receipts(B, "codex@cave", "E1", &[seen("a")])
            .unwrap(),
        Ok(())
    );
    let fork = s
        .check_receipts(B, "claude@cave", "E1", &[seen("b")])
        .unwrap();
    assert_eq!(fork.unwrap_err().check, Check::Fork);
}

#[test]
fn receipt_hashes_are_kept_for_the_boards_newest_seqs() {
    let dir = common::temp_dir("store-kept");
    let path = dir.join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    let seen = |seq: i64| Seen {
        dseq: 1,
        seq,
        hash: format!("h{seq}"),
        prev: "p".into(),
    };
    s.check_receipts(B, "codex@cave", "E1", &[seen(KEPT + 50)])
        .unwrap()
        .unwrap();
    // Another agent reads an old delivery: it is checked, but not kept
    // past the board's window.
    s.check_receipts(B, "claude@cave", "E1", &[seen(10)])
        .unwrap()
        .unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    let seqs: Vec<i64> = conn
        .prepare("SELECT seq FROM receipts_seen ORDER BY seq")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert_eq!(seqs, [KEPT + 50]);
}

#[test]
fn a_newer_schema_is_refused() {
    let dir = common::temp_dir("store-newer");
    let path = dir.join("daemon.sqlite");
    drop(Store::open(&path).unwrap());
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute("UPDATE schema_version SET version = 99", [])
        .unwrap();
    drop(conn);
    let err = Store::open(&path).unwrap_err();
    assert!(err.0.contains("99"), "{err}");
}

#[cfg(unix)]
#[test]
fn the_state_directory_is_created_private() {
    use std::os::unix::fs::PermissionsExt;
    let dir = common::temp_dir("store-private");
    let state = dir.join("state");
    drop(Store::open(&state.join("daemon.sqlite")).unwrap());
    let mode = std::fs::metadata(&state).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
}

#[cfg(unix)]
#[test]
fn missing_parents_of_the_state_directory_keep_the_default_mode() {
    use std::os::unix::fs::PermissionsExt;
    let dir = common::temp_dir("store-parents");
    // A directory made the ordinary way shows what the default mode is here.
    let plain = dir.join("plain");
    std::fs::create_dir(&plain).unwrap();
    let default = std::fs::metadata(&plain).unwrap().permissions().mode() & 0o777;

    let state = dir.join("var").join("lib").join("state");
    drop(Store::open(&state.join("daemon.sqlite")).unwrap());
    for parent in [dir.join("var"), dir.join("var").join("lib")] {
        let mode = std::fs::metadata(&parent).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, default, "{}", parent.display());
    }
    let mode = std::fs::metadata(&state).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
}

#[cfg(unix)]
#[test]
fn a_state_directory_open_to_others_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let dir = common::temp_dir("store-open");
    let state = dir.join("state");
    std::fs::create_dir(&state).unwrap();
    std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o750)).unwrap();
    let err = Store::open(&state.join("daemon.sqlite")).unwrap_err();
    assert!(err.0.contains("chmod 700"), "{err}");
    assert!(!state.join("daemon.sqlite").exists());

    std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o700)).unwrap();
    Store::open(&state.join("daemon.sqlite")).unwrap();
}

#[test]
fn homes_round_trip() {
    let s = Store::open_in_memory().unwrap();
    assert_eq!(s.learned_home(B).unwrap(), None);
    let (k, key) = board_key(7);
    let home = format!("https://b.example/boards/{B}");
    let text = home_record(&k, &key, &home, 5);
    let record = verify_home_record(&text, &key, B).unwrap();
    s.set_learned_home(&record, 1000).unwrap();
    let learned = s.learned_home(B).unwrap().unwrap();
    assert_eq!(
        (learned.home.as_str(), learned.since, learned.learned_at),
        (home.as_str(), 5, 1000)
    );
    assert_eq!(learned.record, text);

    // A refresh that finishes late with an older record changes nothing.
    let older = home_record(&k, &key, &format!("https://a.example/boards/{B}"), 3);
    let older = verify_home_record(&older, &key, B).unwrap();
    s.set_learned_home(&older, 2000).unwrap();
    let learned = s.learned_home(B).unwrap().unwrap();
    assert_eq!((learned.home.as_str(), learned.since), (home.as_str(), 5));
}

#[test]
fn a_cursor_belongs_to_one_home() {
    let s = Store::open_in_memory().unwrap();
    let (a, b) = ("https://a.example", "https://b.example");
    assert_eq!(s.cursor(B, "codex@cave", a).unwrap(), None);
    s.set_cursor(B, "codex@cave", a, Cursor::new(7, 3)).unwrap();
    assert_eq!(
        s.cursor(B, "codex@cave", a).unwrap(),
        Some(Cursor::new(7, 3))
    );
    // Another home's log has its own epoch: the old cursor is ignored.
    assert_eq!(s.cursor(B, "codex@cave", b).unwrap(), None);
    assert_eq!(s.cursor(B, "other@cave", a).unwrap(), None);
    s.set_cursor(B, "codex@cave", b, Cursor::new(9, 0)).unwrap();
    assert_eq!(s.cursor(B, "codex@cave", a).unwrap(), None);
    assert_eq!(
        s.cursor(B, "codex@cave", b).unwrap(),
        Some(Cursor::new(9, 0))
    );
    let big = (1u64 << 53) - 1;
    s.set_cursor(B, "codex@cave", b, Cursor::new(big, big))
        .unwrap();
    assert_eq!(
        s.cursor(B, "codex@cave", b).unwrap(),
        Some(Cursor::new(big, big))
    );
}

fn pickup(card: &str, session: &str, lease_epoch: i64, seq: i64) -> Pickup {
    Pickup {
        board: B.into(),
        card: card.into(),
        agent: "codex@cave".into(),
        session: session.into(),
        lease_epoch,
        seq,
        claimed_at: 100 + seq,
        released_at: None,
    }
}

#[test]
fn pickups_round_trip_and_release() {
    let s = Store::open_in_memory().unwrap();
    assert!(s.record_pickup(&pickup("THE-1", "sess-a", 1, 10)).unwrap());
    // The same receipt again (a retried claim) is not a second pickup.
    assert!(!s.record_pickup(&pickup("THE-1", "sess-a", 1, 10)).unwrap());
    assert!(s.record_pickup(&pickup("THE-1", "sess-b", 2, 20)).unwrap());
    assert!(s.record_pickup(&pickup("THE-2", "sess-a", 1, 15)).unwrap());

    let card = s.pickups_for_card(B, "THE-1").unwrap();
    assert_eq!(
        card.iter().map(|p| p.session.as_str()).collect::<Vec<_>>(),
        ["sess-a", "sess-b"]
    );
    let session = s.pickups_for_session("sess-a").unwrap();
    assert_eq!(
        session.iter().map(|p| p.card.as_str()).collect::<Vec<_>>(),
        ["THE-1", "THE-2"]
    );

    assert_eq!(s.release(B, "THE-1", 1, 500).unwrap(), 1);
    // Already released.
    assert_eq!(s.release(B, "THE-1", 1, 600).unwrap(), 0);
    let card = s.pickups_for_card(B, "THE-1").unwrap();
    assert_eq!(card[0].released_at, Some(500));
    assert_eq!(card[1].released_at, None);
    assert!(s.pickups_for_card(B, "THE-9").unwrap().is_empty());
}
