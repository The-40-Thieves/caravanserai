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
//! * `pickups`: which session claimed which card, under which lease epoch and
//!   claim receipt. This is the join key agent-graph reads (THE-1936).
//! * `receipts_seen` and `receipt_order`: the hash of each receipt seen per
//!   board and `seq`, and the last receipt checked per agent, for the
//!   receipt checks ([`crate::receipts`]).
//! * `pending_claims`: the message ID of a claim sent before its pickup was
//!   stored, so a retry sends the same ID and the board replays its receipt.
//!
//! The methods are blocking. Async code runs them through [`Store::call`],
//! which moves the work to tokio's blocking pool.

use std::path::Path;
use std::sync::{Arc, Mutex};

use caravanserai_core::HomeRecord;
use partyline_client::Cursor;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;

/// The schema version this build writes.
pub const SCHEMA_VERSION: i64 = 3;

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

/// The daemon's store. Clones share one connection.
#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    /// Shared by every clone, like the connection.
    events: Arc<std::sync::RwLock<crate::events::EventLog>>,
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

impl Store {
    /// Open or create the store at `path`, in WAL mode.
    ///
    /// The state directory must be private: on Unix it is created with mode
    /// 0700, and an existing one that group or others can use is refused.
    /// On Windows it inherits its ACL, so it belongs inside the user profile.
    pub fn open(path: &Path) -> Result<Store> {
        let dir = path
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        private_dir(dir)?;
        let conn = Connection::open(path)?;
        // Before anything that takes a lock, so a second process opening the
        // store waits instead of failing at once on the switch to WAL.
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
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
        let tx = conn.transaction()?;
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
                tx.execute(
                    "INSERT INTO schema_version (version) VALUES (?1)",
                    [SCHEMA_VERSION],
                )?;
            }
            Some(1) => {
                tx.execute_batch(RECEIPTS)?;
                tx.execute_batch(PENDING_CLAIMS)?;
                tx.execute("UPDATE schema_version SET version = ?1", [SCHEMA_VERSION])?;
            }
            Some(2) => {
                tx.execute_batch(PENDING_CLAIMS)?;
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
    /// stored one is newer: two refreshes that finish out of order cannot
    /// move the board back to an older home.
    pub fn set_learned_home(&self, record: &HomeRecord, at: i64) -> Result<()> {
        self.lock().execute(
            "INSERT INTO homes (board, home, record, since, learned_at) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (board) DO UPDATE SET home = ?2, record = ?3, since = ?4, learned_at = ?5
             WHERE excluded.since >= homes.since",
            params![record.board, record.home, record.text, record.since, at],
        )?;
        Ok(())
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
        self.lock().execute(
            "INSERT INTO dispatched (board, agent, epoch, dseq) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (board, agent) DO UPDATE SET epoch = ?3, dseq = ?4",
            params![board, agent, epoch, dseq],
        )?;
        Ok(())
    }

    /// Run the receipt checks that compare `page` (one inbox page of
    /// `agent`, in `dseq` order, each receipt already through
    /// [`crate::receipts::read`]) with the receipts seen before, and with
    /// each other. When every check passes, remember the page's receipts;
    /// when one fails, change nothing. One transaction, so two agents' pages
    /// are checked one after the other.
    pub fn check_receipts(
        &self,
        board: &str,
        agent: &str,
        epoch: &str,
        page: &[crate::receipts::Seen],
    ) -> Result<Result<(), crate::receipts::Bad>> {
        use std::collections::HashMap;

        use crate::receipts::{Bad, Check, KEPT};

        let mut conn = self.lock();
        let tx = conn.transaction()?;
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
        // seq rises with dseq in one agent's inbox, across pages of one epoch.
        let mut last: Option<(i64, i64)> = tx
            .query_row(
                "SELECT epoch, dseq, seq FROM receipt_order WHERE board = ?1 AND agent = ?2",
                [board, agent],
                |r| Ok((r.get::<_, String>(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .filter(|(e, _, _)| e == epoch)
            .map(|(_, d, s)| (d, s));
        for s in page {
            if let Some((dseq, seq)) = last {
                if s.dseq.cmp(&dseq) != s.seq.cmp(&seq) {
                    return bad(
                        Check::Seq,
                        s.dseq,
                        format!(
                            "seq {} at dseq {} does not follow seq {seq} at dseq {dseq}",
                            s.seq, s.dseq
                        ),
                    );
                }
                if s.dseq <= dseq {
                    continue;
                }
            }
            last = Some((s.dseq, s.seq));
        }

        for s in page {
            tx.execute(
                "INSERT INTO receipts_seen (board, seq, hash, prev) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (board, seq) DO NOTHING",
                params![board, s.seq, s.hash, s.prev],
            )?;
        }
        if let Some((dseq, seq)) = last {
            tx.execute(
                "INSERT INTO receipt_order (board, agent, epoch, dseq, seq) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (board, agent) DO UPDATE SET epoch = ?3, dseq = ?4, seq = ?5",
                params![board, agent, epoch, dseq, seq],
            )?;
        }
        // Keep the newest KEPT seqs of the board, whichever agent saw them:
        // an agent reading older deliveries must not widen the window.
        if !page.is_empty() {
            tx.execute(
                "DELETE FROM receipts_seen WHERE board = ?1
                 AND seq <= (SELECT MAX(seq) FROM receipts_seen WHERE board = ?1) - ?2",
                params![board, KEPT],
            )?;
        }
        tx.commit()?;
        Ok(Ok(()))
    }

    /// Record a pickup. Returns false when this claim receipt is already
    /// recorded (a retried claim returns the same receipt).
    pub fn record_pickup(&self, p: &Pickup) -> Result<bool> {
        let n = self.lock().execute(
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
        Ok(n == 1)
    }

    /// The message ID to send a claim with: the one a claim of the same card
    /// at the same generation by the same agent was already sent with, or
    /// else `fresh`, stored before the board sees it.
    pub fn pending_claim(
        &self,
        board: &str,
        agent: &str,
        card: &str,
        generation: i64,
        fresh: &str,
        at: i64,
    ) -> Result<String> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO pending_claims (board, agent, card, generation, message_id, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (board, agent, card, generation) DO NOTHING",
            params![board, agent, card, generation, fresh, at],
        )?;
        Ok(conn.query_row(
            "SELECT message_id FROM pending_claims
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![board, agent, card, generation],
            |r| r.get(0),
        )?)
    }

    /// Forget a pending claim the board refused: it committed nothing, so a
    /// retry is a new write with a new ID.
    pub fn drop_pending_claim(
        &self,
        board: &str,
        agent: &str,
        card: &str,
        generation: i64,
    ) -> Result<()> {
        self.lock().execute(
            "DELETE FROM pending_claims
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![board, agent, card, generation],
        )?;
        Ok(())
    }

    /// Record the pickup of a claim made at `generation` and forget its
    /// pending claim, in one transaction. Returns false when this claim
    /// receipt is already recorded.
    pub fn record_claimed(&self, p: &Pickup, generation: i64) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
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
        tx.execute(
            "DELETE FROM pending_claims
             WHERE board = ?1 AND agent = ?2 AND card = ?3 AND generation = ?4",
            params![p.board, p.agent, p.card, generation],
        )?;
        tx.commit()?;
        Ok(n == 1)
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
        self.pickups(
            "WHERE board = ?1 AND card = ?2 ORDER BY seq",
            params![board, card],
        )
    }

    /// Every pickup on a board, oldest first.
    pub fn pickups_for_board(&self, board: &str) -> Result<Vec<Pickup>> {
        self.pickups("WHERE board = ?1 ORDER BY seq", params![board])
    }

    /// Every pickup by a session, oldest first.
    pub fn pickups_for_session(&self, session: &str) -> Result<Vec<Pickup>> {
        self.pickups(
            "WHERE session = ?1 ORDER BY claimed_at, board, seq",
            params![session],
        )
    }

    fn pickups(&self, filter: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<Pickup>> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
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
