mod common;

use caravanserai_core::verify_home_record;
use caravanserai_daemon::pickup::Claim;
use caravanserai_daemon::receipts::{Check, KEPT, Seen};
use caravanserai_daemon::store::{Dispatched, LeaseEnd, Pickup, Recorded, SCHEMA_VERSION, Store};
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

/// A claim of THE-1 at `generation`, to be sent with the ID `message_id`.
fn claim(generation: i64, message_id: &str, lease_ms: Option<u64>) -> Claim {
    Claim {
        board: B.into(),
        agent: "codex@cave".into(),
        card: "THE-1".into(),
        generation,
        session: "sess-a".into(),
        lease_ms,
        message_id: message_id.into(),
    }
}

/// How the store says to send `c`: the ID, the lease, and whether an earlier
/// run sent it already.
fn pending(s: &Store, c: &Claim) -> (String, Option<u64>, bool) {
    let p = s.pending_claim(c, 1).unwrap();
    (p.message_id, p.lease_ms, p.sent_before)
}

#[test]
fn a_pending_claim_keeps_its_envelope_until_its_outcome_is_known() {
    let s = Store::open_in_memory().unwrap();
    let sent = |id: &str, lease, before| (id.to_owned(), lease, before);
    let first = claim(3, "A", Some(60_000));
    assert_eq!(pending(&s, &first), sent("A", Some(60_000), false));
    // The same run again, after a move: its own claim, not an earlier one's.
    assert_eq!(pending(&s, &first), sent("A", Some(60_000), false));
    let second = claim(3, "B", None);
    assert_eq!(pending(&s, &second), sent("A", Some(60_000), true));

    // Refused before the board stored it: not an old claim any more.
    s.pending_claim_refused(&second, true).unwrap();
    assert_eq!(pending(&s, &second), sent("A", Some(60_000), false));
    s.pending_claim_refused(&second, false).unwrap();
    assert_eq!(pending(&s, &second), sent("A", None, false));

    // Committed with some other lease: each retry may name one.
    s.pending_claim_conflicted(&second).unwrap();
    let third = claim(3, "C", Some(1_000));
    assert_eq!(pending(&s, &third), sent("A", Some(1_000), true));

    // Another generation is another claim, and a dropped one starts over.
    assert_eq!(pending(&s, &claim(4, "D", None)), sent("D", None, false));
    s.drop_pending_claim(&third).unwrap();
    assert_eq!(pending(&s, &third), sent("C", Some(1_000), false));
}

/// Make a store a version 3 one.
fn undo_version_4(conn: &rusqlite::Connection) {
    conn.execute_batch(
        "DROP TABLE deliveries_seen;
         ALTER TABLE pending_claims DROP COLUMN lease;
         ALTER TABLE pending_claims DROP COLUMN sent;
         DROP TABLE lease_ends;
         DROP TABLE started;
         UPDATE schema_version SET version = 3;",
    )
    .unwrap();
}

#[test]
fn a_version_3_store_keeps_its_pending_claims_and_position() {
    let path = common::temp_dir("store-v3").join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    pending(&s, &claim(3, "A", Some(60_000)));
    s.set_dispatched(B, "codex@cave", "E1", 3).unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    undo_version_4(&conn);
    drop(conn);
    let s = Store::open(&path).unwrap();
    assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
    // Its lease was not stored, so the retry names it.
    assert_eq!(
        pending(&s, &claim(3, "B", Some(60_000))),
        ("A".into(), Some(60_000), true)
    );
    // It did not store which wakes started, so none starts a second time.
    assert!(!s.hand_on_waiting(B, "codex@cave").unwrap());
    assert_eq!(s.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 3);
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
    undo_version_4(&conn);
    conn.execute_batch("DROP TABLE pending_claims; UPDATE schema_version SET version = 2;")
        .unwrap();
    drop(conn);
    let s = Store::open(&path).unwrap();
    assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
    assert_eq!(s.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 3);
    // The first ID is kept; a second one offered for the same claim is not.
    assert_eq!(pending(&s, &claim(3, "A", None)).0, "A");
    assert_eq!(pending(&s, &claim(3, "B", None)).0, "A");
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
    undo_version_4(&conn);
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
fn the_newest_lease_ends_are_kept() {
    let s = Store::open_in_memory().unwrap();
    let end = |card: &str, seq: i64| LeaseEnd {
        card: card.into(),
        seq,
        at: seq * 10,
        why: format!("why {seq}"),
    };
    let claimed = |agent: &str, card: &str, seq: i64| {
        s.record_pickup(&Pickup {
            board: B.into(),
            card: card.into(),
            agent: agent.into(),
            session: "sess-a".into(),
            lease_epoch: 1,
            seq,
            claimed_at: 1,
            released_at: None,
        })
        .unwrap()
    };
    let lost = |seq: i64| Recorded::Lost {
        at: seq * 10,
        why: format!("why {seq}"),
    };
    // An older one read later, from a page read again say, changes nothing.
    s.record_lease_ends(B, "codex@cave", &[end("THE-1", 8), end("THE-1", 5)])
        .unwrap();
    assert_eq!(claimed("codex@cave", "THE-1", 7), lost(8));
    // A later claim holds, and so does one of an agent that was not told.
    assert_eq!(claimed("codex@cave", "THE-1", 9), Recorded::New);
    assert_eq!(claimed("claude@cave", "THE-1", 6), Recorded::New);
    // Past 10,000 cards the oldest end goes.
    let many: Vec<_> = (0..10_000)
        .map(|i| end(&format!("C-{i}"), 100 + i))
        .collect();
    s.record_lease_ends(B, "codex@cave", &many).unwrap();
    assert_eq!(claimed("codex@cave", "THE-1", 4), Recorded::New);
    assert_eq!(claimed("codex@cave", "C-0", 99), lost(100));
}

#[test]
fn the_newest_receipts_seen_are_kept_however_far_apart() {
    let dir = common::temp_dir("store-kept");
    let path = dir.join("daemon.sqlite");
    let seen = |seq: i64| Seen {
        dseq: 1,
        seq,
        hash: format!("h{seq}"),
        prev: "p".into(),
    };
    // A process drops the old ones when it first adds one.
    let check = |agent: &str, seq: i64| {
        let s = Store::open(&path).unwrap();
        s.check_receipts(B, agent, "E1", &[seen(seq)])
            .unwrap()
            .unwrap();
        s
    };
    check("codex@cave", 10 * KEPT);
    let conn = rusqlite::Connection::open(&path).unwrap();
    let kept = || -> (i64, i64) {
        conn.query_row("SELECT COUNT(*), MIN(seq) FROM receipts_seen", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap()
    };
    // An agent sees few of a board's receipts: these are far apart, and all
    // are kept, in whatever order they are read.
    check("claude@cave", 10);
    assert_eq!(kept(), (2, 10));

    // Fill up to the limit: still nothing is dropped.
    conn.execute(
        "INSERT INTO receipts_seen (board, seq, hash, prev)
         WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
         SELECT ?1, 1000 + 3 * i, 'h', 'p' FROM n",
        rusqlite::params![B, KEPT - 3],
    )
    .unwrap();
    check("judge@cave", 500);
    assert_eq!(kept(), (KEPT, 10));
    // One more drops the oldest, and only that one.
    check("heir@cave", 11 * KEPT);
    assert_eq!(kept(), (KEPT, 500));
    // An old receipt is checked, but takes no newer one's place.
    let s = check("lead@cave", 12);
    assert_eq!(kept(), (KEPT, 500));
    // After that it drops them with every 1,000th, not with each one.
    for i in 1..1_000 {
        let own = s.check_own_receipt(B, &seen(11 * KEPT + 2 * i)).unwrap();
        own.unwrap();
    }
    assert_eq!(kept(), (KEPT + 999, 500));
    s.check_own_receipt(B, &seen(12 * KEPT)).unwrap().unwrap();
    // 500, 1003, 1006 and so on went: as many as came.
    assert_eq!(kept(), (KEPT, 1000 + 3 * 1_000));
    // Another board's receipts are its own.
    s.check_receipts("other-board", "codex@cave", "E1", &[seen(1)])
        .unwrap()
        .unwrap();
    assert_eq!(kept(), (KEPT + 1, 1));
}

fn seen(dseq: i64, seq: i64) -> Seen {
    Seen {
        dseq,
        seq,
        hash: format!("h{seq}"),
        prev: "p".into(),
    }
}

#[test]
fn a_dseq_read_before_does_not_come_back_with_another_receipt() {
    let s = Store::open_in_memory().unwrap();
    let check = |agent: &str, page: &[Seen]| s.check_receipts(B, agent, "E1", page).unwrap();
    check("codex@cave", &[seen(10, 100), seen(11, 110), seen(12, 120)]).unwrap();
    check("claude@cave", &[seen(1, 55), seen(2, 200)]).unwrap();
    // Between the seqs seen, below all of them, next to one that is known,
    // and at one that only another agent of this machine saw.
    for page in [
        &[seen(11, 105)][..],
        &[seen(6, 51)],
        &[seen(6, 55)],
        &[seen(10, 100), seen(11, 105), seen(13, 130)],
    ] {
        let bad = check("codex@cave", page).unwrap_err();
        assert_eq!(bad.check, Check::Seq, "{page:?}");
        assert!(bad.reason.contains("was read before"), "{bad}");
    }
    // The refused pages left nothing behind.
    assert_eq!(s.receipts_known(B).unwrap(), 5);
    check("codex@cave", &[seen(12, 120), seen(13, 130)]).unwrap();
}

#[test]
fn deliveries_read_again_pass_whoever_read_them_first() {
    let path = common::temp_dir("store-again").join("daemon.sqlite");
    let inbox: Vec<Seen> = (1..=6).map(|d| seen(d, 10 * d)).collect();
    let others: Vec<Seen> = (1..=6).map(|d| seen(d, 10 * d + 5)).collect();
    let s = Store::open(&path).unwrap();
    let check = |s: &Store, agent: &str, epoch: &str, page: &[Seen]| {
        assert_eq!(s.check_receipts(B, agent, epoch, page), Ok(Ok(())));
    };
    // A long page, then short ones of the same deliveries, with another
    // agent of this machine well ahead.
    check(&s, "claude@cave", "E1", &others);
    check(&s, "codex@cave", "E1", &inbox[..5]);
    check(&s, "codex@cave", "E1", &inbox[..1]);
    check(&s, "codex@cave", "E1", &inbox[2..4]);
    // After a restart too, with a new one at the end.
    drop(s);
    let s = Store::open(&path).unwrap();
    check(&s, "codex@cave", "E1", &inbox[1..]);
    // Deliveries acked elsewhere before this machine read them leave a gap,
    // which no later page goes back into.
    check(&s, "codex@cave", "E1", &[seen(9, 90)]);
    check(&s, "codex@cave", "E1", &[seen(9, 90), seen(10, 100)]);
    // Another epoch counts its deliveries afresh.
    check(&s, "codex@cave", "E2", &[seen(1, 95), seen(2, 110)]);
    check(&s, "codex@cave", "E2", &[seen(1, 95), seen(2, 110)]);
    // So does a board whose receipts were forgotten, from where the agent's
    // cursor is.
    s.forget_receipts(B).unwrap();
    check(&s, "codex@cave", "E2", &[seen(2, 110)]);
    check(&s, "codex@cave", "E2", &[seen(2, 110), seen(3, 120)]);
}

/// What a daemon of version 3 or older keeps when it reads `page`: only how far
/// it got, whatever version of the store it runs on.
fn older_daemon_reads(conn: &rusqlite::Connection, agent: &str, epoch: &str, page: &[Seen]) {
    let Some(end) = page.last() else { return };
    conn.execute(
        "INSERT INTO receipt_order (board, agent, epoch, dseq, seq) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (board, agent) DO UPDATE SET epoch = ?3, dseq = ?4, seq = ?5
         WHERE excluded.epoch != epoch OR excluded.dseq > dseq",
        rusqlite::params![B, agent, epoch, end.dseq, end.seq],
    )
    .unwrap();
}

#[test]
fn deliveries_an_older_daemon_read_on_an_updated_store_pass() {
    let path = common::temp_dir("store-older-runs").join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    let old = rusqlite::Connection::open(&path).unwrap();
    let check = |epoch: &str, page: &[Seen]| s.check_receipts(B, "codex@cave", epoch, page);
    let older = |epoch: &str, page: &[Seen]| older_daemon_reads(&old, "codex@cave", epoch, page);
    let inbox: Vec<Seen> = (1..=12).map(|d| seen(d, 10 * d)).collect();
    // Before any page this version reads.
    older("E1", &inbox[..4]);
    check("E1", &inbox[..5]).unwrap().unwrap();
    // Between two of them, and with the first ones acked.
    older("E1", &inbox[..8]);
    check("E1", &inbox[5..9]).unwrap().unwrap();
    // It may be the first to see a new epoch, which numbers what is left
    // afresh.
    let left: Vec<Seen> = (1..=3).map(|d| seen(d, 90 + 10 * d)).collect();
    older("E2", &left[..2]);
    check("E2", &left).unwrap().unwrap();
    // What this version read itself is known, all the same.
    let bad = check("E2", &[seen(2, 105)]).unwrap().unwrap_err();
    assert_eq!(bad.check, Check::Seq);
    assert!(bad.reason.contains("was read before"), "{bad}");
}

/// A small random number generator (xorshift): the same numbers on each run.
struct Numbers(u64);

impl Numbers {
    /// The next one, below `n`.
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

/// One agent's inbox on a board where nothing is wrong.
#[derive(Default)]
struct Inbox {
    epoch: usize,
    /// The seq of each delivery of the epoch: the first has dseq 1.
    seqs: Vec<i64>,
    acked: usize,
}

impl Inbox {
    fn page(&self, limit: usize) -> (String, Vec<Seen>) {
        let unacked = self.seqs.iter().enumerate().skip(self.acked);
        let page = unacked.take(limit).map(|(i, seq)| Seen {
            prev: format!("h{}", seq - 1),
            ..seen(i as i64 + 1, *seq)
        });
        (format!("E{}", self.epoch), page.collect())
    }
}

/// Pages come in any order, long after they were asked for, while the agent
/// acks elsewhere, the delivery epoch changes, and an older daemon reads too.
#[test]
fn a_board_where_nothing_is_wrong_is_never_refused() {
    for round in 1..=40 {
        let path = common::temp_dir("store-healthy").join("daemon.sqlite");
        let s = Store::open(&path).unwrap();
        let old = rusqlite::Connection::open(&path).unwrap();
        old.pragma_update(None, "synchronous", "OFF").unwrap();
        let mut rng = Numbers(0x9E37_79B9_7F4A_7C15 ^ round);
        let mut seq = 0;
        let mut inboxes = [Inbox::default(), Inbox::default()];
        let mut asked = [const { Vec::new() }; 2];
        let mut older = [const { Vec::new() }; 2];
        for step in 0..400 {
            let i = rng.below(2);
            let agent = ["codex@cave", "claude@cave"][i];
            let inbox = &mut inboxes[i];
            match rng.below(100) {
                0..30 => {
                    seq += 1 + rng.below(3) as i64;
                    inbox.seqs.push(seq);
                }
                30..42 => {
                    let unacked = inbox.seqs.len() - inbox.acked;
                    inbox.acked += rng.below(unacked + 1);
                }
                42..44 => {
                    inbox.epoch += 1;
                    inbox.seqs.drain(..inbox.acked);
                    inbox.acked = 0;
                }
                44..64 => {
                    let noted = s.checked(B, agent).unwrap();
                    asked[i].push((noted, inbox.page(1 + rng.below(6))));
                }
                64..84 if !asked[i].is_empty() => {
                    let at = rng.below(asked[i].len());
                    let (noted, (epoch, page)) = asked[i].remove(at);
                    let got = s.check_receipts_from(B, agent, &epoch, noted.as_ref(), &page);
                    assert_eq!(got, Ok(Ok(())), "round {round}, step {step}: {page:?}");
                }
                84..92 => older[i].push(inbox.page(6)),
                92..100 if !older[i].is_empty() => {
                    let at = rng.below(older[i].len());
                    let (epoch, page): (String, Vec<Seen>) = older[i].remove(at);
                    older_daemon_reads(&old, agent, &epoch, &page);
                }
                _ => {}
            }
        }
    }
}

#[test]
fn a_delivery_whose_receipt_is_no_longer_kept_can_be_read_again() {
    let path = common::temp_dir("store-dropped").join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    let check = |page: &[Seen]| s.check_receipts(B, "codex@cave", "E1", page).unwrap();
    check(&[seen(1, 10), seen(2, 20), seen(3, 1_000)]).unwrap();
    // Another agent's receipts take the place of the two oldest, one after the other.
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute(
        "INSERT INTO receipts_seen (board, seq, hash, prev)
         WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
         SELECT ?1, 1000 + 4 * i, 'h', 'p' FROM n",
        rusqlite::params![B, KEPT - 3],
    )
    .unwrap();
    // A process drops the old ones when it first adds one.
    let add = |dseq: i64, seq: i64| {
        let other = Store::open(&path).unwrap();
        let page = [seen(dseq, seq)];
        other
            .check_receipts(B, "claude@cave", "E1", &page)
            .unwrap()
            .unwrap();
    };
    add(1, 10 * KEPT);
    assert_eq!(s.receipts_known(B).unwrap(), KEPT);
    let oldest: i64 = conn
        .query_row("SELECT MIN(seq) FROM receipts_seen", [], |r| r.get(0))
        .unwrap();
    assert_eq!(oldest, 20);
    add(2, 10 * KEPT + 5);
    // Nobody acked them, so they are read again, and again after that.
    for _ in 0..2 {
        check(&[seen(1, 10), seen(2, 20), seen(3, 1_000)]).unwrap();
    }
    // The seq each was read with is still known: one that also comes between
    // those of its neighbours does not pass.
    let bad = check(&[seen(2, 500)]).unwrap_err();
    assert_eq!(bad.check, Check::Seq);
    assert!(bad.reason.contains("was read before"), "{bad}");
}

#[test]
fn only_the_newest_deliveries_read_are_kept() {
    let path = common::temp_dir("store-deliveries").join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    let check = |page: &[Seen]| s.check_receipts(B, "codex@cave", "E1", page).unwrap();
    let pages: Vec<Vec<Seen>> = (0..52)
        .map(|p| {
            (1..=200)
                .map(|i| seen(200 * p + i, 4 * (200 * p + i)))
                .collect()
        })
        .collect();
    for page in &pages {
        check(page).unwrap();
    }
    let conn = rusqlite::Connection::open(&path).unwrap();
    let kept: (i64, i64) = conn
        .query_row("SELECT COUNT(*), MIN(dseq) FROM deliveries_seen", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(kept, (10_000, 401));
    // The newest page is read again until it is acked. One that starts so
    // far back that nothing of it is kept was never due again.
    check(&pages[51]).unwrap();
    assert_eq!(check(&[seen(5, 18)]).unwrap_err().check, Check::Seq);
    // Nor does every epoch keep its own: the last eight do.
    for epoch in 2..=12 {
        s.check_receipts(B, "codex@cave", &format!("E{epoch}"), &[seen(1, 50_000)])
            .unwrap()
            .unwrap();
    }
    let kept: (i64, bool) = conn
        .query_row(
            "SELECT COUNT(*), MAX(epoch = 'E12') FROM deliveries_seen",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(kept, (8, true));
}

#[test]
fn an_older_store_reads_its_deliveries_again() {
    for version in [2, 3, 4] {
        let path = common::temp_dir("store-old-reads").join("daemon.sqlite");
        let s = Store::open(&path).unwrap();
        let page = [seen(1, 10), seen(2, 2 * KEPT)];
        let check = |s: &Store, page: &[Seen]| s.check_receipts(B, "codex@cave", "E1", page);
        check(&s, &page).unwrap().unwrap();
        let conn = rusqlite::Connection::open(&path).unwrap();
        match version {
            4 => conn
                .execute_batch("DROP TABLE deliveries_seen; UPDATE schema_version SET version = 4;")
                .unwrap(),
            _ => undo_version_4(&conn),
        }
        if version == 2 {
            conn.execute_batch("DROP TABLE pending_claims; UPDATE schema_version SET version = 2;")
                .unwrap();
        }
        // Before version 4 a store dropped what was KEPT seqs behind the
        // newest, however few receipts it held.
        conn.execute("DELETE FROM receipts_seen WHERE seq = 10", [])
            .unwrap();
        drop(conn);
        let s = Store::open(&path).unwrap();
        for _ in 0..2 {
            assert_eq!(check(&s, &page), Ok(Ok(())), "version {version}");
        }
        // From then on a dseq that comes back is noticed.
        let bad = check(&s, &[seen(1, 15)]).unwrap().unwrap_err();
        assert_eq!(bad.check, Check::Seq, "version {version}");
    }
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
    assert_eq!(
        s.record_pickup(&pickup("THE-1", "sess-a", 1, 10)).unwrap(),
        Recorded::New
    );
    // The same receipt again (a retried claim) is not a second pickup.
    assert_eq!(
        s.record_pickup(&pickup("THE-1", "sess-x", 1, 10)).unwrap(),
        Recorded::Before {
            session: "sess-a".into(),
            released: false,
        }
    );
    s.record_pickup(&pickup("THE-1", "sess-b", 2, 20)).unwrap();
    s.record_pickup(&pickup("THE-2", "sess-a", 1, 15)).unwrap();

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

#[cfg(unix)]
#[test]
fn the_state_file_and_its_wal_are_private() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    let dir = common::temp_dir("store-mode");
    let path = dir.join("daemon.sqlite");
    let files = ["daemon.sqlite", "daemon.sqlite-wal", "daemon.sqlite-shm"];

    // A new store, under the umask the tests run with.
    let s = Store::open(&path).unwrap();
    s.set_dispatched(B, "codex@cave", "E1", 1).unwrap();
    for f in files {
        assert_eq!(mode(&dir.join(f)), 0o600, "{f}");
    }

    // Files left open to others, by an older build or a restore. The first
    // store stays open, so its WAL files are still there.
    for f in files {
        let loose = std::fs::Permissions::from_mode(0o666);
        std::fs::set_permissions(dir.join(f), loose).unwrap();
    }
    let again = Store::open(&path).unwrap();
    for f in files {
        assert_eq!(mode(&dir.join(f)), 0o600, "{f}");
    }
    assert_eq!(again.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 1);
}

/// Run `f` on `n` threads that start together, each given its number.
fn together<T: Send>(n: usize, f: impl Fn(usize) -> T + Sync) -> Vec<T> {
    let start = std::sync::Barrier::new(n);
    let (start, f) = (&start, &f);
    std::thread::scope(|s| {
        let threads: Vec<_> = (0..n)
            .map(|i| {
                s.spawn(move || {
                    start.wait();
                    f(i)
                })
            })
            .collect();
        threads.into_iter().map(|t| t.join().unwrap()).collect()
    })
}

#[test]
fn processes_checking_receipts_at_once_wait_for_each_other() {
    let dir = common::temp_dir("store-checks");
    let path = dir.join("daemon.sqlite");
    drop(Store::open(&path).unwrap());
    // Each has a connection of its own, as the daemon and a claim have.
    together(4, |i| {
        let s = Store::open(&path).unwrap();
        for n in 0..100 {
            let seq = ((n * 4 + i as i64) + 1) * 10;
            let seen = Seen {
                dseq: seq,
                seq,
                hash: format!("h{seq}"),
                prev: "p".into(),
            };
            let agent = format!("agent-{i}@cave");
            let checked = if n % 2 == 0 {
                s.check_own_receipt(B, &seen)
            } else {
                s.check_receipts(B, &agent, "E1", std::slice::from_ref(&seen))
            };
            assert_eq!(checked, Ok(Ok(())), "thread {i}, receipt {n}");
        }
    });
}

/// Open the store at `path`, again when others held it for as long as an
/// opening waits: a slow disk does that. An opening that gives up before is
/// an error.
fn open_beside_others(path: &std::path::Path) -> Store {
    for _ in 0..12 {
        let began = std::time::Instant::now();
        match Store::open(path) {
            Ok(s) => return s,
            Err(e) => {
                let waited = began.elapsed() >= std::time::Duration::from_secs(5);
                assert!(waited && e.0.contains("database is locked"), "{e}");
            }
        }
    }
    panic!("the store was held for a minute");
}

#[test]
fn processes_opening_a_new_store_at_once_all_get_it() {
    for _ in 0..10 {
        let dir = common::temp_dir("store-race");
        let path = dir.join("daemon.sqlite");
        for s in together(8, |_| open_beside_others(&path)) {
            assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        }
        let mode: String = rusqlite::Connection::open(&path)
            .unwrap()
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
    }
}

#[test]
fn processes_upgrading_a_store_at_once_all_get_it() {
    for _ in 0..10 {
        let dir = common::temp_dir("store-upgrade");
        let path = dir.join("daemon.sqlite");
        drop(Store::open(&path).unwrap());
        let conn = rusqlite::Connection::open(&path).unwrap();
        undo_version_4(&conn);
        conn.execute_batch("DROP TABLE pending_claims; UPDATE schema_version SET version = 2;")
            .unwrap();
        drop(conn);
        for s in together(8, |_| open_beside_others(&path)) {
            assert_eq!(s.schema_version().unwrap(), SCHEMA_VERSION);
        }
    }
}

#[test]
fn one_boards_receipts_can_be_forgotten() {
    let s = Store::open_in_memory().unwrap();
    let seen = |seq: i64, hash: &str| Seen {
        dseq: seq,
        seq,
        hash: hash.into(),
        prev: "p".into(),
    };
    for (board, agent) in [
        (B, "codex@cave"),
        (B, "claude@cave"),
        ("other", "codex@cave"),
    ] {
        s.check_receipts(board, agent, "E1", &[seen(5, "a"), seen(9, "a")])
            .unwrap()
            .unwrap();
        s.set_dispatched(board, agent, "E1", 9).unwrap();
    }
    s.set_started(B, "codex@cave", "E1", 8).unwrap();
    s.record_pickup(&pickup("THE-1", "sess-a", 1, 9)).unwrap();
    s.record_lease_ends(
        B,
        "codex@cave",
        &[LeaseEnd {
            card: "THE-1".into(),
            seq: 12,
            at: 1,
            why: "expired".into(),
        }],
    )
    .unwrap();
    assert_eq!(s.receipts_known(B).unwrap(), 2);

    assert_eq!(s.forget_receipts(B).unwrap(), 2);
    assert_eq!(s.receipts_known(B).unwrap(), 0);
    // The board goes on from a backup taken at 5, in the same epoch: seq and
    // dseq 6 and on come again with other receipts, and are handed on.
    for agent in ["codex@cave", "claude@cave"] {
        assert_eq!(s.dispatched(B, agent).unwrap(), None);
        let again = s.check_receipts(B, agent, "E1", &[seen(6, "b"), seen(9, "b")]);
        assert_eq!(again, Ok(Ok(())), "{agent}");
    }
    // So is the seq of an old pickup, by another session's claim that no
    // lease end from before the restore touches.
    assert_eq!(s.pickups_for_board(B).unwrap(), []);
    let again = s.record_pickup(&pickup("THE-1", "sess-b", 1, 9)).unwrap();
    assert_eq!(again, Recorded::New);
    // A new delivery whose wake has not started still waits for one.
    s.set_dispatched(B, "codex@cave", "E1", 7).unwrap();
    assert!(s.hand_on_waiting(B, "codex@cave").unwrap());
    // The other board's are still there.
    assert_eq!(s.receipts_known("other").unwrap(), 2);
    assert_eq!(
        s.dispatched("other", "codex@cave").unwrap().unwrap().dseq,
        9
    );
    let fork = s.check_receipts("other", "codex@cave", "E1", &[seen(9, "b")]);
    assert_eq!(fork.unwrap().unwrap_err().check, Check::Fork);
}

#[test]
fn a_store_knows_whether_another_process_has_it_open() {
    let dir = common::temp_dir("store-shared");
    let path = dir.join("daemon.sqlite");
    let s = Store::open(&path).unwrap();
    s.set_busy_timeout(std::time::Duration::from_millis(50))
        .unwrap();
    assert!(!s.is_open_elsewhere().unwrap());
    let other = Store::open(&path).unwrap();
    assert!(s.is_open_elsewhere().unwrap());
    // Asking changed nothing: both go on as before.
    other.set_dispatched(B, "codex@cave", "E1", 1).unwrap();
    s.set_dispatched(B, "codex@cave", "E1", 2).unwrap();
    assert_eq!(other.dispatched(B, "codex@cave").unwrap().unwrap().dseq, 2);
    drop(other);
    assert!(!s.is_open_elsewhere().unwrap());
    let mode: String = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
}
