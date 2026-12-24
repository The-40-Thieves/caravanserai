//! The daemon's own state: one SQLite file in WAL mode.
//!
//! It holds what the daemon learned and where it is:
//!
//! * `homes`: the newest verified home record per board (section 12.3).
//! * `wake_cursors`: the partyline cursor per board and agent, with the home
//!   it belongs to. A cursor from another home is ignored: a new host has a
//!   new partyline log.
//! * `dispatched`: the highest `dseq` handed to the dispatcher per board and
//!   agent, with the delivery epoch it belongs to (section 9.2).
//! * `started`: the highest `dseq` whose wake started, per board, agent and
//!   delivery epoch. Wakes start in `dseq` order, so a delivery handed on
//!   above it was still waiting when the daemon stopped.
//! * `pickups`: which session claimed which card, under which lease epoch and
//!   claim receipt. This is the join key agent-graph reads (THE-1936).
//! * `receipts_seen` and `receipt_order`: the hashes of the newest receipts
//!   seen per board, by `seq`, and the last receipt checked per agent, for the
//!   receipt checks ([`crate::receipts`]).
//! * `deliveries_seen`: the `seq` each of an agent's newest deliveries was
//!   read with in one delivery epoch, so a `dseq` that comes back with another
//!   receipt is noticed.
//! * `pending_claims`: the message ID and lease of a claim sent before its
//!   pickup was stored, so a retry sends the same envelope and the board
//!   replays its receipt.
//! * `lease_ends`: per agent and card, the newest delivery read that ends a
//!   lease, so a claim recorded after its loss was read is not taken for a
//!   held card.
//!
//! The methods are blocking. Async code runs them through [`Store::call`],
//! which moves the work to tokio's blocking pool.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex};

use caravanserai_core::HomeRecord;
use partyline_client::Cursor;
use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::Serialize;

use crate::api::InboxItem;
use crate::pickup::{Claim, committed_at, lease_ends, lost};
use crate::receipts::{Bad, Check, KEPT, Seen};

/// The schema version this build writes.
pub const SCHEMA_VERSION: i64 = 5;

/// A store failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreError(pub String);

impl std::fmt::Display for StoreError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "store: {}", self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<rusqlite::Error> for StoreError {
    fn from(e: rusqlite::Error) -> Self {
        StoreError(e.to_string())
    }
}

pub type Result<T, E = StoreError> = std::result::Result<T, E>;

/// A board's learned home.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LearnedHome {
    pub home: String,
    /// The verified record, as served.
    pub record: String,
    pub since: i64,
    /// When the daemon stored it, in ms.
    pub learned_at: i64,
}

/// The highest delivery handed to the dispatcher.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dispatched {
    pub epoch: String,
    pub dseq: i64,
}

/// One pickup: a session claimed a card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Pickup {
    pub board: String,
    pub card: String,
    pub agent: String,
    pub session: String,
    /// The card's lease epoch after the claim.
    pub lease_epoch: i64,
    /// The claim receipt's `seq`.
    pub seq: i64,
    /// The claim receipt's `committed_at`, in board time.
    pub claimed_at: i64,
    /// When the pickup ended, if it has.
    pub released_at: Option<i64>,
}

/// What [`Store::record_pickup`] and [`Store::record_claimed`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Recorded {
    /// The pickup is stored.
    New,
    /// This claim receipt was recorded before (a retried claim returns the
    /// same receipt), for the session named here.
    Before {
        session: String,
        /// The pickup is released: the lease of the claim is gone.
        released: bool,
    },
    /// A delivery read before this call shows that the lease is gone
    /// ([`Store::record_lease_ends`]): the pickup is stored as released.
    Lost {
        /// When the lease ended, in board time.
        at: i64,
        why: String,
    },
}

/// A delivery that ends whatever lease its card had, as
/// [`crate::pickup::lost`] tells.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseEnd {
    pub card: String,
    /// The `seq` and `committed_at` of the delivery's receipt.
    pub seq: i64,
    pub at: i64,
    pub why: String,
}

/// A pickup [`Store::end_leases`] released.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ended {
    /// The pickup, as it was before.
    pub pickup: Pickup,
    /// When it ended, in board time.
    pub at: i64,
    pub why: String,
    /// The `dseq` of the delivery that shows the lease is gone. `None` for a
    /// pickup left open from before the agent's newest claim of the card,
    /// which says nothing about a run.
    pub shown_by: Option<i64>,
}

/// A claim as it is to be sent: see [`Store::pending_claim`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingClaim {
    pub message_id: String,
    pub lease_ms: Option<u64>,
    /// An earlier run sent this claim and never learned its outcome, so the
    /// receipt it gets may be an old one.
    pub sent_before: bool,
}

/// The daemon's store. Clones share one connection.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// Shared by every clone, like the connection.
    events: Arc<std::sync::RwLock<crate::events::EventLog>>,
    /// How many receipts of each board this process has remembered since it
    /// last dropped the board's old ones. A board it has yet to do that for
    /// is not in here.
    added: Arc<Mutex<HashMap<String, usize>>>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Store")
    }
}

const SCHEMA: &str = "
CREATE TABLE homes (
    board TEXT PRIMARY KEY,
    home TEXT NOT NULL,
    record TEXT NOT NULL,
    since INTEGER NOT NULL,
    learned_at INTEGER NOT NULL
);
CREATE TABLE wake_cursors (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    home TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (board, agent)
);
CREATE TABLE dispatched (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    epoch TEXT NOT NULL,
    dseq INTEGER NOT NULL,
    PRIMARY KEY (board, agent)
);
CREATE TABLE pickups (
    board TEXT NOT NULL,
    card TEXT NOT NULL,
    agent TEXT NOT NULL,
    session TEXT NOT NULL,
    lease_epoch INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    claimed_at INTEGER NOT NULL,
    released_at INTEGER,
    PRIMARY KEY (board, seq)
);
CREATE INDEX pickups_by_card ON pickups (board, card);
CREATE INDEX pickups_by_session ON pickups (session);
";

/// Version 2: the receipt checks.
const RECEIPTS: &str = "
CREATE TABLE receipts_seen (
    board TEXT NOT NULL,
    seq INTEGER NOT NULL,
    hash TEXT NOT NULL,
    prev TEXT NOT NULL,
    PRIMARY KEY (board, seq)
);
CREATE TABLE receipt_order (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    epoch TEXT NOT NULL,
    dseq INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (board, agent)
);
";

/// Version 3: claims sent but not yet stored as pickups.
const PENDING_CLAIMS: &str = "
CREATE TABLE pending_claims (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    card TEXT NOT NULL,
    generation INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (board, agent, card, generation)
);
";

/// Version 4. A pending claim keeps the lease it was sent with, as decimal
/// text or `default`, and NULL while a retry may name another; and `sent`:
/// 1 while the board may have committed it unknown to the daemon.
const VERSION_4: &str = "
ALTER TABLE pending_claims ADD COLUMN lease TEXT;
ALTER TABLE pending_claims ADD COLUMN sent INTEGER NOT NULL DEFAULT 1;
CREATE TABLE lease_ends (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    card TEXT NOT NULL,
    seq INTEGER NOT NULL,
    at INTEGER NOT NULL,
    why TEXT NOT NULL,
    PRIMARY KEY (board, agent, card)
);
CREATE INDEX lease_ends_by_seq ON lease_ends (board, agent, seq);
CREATE TABLE started (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    epoch TEXT NOT NULL,
    dseq INTEGER NOT NULL,
    PRIMARY KEY (board, agent, epoch)
);
INSERT INTO started SELECT board, agent, epoch, dseq FROM dispatched;
";

/// Version 5: the deliveries read, by `dseq`. An older store did not keep
/// them, and neither does a daemon of an older version that still runs on the
/// updated store. So `receipt_order` does not say which are here.
const DELIVERIES: &str = "
CREATE TABLE deliveries_seen (
    board TEXT NOT NULL,
    agent TEXT NOT NULL,
    epoch TEXT NOT NULL,
    dseq INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (board, agent, epoch, dseq)
);
";

/// How many of each agent's deliveries keep their `seq`, the newest of an
/// epoch. A page starts after the agent's cursor, which only rises, and holds
/// at most 200. So one read again is among the last 200, and this is far more.
const KEPT_DELIVERIES: i64 = 10_000;

/// How many delivery epochs of an agent keep them, those read last. A late page
/// of an old epoch looks like a change back to it, and must not drop what the
/// pages of the new one, on their way at the time, are checked against.
const KEPT_EPOCHS: i64 = 8;

/// How many cards per agent [`Store::record_lease_ends`] keeps, those with
/// the newest ends. A claim is recorded soon after the board commits it, so
/// this is far more than can end in between.
const LEASE_ENDS_KEPT: i64 = 10_000;

/// Create `dir` private to this user, or check that an existing one is.
/// Missing parents are created with the default mode; only `dir` itself is
/// made private.
#[cfg(unix)]
pub fn private_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let cannot_create =
        |e: std::io::Error| StoreError(format!("cannot create {}: {e}", dir.display()));
    if let Some(parent) = dir.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(cannot_create)?;
    }
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => {}
        Err(e) => return Err(cannot_create(e)),
    }
    let mode = std::fs::metadata(dir)
        .map_err(|e| StoreError(format!("cannot read {}: {e}", dir.display())))?
        .permissions()
        .mode();
    if mode & 0o077 != 0 {
        return Err(StoreError(format!(
            "the state directory {} is open to other users (mode {:o}); it will hold keys, so make it private: chmod 700 {}",
            dir.display(),
            mode & 0o777,
            dir.display()
        )));
    }
    Ok(())
}

/// Create `dir`. On Windows it inherits its parent's ACL, which inside the
/// user profile is private to the user.
#[cfg(not(unix))]
pub fn private_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir)
        .map_err(|e| StoreError(format!("cannot create {}: {e}", dir.display())))
}

/// The fork and `prev` checks of `page` against the receipts seen before and
/// against each other.
fn check_links(tx: &Transaction<'_>, board: &str, page: &[Seen]) -> Result<Result<(), Bad>> {
    let stored_hash = |seq: i64| -> Result<Option<String>> {
        Ok(tx
            .query_row(
                "SELECT hash FROM receipts_seen WHERE board = ?1 AND seq = ?2",
                params![board, seq],
                |r| r.get(0),
            )
            .optional()?)
    };
    let bad = |check, dseq, reason: String| {
        Ok(Err(Bad {
            check,
            dseq,
            reason,
        }))
    };

    // Forks: within the page, then against what was seen before.
    let mut hashes: HashMap<i64, &str> = HashMap::new();
    for s in page {
        if let Some(h) = hashes.insert(s.seq, &s.hash)
            && h != s.hash
        {
            return bad(
                Check::Fork,
                s.dseq,
                format!("two receipts with seq {} differ", s.seq),
            );
        }
    }
    for s in page {
        if let Some(h) = stored_hash(s.seq)?
            && h != s.hash
        {
            return bad(
                Check::Fork,
                s.dseq,
                format!("seq {} differs from the receipt seen before", s.seq),
            );
        }
    }
    // prev, where the receipt before is known: seen earlier or on this
    // page. And the other way round: a receipt seen earlier whose
    // predecessor only arrives now, perhaps through another agent, is
    // checked now, so the outcome does not depend on reading order.
    let stored_prev = |seq: i64| -> Result<Option<String>> {
        Ok(tx
            .query_row(
                "SELECT prev FROM receipts_seen WHERE board = ?1 AND seq = ?2",
                params![board, seq],
                |r| r.get(0),
            )
            .optional()?)
    };
    for s in page {
        let before = match hashes.get(&(s.seq - 1)) {
            Some(h) => Some((*h).to_owned()),
            None => stored_hash(s.seq - 1)?,
        };
        if let Some(h) = before
            && h != s.prev
        {
            return bad(
                Check::Prev,
                s.dseq,
                format!("prev is not the hash of receipt {}", s.seq - 1),
            );
        }
        if !hashes.contains_key(&(s.seq + 1))
            && let Some(p) = stored_prev(s.seq + 1)?
            && p != s.hash
        {
            return bad(
                Check::Prev,
                s.dseq,
                format!("receipt {} seen before does not follow this one", s.seq + 1),
            );
        }
    }
    Ok(Ok(()))
}

/// Drops all but the `?2` newest receipts of board `?1`. The subquery walks
/// the primary key back from the newest, so with nothing to drop it reads at
/// most `?2` index entries and finds no row to compare with.
const DROP_OLD_RECEIPTS: &str = "DELETE FROM receipts_seen WHERE board = ?1 AND seq <=
    (SELECT seq FROM receipts_seen WHERE board = ?1 ORDER BY seq DESC LIMIT 1 OFFSET ?2)";

/// How many receipts of a board a process adds before it drops the old ones
/// again. That walks all the board has, with the store locked, so it is not
/// done for every write.
const DROP_EVERY: usize = 1_000;

/// Store the pickup `p`, unless its claim receipt is recorded already: as
/// released, when a delivery read before shows its lease is gone.
fn insert_pickup(tx: &Transaction<'_>, p: &Pickup) -> Result<Recorded> {
    let n = tx.execute(
        "INSERT INTO pickups (board, card, agent, session, lease_epoch, seq, claimed_at, released_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (board, seq) DO NOTHING",
        params![
            p.board,
            p.card,
            p.agent,
            p.session,
            p.lease_epoch,
            p.seq,
            p.claimed_at,
            p.released_at
        ],
    )?;
    if n == 0 {
        return Ok(tx.query_row(
            "SELECT session, released_at IS NOT NULL FROM pickups WHERE board = ?1 AND seq = ?2",
            params![p.board, p.seq],
            |r| {
                Ok(Recorded::Before {
                    session: r.get(0)?,
                    released: r.get(1)?,
                })
            },
        )?);
    }
    let end: Option<(i64, String)> = tx
        .query_row(
            "SELECT at, why FROM lease_ends
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND seq > ?4",
            params![p.board, p.agent, p.card, p.seq],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let Some((at, why)) = end else {
        return Ok(Recorded::New);
    };
    tx.execute(
        "UPDATE pickups SET released_at = ?3 WHERE board = ?1 AND seq = ?2",
        params![p.board, p.seq, at],
    )?;
    Ok(Recorded::Lost { at, why })
}

/// Keep the deliveries `ends` to `agent` on `board`, the newest per card.
fn insert_lease_ends(
    tx: &Transaction<'_>,
    board: &str,
    agent: &str,
    ends: &[LeaseEnd],
) -> Result<()> {
    for e in ends {
        tx.execute(
            "INSERT INTO lease_ends (board, agent, card, seq, at, why)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (board, agent, card) DO UPDATE SET seq = ?4, at = ?5, why = ?6
             WHERE excluded.seq > lease_ends.seq",
            params![board, agent, e.card, e.seq, e.at, e.why],
        )?;
    }
    tx.execute(
        "DELETE FROM lease_ends WHERE board = ?1 AND agent = ?2 AND seq <=
             (SELECT seq FROM lease_ends WHERE board = ?1 AND agent = ?2
              ORDER BY seq DESC LIMIT 1 OFFSET ?3)",
        params![board, agent, LEASE_ENDS_KEPT],
    )?;
    Ok(())
}

/// Every pickup of a card, oldest first, as a filter for [`pickups`]. Without
/// the `+` SQLite takes the order from the primary key and reads every pickup
/// of the board, instead of finding the card's few by `pickups_by_card`.
const OF_CARD: &str = "WHERE board = ?1 AND card = ?2 ORDER BY +seq";

/// The pickups that `filter` picks and orders.
fn pickups(conn: &Connection, filter: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<Pickup>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT board, card, agent, session, lease_epoch, seq, claimed_at, released_at FROM pickups {filter}"
    ))?;
    let rows = stmt.query_map(args, |r| {
        Ok(Pickup {
            board: r.get(0)?,
            card: r.get(1)?,
            agent: r.get(2)?,
            session: r.get(3)?,
            lease_epoch: r.get(4)?,
            seq: r.get(5)?,
            claimed_at: r.get(6)?,
            released_at: r.get(7)?,
        })
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

/// Make the state file private to this user, before SQLite opens it: create
/// it with mode 0600 if it is missing, whatever the umask, and tighten one
/// that is there. SQLite gives the WAL files it creates the mode of the
/// state file; ones left by an earlier run are tightened too.
#[cfg(unix)]
fn private_file(path: &Path) -> Result<()> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let tighten = |p: &Path| match std::fs::metadata(p) {
        Ok(m) if m.permissions().mode() & 0o077 != 0 => {
            std::fs::set_permissions(p, std::fs::Permissions::from_mode(0o600))
        }
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    };
    let beside = |suffix: &str| {
        let mut p = path.as_os_str().to_owned();
        p.push(suffix);
        std::path::PathBuf::from(p)
    };
    std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
        .and_then(|_| tighten(path))
        .and_then(|()| tighten(&beside("-wal")))
        .and_then(|()| tighten(&beside("-shm")))
        .map_err(|e| StoreError(format!("cannot make {} private: {e}", path.display())))
}

/// On Windows the state file inherits its directory's ACL.
#[cfg(not(unix))]
fn private_file(_path: &Path) -> Result<()> {
    Ok(())
}

/// How long to wait on another connection's lock.
const BUSY_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Whether another connection's lock made a statement fail.
fn is_busy(e: &rusqlite::Error) -> bool {
    e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy)
}

/// Switch to WAL mode. SQLite's own busy wait does not cover the switch when
/// two connections make it at once on a new file, so it is tried again here.
fn use_wal(conn: &Connection) -> Result<()> {
    let give_up = std::time::Instant::now() + BUSY_WAIT;
    loop {
        match conn.pragma_update(None, "journal_mode", "WAL") {
            Err(e) if is_busy(&e) && std::time::Instant::now() < give_up => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            switched => return Ok(switched?),
        }
    }
}

/// A transaction that reads before it writes. It takes the write lock at its
/// start: SQLite never waits for the lock halfway, since what was read may
/// have changed by then, so the write would fail when another process wrote
/// first.
fn read_then_write(conn: &mut Connection) -> Result<Transaction<'_>> {
    Ok(conn.transaction_with_behavior(TransactionBehavior::Immediate)?)
}

impl Store {
    /// Open or create the store at `path`, in WAL mode.
    ///
    /// The state directory must be private: on Unix it is created with mode
    /// 0700, and an existing one that group or others can use is refused.
    /// The files in it are made mode 0600.
    /// On Windows it inherits its ACL, so it belongs inside the user profile.
    pub fn open(path: &Path) -> Result<Store> {
        let dir = path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        private_dir(dir)?;
        private_file(path)?;
        let conn = Connection::open(path)?;
        // Before anything that takes a lock, so a second process opening the
        // store waits.
        conn.busy_timeout(BUSY_WAIT)?;
        use_wal(&conn)?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        Store::init(conn)
    }

    /// How long a statement waits on another connection's lock before it
    /// fails. `open` sets five seconds.
    pub fn set_busy_timeout(&self, wait: std::time::Duration) -> Result<()> {
        self.lock().busy_timeout(wait)?;
        Ok(())
    }

    /// A store that lives in memory, for tests.
    pub fn open_in_memory() -> Result<Store> {
        Store::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Store> {
        let tx = read_then_write(&mut conn)?;
        tx.execute(
            "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)",
            [],
        )?;
        let version: Option<i64> = tx
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .optional()?;
        match version {
            None => {
                tx.execute_batch(SCHEMA)?;
                tx.execute_batch(RECEIPTS)?;
                tx.execute_batch(PENDING_CLAIMS)?;
                tx.execute_batch(VERSION_4)?;
                tx.execute_batch(DELIVERIES)?;
                tx.execute(
                    "INSERT INTO schema_version (version) VALUES (?1)",
                    [SCHEMA_VERSION],
                )?;
            }
            Some(1) => {
                tx.execute_batch(RECEIPTS)?;
                tx.execute_batch(PENDING_CLAIMS)?;
                tx.execute_batch(VERSION_4)?;
                tx.execute_batch(DELIVERIES)?;
                tx.execute("UPDATE schema_version SET version = ?1", [SCHEMA_VERSION])?;
            }
            Some(2) => {
                tx.execute_batch(PENDING_CLAIMS)?;
                tx.execute_batch(VERSION_4)?;
                tx.execute_batch(DELIVERIES)?;
                tx.execute("UPDATE schema_version SET version = ?1", [SCHEMA_VERSION])?;
            }
            Some(3) => {
                tx.execute_batch(VERSION_4)?;
                tx.execute_batch(DELIVERIES)?;
                tx.execute("UPDATE schema_version SET version = ?1", [SCHEMA_VERSION])?;
            }
            Some(4) => {
                tx.execute_batch(DELIVERIES)?;
                tx.execute("UPDATE schema_version SET version = ?1", [SCHEMA_VERSION])?;
            }
            Some(SCHEMA_VERSION) => {}
            Some(v) => {
                return Err(StoreError(format!(
                    "schema version {v} is not {SCHEMA_VERSION}; this build cannot use the store"
                )));
            }
        }
        tx.commit()?;
        Ok(Store {
            conn: Arc::new(Mutex::new(conn)),
            events: Arc::default(),
            added: Arc::default(),
        })
    }

    /// The same store, writing board events to `events`. Every clone of
    /// the store, made before or after, writes to it too.
    pub fn with_events(self, events: crate::events::EventLog) -> Store {
        *self.events.write().unwrap_or_else(|e| e.into_inner()) = events;
        self
    }

    /// The event log: off unless [`Store::with_events`] set one.
    pub fn events(&self) -> crate::events::EventLog {
        self.events
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Run blocking store work on tokio's blocking pool.
    pub async fn call<T, F>(&self, f: F) -> Result<T>
    where
        T: Send + 'static,
        F: FnOnce(&Store) -> Result<T> + Send + 'static,
    {
        let store = self.clone();
        tokio::task::spawn_blocking(move || f(&store))
            .await
            .map_err(|e| StoreError(format!("blocking task failed: {e}")))?
    }

    /// The schema version on disk.
    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .lock()
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))?)
    }

    /// The board's learned home, if any.
    pub fn learned_home(&self, board: &str) -> Result<Option<LearnedHome>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT home, record, since, learned_at FROM homes WHERE board = ?1",
                [board],
                |r| {
                    Ok(LearnedHome {
                        home: r.get(0)?,
                        record: r.get(1)?,
                        since: r.get(2)?,
                        learned_at: r.get(3)?,
                    })
                },
            )
            .optional()?)
    }

    /// Store a verified home record as the board's learned home, unless the
    /// stored one is newer, or as new and naming another home. Two refreshes
    /// that finish out of order, in this process or another, then cannot
    /// move the board back to an older home or hide a fork. Returns the home
    /// and `since` the store holds after the call, for the caller to compare
    /// with the record's.
    pub fn set_learned_home(&self, record: &HomeRecord, at: i64) -> Result<(String, i64)> {
        let conn = self.lock();
        // One statement decides and writes, so nothing can come between.
        conn.execute(
            "INSERT INTO homes (board, home, record, since, learned_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (board) DO UPDATE SET home = ?2, record = ?3, since = ?4, learned_at = ?5
             WHERE excluded.since > homes.since
                OR (excluded.since = homes.since AND excluded.home = homes.home
                    AND excluded.record != homes.record)",
            params![record.board, record.home, record.text, record.since, at],
        )?;
        Ok(conn.query_row(
            "SELECT home, since FROM homes WHERE board = ?1",
            [&record.board],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    /// The stored partyline cursor, if it belongs to `home`.
    pub fn cursor(&self, board: &str, agent: &str, home: &str) -> Result<Option<Cursor>> {
        let row: Option<(i64, i64)> = self
            .lock()
            .query_row(
                "SELECT epoch, seq FROM wake_cursors WHERE board = ?1 AND agent = ?2 AND home = ?3",
                [board, agent, home],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(row.and_then(|(epoch, seq)| {
            Some(Cursor::new(
                u64::try_from(epoch).ok()?,
                u64::try_from(seq).ok()?,
            ))
        }))
    }

    /// Store the partyline cursor for `home`, replacing any other.
    pub fn set_cursor(&self, board: &str, agent: &str, home: &str, cursor: Cursor) -> Result<()> {
        let epoch = i64::try_from(cursor.epoch)
            .map_err(|_| StoreError("cursor epoch out of range".into()))?;
        let seq =
            i64::try_from(cursor.seq).map_err(|_| StoreError("cursor seq out of range".into()))?;
        self.lock().execute(
            "INSERT INTO wake_cursors (board, agent, home, epoch, seq) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (board, agent) DO UPDATE SET home = ?3, epoch = ?4, seq = ?5",
            params![board, agent, home, epoch, seq],
        )?;
        Ok(())
    }

    /// The highest delivery handed to the dispatcher, if any.
    pub fn dispatched(&self, board: &str, agent: &str) -> Result<Option<Dispatched>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT epoch, dseq FROM dispatched WHERE board = ?1 AND agent = ?2",
                [board, agent],
                |r| {
                    Ok(Dispatched {
                        epoch: r.get(0)?,
                        dseq: r.get(1)?,
                    })
                },
            )
            .optional()?)
    }

    /// Record the highest delivery handed to the dispatcher.
    pub fn set_dispatched(&self, board: &str, agent: &str, epoch: &str, dseq: i64) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO dispatched (board, agent, epoch, dseq) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (board, agent) DO UPDATE SET epoch = ?3, dseq = ?4",
            params![board, agent, epoch, dseq],
        )?;
        // What started in an epoch before says nothing any more.
        tx.execute(
            "DELETE FROM started WHERE board = ?1 AND agent = ?2 AND epoch != ?3",
            params![board, agent, epoch],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Record that the wakes for the deliveries up to `dseq` have started.
    pub fn set_started(&self, board: &str, agent: &str, epoch: &str, dseq: i64) -> Result<()> {
        self.lock().execute(
            "INSERT INTO started (board, agent, epoch, dseq) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (board, agent, epoch) DO UPDATE SET dseq = MAX(dseq, ?4)",
            params![board, agent, epoch, dseq],
        )?;
        Ok(())
    }

    /// Take the deliveries whose wakes never started as not handed on, so the
    /// next sync hands them on again. For a daemon that starts: its waiting
    /// wakes went with the one before. Returns whether there were any.
    pub fn hand_on_waiting(&self, board: &str, agent: &str) -> Result<bool> {
        let n = self.lock().execute(
            "UPDATE dispatched SET dseq = COALESCE(
                 (SELECT dseq FROM started
                  WHERE board = ?1 AND agent = ?2 AND epoch = dispatched.epoch), 0)
             WHERE board = ?1 AND agent = ?2 AND dseq > COALESCE(
                 (SELECT dseq FROM started
                  WHERE board = ?1 AND agent = ?2 AND epoch = dispatched.epoch), 0)",
            params![board, agent],
        )?;
        Ok(n > 0)
    }

    /// Run the receipt checks that compare `page` (one inbox page of
    /// `agent`, in `dseq` order, from [`crate::receipts::read_page`]) with
    /// the receipts seen before, and with each other. When every check
    /// passes, remember the page's receipts; when one fails, change nothing.
    /// One transaction, so two agents' pages are checked one after the other.
    pub fn check_receipts(
        &self,
        board: &str,
        agent: &str,
        epoch: &str,
        page: &[Seen],
    ) -> Result<Result<(), Bad>> {
        let noted = self.checked(board, agent)?;
        self.check_receipts_from(board, agent, epoch, noted.as_ref(), page)
    }

    /// How far `agent`'s deliveries are known: the epoch they were last checked
    /// in, and the highest `dseq` kept from it. `None` when none is, as after
    /// an update from a version that kept none.
    pub fn checked(&self, board: &str, agent: &str) -> Result<Option<(String, i64)>> {
        Ok(self
            .lock()
            .query_row(
                "SELECT epoch, MAX(d.dseq) FROM receipt_order
                 JOIN deliveries_seen d USING (board, agent, epoch)
                 WHERE board = ?1 AND agent = ?2 GROUP BY epoch",
                [board, agent],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?)
    }

    /// [`Store::check_receipts`] for a page asked for when [`Store::checked`]
    /// gave `noted`.
    ///
    /// An inbox has no gaps and starts after a cursor that only rises. The
    /// page that brought the noted delivery was kept whole, and this one starts
    /// no earlier. So every delivery up to the noted one that is still on the
    /// page was kept, with the same `seq`. One that was not reuses its `dseq`,
    /// as a board restored from a backup does. Above it only a different `seq`
    /// says so: other pages may have been read, acked and checked while this
    /// one was on its way, or read by a daemon of an older version, which moves
    /// `receipt_order` and keeps no delivery.
    pub fn check_receipts_from(
        &self,
        board: &str,
        agent: &str,
        epoch: &str,
        noted: Option<&(String, i64)>,
        page: &[Seen],
    ) -> Result<Result<(), Bad>> {
        let before = noted.filter(|(e, _)| e == epoch).map_or(0, |(_, d)| *d);
        let mut conn = self.lock();
        let tx = read_then_write(&mut conn)?;
        if let Err(bad) = check_links(&tx, board, page)? {
            return Ok(Err(bad));
        }
        // seq rises with dseq in one agent's inbox, across pages of one epoch.
        let end: Option<(String, i64, i64)> = tx
            .query_row(
                "SELECT epoch, dseq, seq FROM receipt_order WHERE board = ?1 AND agent = ?2",
                [board, agent],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let mut last = end
            .as_ref()
            .filter(|(e, _, _)| e == epoch)
            .map(|(_, d, s)| (*d, *s));
        for s in page {
            if let Some((dseq, seq)) = last {
                if s.dseq.cmp(&dseq) != s.seq.cmp(&seq) {
                    return Ok(Err(Bad {
                        check: Check::Seq,
                        dseq: s.dseq,
                        reason: format!(
                            "seq {} at dseq {} does not follow seq {seq} at dseq {dseq}",
                            s.seq, s.dseq
                        ),
                    }));
                }
                if s.dseq <= dseq {
                    let read: Option<i64> = tx
                        .query_row(
                            "SELECT seq FROM deliveries_seen
                             WHERE board = ?1 AND agent = ?2 AND epoch = ?3 AND dseq = ?4",
                            params![board, agent, epoch, s.dseq],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if read.map_or(s.dseq <= before, |seq| seq != s.seq) {
                        return Ok(Err(Bad {
                            check: Check::Seq,
                            dseq: s.dseq,
                            reason: format!(
                                "this dseq was read before, but not with seq {}",
                                s.seq
                            ),
                        }));
                    }
                    continue;
                }
            }
            last = Some((s.dseq, s.seq));
        }
        self.remember(&tx, board, page)?;
        if let Some((dseq, seq)) = last {
            tx.execute(
                "INSERT INTO receipt_order (board, agent, epoch, dseq, seq) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (board, agent) DO UPDATE SET epoch = ?3, dseq = ?4, seq = ?5",
                params![board, agent, epoch, dseq, seq],
            )?;
            tx.execute(
                "DELETE FROM deliveries_seen
                 WHERE board = ?1 AND agent = ?2 AND epoch = ?3 AND dseq <= ?4",
                params![board, agent, epoch, dseq - KEPT_DELIVERIES],
            )?;
            for s in page.iter().filter(|s| s.dseq > dseq - KEPT_DELIVERIES) {
                tx.execute(
                    "INSERT INTO deliveries_seen (board, agent, epoch, dseq, seq)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT (board, agent, epoch, dseq) DO NOTHING",
                    params![board, agent, epoch, s.dseq, s.seq],
                )?;
            }
            if end.is_some_and(|(e, _, _)| e != epoch) {
                tx.execute(
                    "DELETE FROM deliveries_seen WHERE board = ?1 AND agent = ?2 AND epoch NOT IN
                         (SELECT epoch FROM deliveries_seen WHERE board = ?1 AND agent = ?2
                          GROUP BY epoch ORDER BY MAX(rowid) DESC LIMIT ?3)",
                    params![board, agent, KEPT_EPOCHS],
                )?;
            }
        }
        tx.commit()?;
        Ok(Ok(()))
    }

    /// Check the receipt of a write the daemon made itself (from
    /// [`crate::receipts::own`]) against the receipts seen before, and
    /// remember it with them. It has no `dseq`, so it takes no part in the
    /// order of any agent's deliveries.
    pub fn check_own_receipt(&self, board: &str, receipt: &Seen) -> Result<Result<(), Bad>> {
        let page = std::slice::from_ref(receipt);
        let mut conn = self.lock();
        let tx = read_then_write(&mut conn)?;
        if let Err(bad) = check_links(&tx, board, page)? {
            return Ok(Err(bad));
        }
        self.remember(&tx, board, page)?;
        tx.commit()?;
        Ok(Ok(()))
    }

    /// Remember the receipts of `page`, whichever agent saw them. The board's
    /// [`KEPT`] newest are kept. Older ones are dropped with the first receipt
    /// this process adds and with every [`DROP_EVERY`]th or so after it.
    fn remember(&self, tx: &Transaction<'_>, board: &str, page: &[Seen]) -> Result<()> {
        let mut new = 0;
        for s in page {
            new += tx.execute(
                "INSERT INTO receipts_seen (board, seq, hash, prev) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (board, seq) DO NOTHING",
                params![board, s.seq, s.hash, s.prev],
            )?;
        }
        if new == 0 {
            return Ok(());
        }
        let mut added = self.added.lock().unwrap_or_else(|e| e.into_inner());
        match added.get_mut(board) {
            Some(n) if *n + new < DROP_EVERY => *n += new,
            _ => {
                tx.execute(DROP_OLD_RECEIPTS, params![board, KEPT])?;
                added.insert(board.to_owned(), 0);
            }
        }
        Ok(())
    }

    /// How many receipts of `board` are remembered.
    pub fn receipts_known(&self, board: &str) -> Result<i64> {
        Ok(self.lock().query_row(
            "SELECT count(*) FROM receipts_seen WHERE board = ?1",
            [board],
            |r| r.get(0),
        )?)
    }

    /// Forget the receipts seen on `board` and everything else kept by its
    /// `seq`s and `dseq`s: how far each agent's deliveries were checked,
    /// handed on and started, the deliveries that ended leases, and the
    /// pickups. A board restored from a backup uses each `seq` and `dseq`
    /// after it again, in the same epoch, so an old pickup or lease end would
    /// be taken for one of a new claim. The learned home stays. Returns how
    /// many receipts were forgotten.
    pub fn forget_receipts(&self, board: &str) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n = tx.execute("DELETE FROM receipts_seen WHERE board = ?1", [board])?;
        for table in [
            "receipt_order",
            "deliveries_seen",
            "dispatched",
            "started",
            "lease_ends",
            "pickups",
        ] {
            tx.execute(&format!("DELETE FROM {table} WHERE board = ?1"), [board])?;
        }
        tx.commit()?;
        Ok(n)
    }

    /// Whether another connection has the state file open, in this process or
    /// another: a running daemon, say.
    pub fn is_open_elsewhere(&self) -> Result<bool> {
        let conn = self.lock();
        // SQLite leaves WAL mode only for the one connection that is open.
        let mode = conn.query_row("PRAGMA journal_mode = DELETE", [], |r| {
            r.get::<_, String>(0)
        });
        match mode {
            Ok(mode) if mode == "delete" => {
                use_wal(&conn)?;
                Ok(false)
            }
            Ok(_) => Ok(true),
            Err(e) if is_busy(&e) => Ok(true),
            Err(e) => Err(e.into()),
        }
    }

    /// Record a pickup.
    pub fn record_pickup(&self, p: &Pickup) -> Result<Recorded> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let recorded = insert_pickup(&tx, p)?;
        tx.commit()?;
        Ok(recorded)
    }

    /// How to send the claim `c`: with the message ID and lease a claim of
    /// the same card at the same generation by the same agent was already
    /// sent with, or else with its own, stored before the board sees them.
    /// One message ID always goes with one envelope, so a claim whose
    /// outcome is not known is sent again as it was, whatever lease `c` asks
    /// for.
    pub fn pending_claim(&self, c: &Claim, at: i64) -> Result<PendingClaim> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let kept: Option<(String, Option<String>, bool)> = tx
            .query_row(
                "SELECT message_id, lease, sent FROM pending_claims
                 WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
                params![c.board, c.agent, c.card, c.generation],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let (message_id, lease, sent) = kept.unwrap_or_else(|| (c.message_id.clone(), None, false));
        // `None` is a lease this claim may still choose.
        let lease = lease.unwrap_or_else(|| c.lease_ms.map_or("default".into(), |l| l.to_string()));
        tx.execute(
            "INSERT INTO pending_claims
                 (board, agent, card, generation, message_id, created_at, lease, sent)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
             ON CONFLICT (board, agent, card, generation) DO UPDATE SET lease = ?7, sent = 1",
            params![
                c.board,
                c.agent,
                c.card,
                c.generation,
                message_id,
                at,
                lease
            ],
        )?;
        tx.commit()?;
        Ok(PendingClaim {
            sent_before: sent && message_id != c.message_id,
            lease_ms: lease.parse().ok(),
            message_id,
        })
    }

    /// The board refused the pending claim `c` before it stored anything, and
    /// wants the same message ID later. With `same_lease` it wants the same
    /// envelope; without, the next try may name another lease.
    pub fn pending_claim_refused(&self, c: &Claim, same_lease: bool) -> Result<()> {
        self.lock().execute(
            "UPDATE pending_claims SET sent = 0, lease = CASE WHEN ?5 THEN lease END
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![c.board, c.agent, c.card, c.generation, same_lease],
        )?;
        Ok(())
    }

    /// The board committed the pending claim `c` with another lease than it
    /// was last sent with: the next try names the lease.
    pub fn pending_claim_conflicted(&self, c: &Claim) -> Result<()> {
        self.lock().execute(
            "UPDATE pending_claims SET lease = NULL
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![c.board, c.agent, c.card, c.generation],
        )?;
        Ok(())
    }

    /// Forget a pending claim that holds nothing: the board refused it, or
    /// its lease has passed. A retry is then a new write with a new ID.
    pub fn drop_pending_claim(&self, c: &Claim) -> Result<()> {
        self.lock().execute(
            "DELETE FROM pending_claims
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![c.board, c.agent, c.card, c.generation],
        )?;
        Ok(())
    }

    /// Record the pickup of a claim made at `generation` and forget its
    /// pending claim, in one transaction.
    pub fn record_claimed(&self, p: &Pickup, generation: i64) -> Result<Recorded> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let recorded = insert_pickup(&tx, p)?;
        tx.execute(
            "DELETE FROM pending_claims
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![p.board, p.agent, p.card, generation],
        )?;
        tx.commit()?;
        Ok(recorded)
    }

    /// Remember the deliveries `ends` to `agent` on `board`, the newest per
    /// card, for pickups recorded later.
    pub fn record_lease_ends(&self, board: &str, agent: &str, ends: &[LeaseEnd]) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        insert_lease_ends(&tx, board, agent, ends)?;
        tx.commit()?;
        Ok(())
    }

    /// Release the pickups of `agent` on `board` whose leases the deliveries
    /// `items` show are gone ([`lost`]), at the proving write's board time.
    /// Only the agent's newest pickup of a card is held against them. Older
    /// ones still open are released whatever `items` say, at the time of the
    /// claim that followed. Returns what this call released, by card, each
    /// card's oldest first.
    ///
    /// The deliveries are remembered too, as [`Store::record_lease_ends`]
    /// does, all in one transaction: a claim of the agent is either recorded
    /// before it and found here, or recorded after it and then known to be
    /// lost. When the store fails, nothing of this is done, and the next read
    /// finds what this one did.
    pub fn end_leases(&self, board: &str, agent: &str, items: &[InboxItem]) -> Result<Vec<Ended>> {
        let mut conn = self.lock();
        let tx = read_then_write(&mut conn)?;
        insert_lease_ends(&tx, board, agent, &lease_ends(items))?;
        let cards: BTreeSet<&str> = items.iter().filter_map(InboxItem::card).collect();
        let mut ended = Vec::new();
        for card in cards {
            let mut own = pickups(&tx, OF_CARD, params![board, card])?;
            own.retain(|p| p.agent == agent);
            for (n, pickup) in own.iter().enumerate() {
                if pickup.released_at.is_some() {
                    continue;
                }
                let end = match own.get(n + 1) {
                    Some(next) => Some((
                        next.claimed_at,
                        format!(
                            "the agent claimed the card again at lease epoch {}",
                            next.lease_epoch
                        ),
                        None,
                    )),
                    None => items.iter().find_map(|i| {
                        lost(i, pickup).map(|why| (committed_at(i), why, Some(i.dseq)))
                    }),
                };
                let Some((at, why, shown_by)) = end else {
                    continue;
                };
                tx.execute(
                    "UPDATE pickups SET released_at = ?3 WHERE board = ?1 AND seq = ?2",
                    params![board, pickup.seq, at],
                )?;
                ended.push(Ended {
                    pickup: pickup.clone(),
                    at,
                    why,
                    shown_by,
                });
            }
        }
        tx.commit()?;
        Ok(ended)
    }

    /// End the open pickups of a card under `lease_epoch`. Returns how many
    /// were ended.
    pub fn release(&self, board: &str, card: &str, lease_epoch: i64, at: i64) -> Result<usize> {
        Ok(self.lock().execute(
            "UPDATE pickups SET released_at = ?4
             WHERE board = ?1 AND card = ?2 AND lease_epoch = ?3 AND released_at IS NULL",
            params![board, card, lease_epoch, at],
        )?)
    }

    /// Every pickup of a card, oldest first.
    pub fn pickups_for_card(&self, board: &str, card: &str) -> Result<Vec<Pickup>> {
        pickups(&self.lock(), OF_CARD, params![board, card])
    }

    /// Every pickup on a board, oldest first.
    pub fn pickups_for_board(&self, board: &str) -> Result<Vec<Pickup>> {
        pickups(
            &self.lock(),
            "WHERE board = ?1 ORDER BY seq",
            params![board],
        )
    }

    /// Every pickup by a session, oldest first.
    pub fn pickups_for_session(&self, session: &str) -> Result<Vec<Pickup>> {
        pickups(
            &self.lock(),
            "WHERE session = ?1 ORDER BY claimed_at, board, seq",
            params![session],
        )
    }

    /// Fold the WAL back into the main file. Called at shutdown. Fails when
    /// another connection kept the checkpoint from finishing (SQLite's busy
    /// flag), so the caller does not report a clean fold that did not happen.
    pub fn checkpoint(&self) -> Result<()> {
        let busy: Option<i64> = self
            .lock()
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
            .optional()?;
        if busy == Some(1) {
            return Err(StoreError(
                "the WAL checkpoint was blocked by another connection".into(),
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(sql: &str, args: &[&dyn rusqlite::ToSql]) -> Vec<String> {
        let store = Store::open_in_memory().unwrap();
        let conn = store.lock();
        conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap()
            .query_map(args, |r| r.get(3))
            .unwrap()
            .map(std::result::Result::unwrap)
            .collect()
    }

    #[test]
    fn the_pickups_of_a_card_are_found_without_reading_the_whole_board() {
        let plan = plan(
            &format!("SELECT * FROM pickups {OF_CARD}"),
            params!["b", "c"],
        );
        assert!(plan[0].contains("pickups_by_card"), "{plan:?}");
    }

    #[test]
    fn dropping_old_receipts_uses_the_primary_key() {
        let plan = plan(DROP_OLD_RECEIPTS, params!["b", KEPT]);
        let tables: Vec<_> = plan
            .iter()
            .filter(|l| l.contains("receipts_seen"))
            .collect();
        assert_eq!(tables.len(), 2, "{plan:?}");
        for line in tables {
            assert!(line.starts_with("SEARCH"), "{plan:?}");
        }
        assert!(!plan.iter().any(|l| l.contains("TEMP B-TREE")), "{plan:?}");
    }
}
