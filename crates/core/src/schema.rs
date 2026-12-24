//! Tables (informative, spec/v1.md section 1). SQLite dialect; every
//! statement is plain enough for both `bun:sqlite` and a Durable Object.
//!
//! # Schema versions and migrations (THE-1935)
//!
//! Every board store records its schema version in `meta` under
//! [`VERSION_KEY`]. The core owns it, because the core is the one place that
//! knows the board schema; hosts reach it only through `init`.
//!
//! * A store with no version (made before versions existed, or brand new) is
//!   at version 0. Version 1 is the baseline: the tables below, every
//!   statement `IF NOT EXISTS`, so running it over an old store creates only
//!   what is missing and rewrites nothing.
//! * `init` runs every migration above the stored version, in order, then
//!   stamps the new version. The shell runs `init` in one transaction, so a
//!   failed migration leaves the store as it was.
//! * Migrations only go forward. A store whose version is above this
//!   build's is refused before `init` writes anything.
//! * Section 15: migrations MUST keep every receipt verifiable. A migration
//!   may not write to `receipts` or `messages` (what a receipt's hash and
//!   signature cover) or to `meta` (the chain head); [`check_statement`]
//!   refuses such a statement before it runs, and the tests run every
//!   migration over a store with a receipt chain and verify it byte for byte.

use crate::json::sha_hex;
use crate::{Error, Host, HostError, Refusal, Result, Sql};

/// The `meta` key that holds the store's schema version, as decimal text.
pub const VERSION_KEY: &str = "schema_version";

/// The schema version this build writes, and the newest it can open.
pub const SCHEMA_VERSION: i64 = 3;

/// One forward step of the store schema.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    /// The version the store is at once this step has run. Steps are
    /// numbered from 1 with no gaps.
    pub version: i64,
    /// A short name, for error messages.
    pub name: &'static str,
    /// SQL run in order inside `init`'s transaction. Each must pass
    /// [`check_statement`].
    pub statements: &'static [&'static str],
}

/// Every migration, oldest first. The last one's version is [`SCHEMA_VERSION`].
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "baseline",
        statements: DDL,
    },
    Migration {
        version: 2,
        name: "board usage",
        // Running totals admission policy reads (threat model section 6).
        // Opening the board counts a missing total (`init_with`), so a
        // refused write never has to count it.
        statements: &[
            "CREATE TABLE IF NOT EXISTS board_usage (k TEXT PRIMARY KEY, v INTEGER NOT NULL)",
        ],
    },
    Migration {
        version: 3,
        name: "sender usage",
        // The same total for each sender. Dropping the board's total makes
        // the open that runs this step count both again.
        statements: &[
            "CREATE TABLE IF NOT EXISTS sender_usage (sender TEXT PRIMARY KEY, stored_bytes INTEGER NOT NULL)",
            "DELETE FROM board_usage",
        ],
    },
];

/// Count the canonical bytes of every stored envelope, for each sender and
/// for the board, replacing any totals there. What the board sent itself is
/// in the board's total only. The board's row goes last: it says that both
/// were counted.
///
/// Each count is one pass over the table. Left to itself, SQLite groups by
/// sender through the `(sender, message_id)` index and looks up every row at
/// a random place, which takes tens of seconds for millions of messages.
/// `NOT INDEXED` rules that out. `LIMIT -1`, no limit, keeps SQLite from
/// folding the subquery into the outer query, which would then sort whole
/// envelopes and not their lengths.
pub(crate) const COUNT_STORED_BYTES: [&str; 2] = [
    "INSERT OR REPLACE INTO sender_usage (sender, stored_bytes) \
     SELECT sender, SUM(n) FROM ( \
        SELECT sender, length(CAST(envelope AS BLOB)) AS n FROM messages NOT INDEXED \
        WHERE sender != '@board' LIMIT -1 \
     ) GROUP BY sender",
    "INSERT OR REPLACE INTO board_usage (k, v) \
     SELECT 'stored_bytes', COALESCE(SUM(length(CAST(envelope AS BLOB))), 0) FROM messages",
];

const DDL: &[&str] = &[
    // Board identity, chain head, delivery epoch.
    "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
    // Every committed envelope, in board order. UNIQUE(sender, message_id) is the duplicate check.
    "CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY,
        sender TEXT NOT NULL,
        message_id TEXT NOT NULL,
        recipient TEXT NOT NULL,
        kind TEXT NOT NULL,
        reply_to TEXT,
        card TEXT,
        hash TEXT NOT NULL,
        envelope TEXT NOT NULL,
        closed_by INTEGER,
        UNIQUE (sender, message_id)
    )",
    // A card's messages by kind, in board order: finds who held a past lease.
    "CREATE INDEX IF NOT EXISTS messages_by_card ON messages (card, kind, seq)",
    // One receipt per message, same seq. `body` is the canonical receipt including sig.
    "CREATE TABLE IF NOT EXISTS receipts (seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, body TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS deliveries (
        recipient TEXT NOT NULL,
        dseq INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (recipient, dseq)
    )",
    // Highest acknowledged dseq per agent.
    "CREATE TABLE IF NOT EXISTS cursors (agent TEXT PRIMARY KEY, cursor INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL,
        owner TEXT NOT NULL,
        reviewer TEXT,
        holder TEXT,
        lease_epoch INTEGER NOT NULL,
        lease_expires_at INTEGER,
        awaiting TEXT,
        title TEXT NOT NULL,
        body TEXT
    )",
    // card depends on prerequisite.
    "CREATE TABLE IF NOT EXISTS card_edges (
        card TEXT NOT NULL,
        prerequisite TEXT NOT NULL,
        on_failure TEXT NOT NULL,
        PRIMARY KEY (card, prerequisite)
    )",
    "CREATE INDEX IF NOT EXISTS card_edges_by_prerequisite ON card_edges (prerequisite)",
    "CREATE INDEX IF NOT EXISTS cards_by_expiry ON cards (lease_expires_at) WHERE holder IS NOT NULL",
    // Cascades waiting to be written, first in, first out (section 6.6).
    "CREATE TABLE IF NOT EXISTS cascade_queue (pos INTEGER PRIMARY KEY AUTOINCREMENT, dependent TEXT NOT NULL, cause TEXT NOT NULL)",
];

pub fn init(host: &mut dyn Host, board: &str, nonce: &[u8; 16]) -> Result<()> {
    init_with(host, board, nonce, MIGRATIONS)
}

/// `init` over a given migration list (tests use a longer one).
pub(crate) fn init_with(
    host: &mut dyn Host,
    board: &str,
    nonce: &[u8; 16],
    migrations: &[Migration],
) -> Result<()> {
    // Check ownership and version before touching anything: a store that
    // belongs to another board, or that a newer build wrote, is refused
    // unchanged.
    let has_meta = has_table(host, "meta")?;
    let owner = if has_meta { meta(host, "board")? } else { None };
    if let Some(other) = owner.as_deref()
        && other != board
    {
        return Err(Error::Refused(
            Refusal::new("bad_request", format!("store belongs to board {other}"))
                .detail("path", "board"),
        ));
    }
    let stored = if has_meta { stored_version(host)? } else { 0 };
    let target = migrations.last().map_or(0, |m| m.version);
    if stored > target {
        return Err(Error::Refused(
            Refusal::new(
                "bad_request",
                format!(
                    "store schema version {stored} is newer than this build's {target}; \
                     open it with a build that knows version {stored}"
                ),
            )
            .detail("path", VERSION_KEY)
            .detail("store_version", stored)
            .detail("supported", target),
        ));
    }
    // No marker but committed messages: the store is not a fresh or half
    // initialized one, and nothing says which board it belongs to. Resetting
    // head and seq would reuse sequence numbers and fork the chain.
    if owner.is_none() && has_table(host, "messages")? {
        let any = !host.sql("SELECT 1 FROM messages LIMIT 1", &[])?.is_empty();
        if any {
            return Err(Error::Refused(
                Refusal::new("bad_request", "store has messages but no board marker")
                    .detail("path", "board"),
            ));
        }
    }
    migrate(host, stored, migrations)?;
    if owner.is_none() {
        set_meta(host, "head", &format!("sha256:{}", "0".repeat(64)))?;
        set_meta(host, "seq", "0")?;
        let now = host.now();
        let mut seed = Vec::with_capacity(board.len() + 16);
        seed.extend_from_slice(board.as_bytes());
        seed.extend_from_slice(nonce);
        set_meta(host, "epoch", &ulid(now, &sha_hex(&seed)))?;
        // The board marker goes last: an init that fails part way, outside
        // a transaction, is redone in full on the next start. No message
        // can exist before the marker, so the redo never resets a chain.
        set_meta(host, "board", board)?;
    }
    Ok(())
}

/// The stored schema version; 0 for a store that has none yet.
fn stored_version(host: &mut dyn Host) -> Result<i64> {
    match meta(host, VERSION_KEY)? {
        None => Ok(0),
        Some(v) => match v.parse::<i64>() {
            Ok(n) if n >= 0 && v == n.to_string() => Ok(n),
            _ => Err(Error::Refused(
                Refusal::new(
                    "bad_request",
                    format!("store schema version {v:?} is not a version number"),
                )
                .detail("path", VERSION_KEY),
            )),
        },
    }
}

/// Run every migration above `from`, in order, stamping each version as it
/// completes. The caller's transaction makes the whole run atomic.
fn migrate(host: &mut dyn Host, from: i64, migrations: &[Migration]) -> Result<()> {
    for (i, m) in migrations.iter().enumerate() {
        // Numbered 1, 2, 3 ... with no gaps: forward only, each once.
        if m.version != i as i64 + 1 {
            return Err(Error::Host(HostError(format!(
                "migration {} ({}) is out of order: expected version {}",
                m.version,
                m.name,
                i + 1
            ))));
        }
        if m.version <= from {
            continue;
        }
        for stmt in m.statements {
            check_statement(stmt).map_err(|why| {
                Error::Host(HostError(format!(
                    "migration {} ({}) refused: {why}",
                    m.version, m.name
                )))
            })?;
            host.sql(stmt, &[])?;
        }
        set_meta(host, VERSION_KEY, &m.version.to_string())?;
    }
    Ok(())
}

/// Tables whose rows a receipt covers: `messages` holds the stored envelope
/// and its hash, `receipts` the signed receipt bodies.
const COVERED: [&str; 2] = ["messages", "receipts"];

/// Whether one migration statement keeps every receipt verifiable (spec
/// section 15). A statement that names `messages` or `receipts` may only
/// create a table, index or view, or add a column (`ALTER TABLE .. ADD
/// COLUMN`); it may never update, delete, insert, replace, drop, rename or
/// put a trigger on them. A statement that names `meta`, which holds the
/// chain head, may only create it. The schema version is stamped by the
/// runner itself, never by a migration.
pub fn check_statement(statement: &str) -> std::result::Result<(), String> {
    // One statement per entry. A second statement after a `;` would escape
    // the checks below, which read only the opening words, and hosts differ
    // on whether they run it at all. A trigger body needs its own `;`s; any
    // trigger that names a covered table is refused below anyway.
    // Comments are not SQL: read the statement without them, or a comment
    // could supply the allowed opening words (`/* create table */ UPDATE
    // receipts ..`). String literals stay, since SQLite may read a quoted
    // string as a table name; a name inside one is refused, never ignored.
    let code = strip_comments(statement);
    let lower = code.to_ascii_lowercase();
    if !lower.trim_start().starts_with("create trigger") && has_second_statement(statement) {
        return Err(format!(
            "a migration entry must hold one statement: {statement}"
        ));
    }
    let words: Vec<&str> = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|w| !w.is_empty())
        .collect();
    let starts = |prefix: &[&str]| words.len() >= prefix.len() && words[..prefix.len()] == *prefix;
    let creates = starts(&["create", "table"])
        || starts(&["create", "index"])
        || starts(&["create", "unique", "index"])
        || starts(&["create", "view"]);
    for table in COVERED {
        if !words.contains(&table) {
            continue;
        }
        let adds_column = starts(&["alter", "table", table, "add"])
            && !words.iter().any(|w| matches!(*w, "drop" | "rename"));
        if !(creates || adds_column) || words.contains(&"trigger") {
            return Err(format!(
                "a migration may not change {table}, which receipts cover: {statement}"
            ));
        }
    }
    if words.contains(&"meta") && !starts(&["create", "table"]) {
        return Err(format!(
            "a migration may not change meta, which holds the chain head: {statement}"
        ));
    }
    Ok(())
}

/// `sql` with each comment (`--` to end of line, `/* .. */`) replaced by a
/// space. Strings and quoted names are copied as they are.
fn strip_comments(sql: &str) -> String {
    let b = sql.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            q @ (b'\'' | b'"' | b'`' | b'[') => {
                let close = if q == b'[' { b']' } else { q };
                let start = i;
                i += 1;
                while i < b.len() && b[i] != close {
                    i += 1;
                }
                i = (i + 1).min(b.len());
                out.extend_from_slice(&b[start..i]);
                continue;
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
                out.push(b' ');
                continue;
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                    i += 1;
                }
                i = (i + 2).min(b.len());
                out.push(b' ');
                continue;
            }
            c => out.push(c),
        }
        i += 1;
    }
    // Only ASCII bytes were removed or added, so this stays UTF-8.
    String::from_utf8(out).unwrap_or_default()
}

/// Whether `sql` has anything but whitespace or comments after a `;` that is
/// outside a string, quoted name or comment.
fn has_second_statement(sql: &str) -> bool {
    let b = sql.as_bytes();
    let mut i = 0;
    let mut ended = false;
    while i < b.len() {
        match b[i] {
            q @ (b'\'' | b'"' | b'`') => {
                if ended {
                    return true;
                }
                i += 1;
                while i < b.len() && b[i] != q {
                    i += 1;
                }
            }
            b'[' => {
                if ended {
                    return true;
                }
                while i < b.len() && b[i] != b']' {
                    i += 1;
                }
            }
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i + 1 < b.len() && !(b[i] == b'*' && b[i + 1] == b'/') {
                    i += 1;
                }
                i += 1;
            }
            b';' => ended = true,
            c if c.is_ascii_whitespace() => {}
            _ if ended => return true,
            _ => {}
        }
        i += 1;
    }
    false
}

fn has_table(host: &mut dyn Host, name: &str) -> Result<bool> {
    Ok(!host
        .sql(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
            &[name.into()],
        )?
        .is_empty())
}

pub fn meta(host: &mut dyn Host, k: &str) -> Result<Option<String>> {
    let rows = host.sql("SELECT v FROM meta WHERE k = ?", &[k.into()])?;
    Ok(rows
        .first()
        .and_then(|r| r.first())
        .and_then(Sql::text)
        .map(str::to_owned))
}

pub fn set_meta(host: &mut dyn Host, k: &str, v: &str) -> Result<()> {
    host.sql(
        "INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
        &[k.into(), v.into()],
    )?;
    Ok(())
}

/// A ULID from a millisecond time and 80 bits taken from `hex`.
fn ulid(ms: i64, hex: &str) -> String {
    const A: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let mut v: u128 = (ms.max(0) as u128 & ((1 << 48) - 1)) << 80;
    v |= u128::from_str_radix(&hex[..20], 16).unwrap_or(0);
    (0..26)
        .rev()
        .map(|i| A[((v >> (i * 5)) & 31) as usize] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{COUNT_STORED_BYTES, MIGRATIONS, SCHEMA_VERSION, check_statement};

    #[test]
    fn stored_bytes_are_counted_in_one_pass_over_the_messages() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        for m in MIGRATIONS {
            for stmt in m.statements {
                db.execute(stmt, []).unwrap();
            }
        }
        for statement in COUNT_STORED_BYTES {
            let plan: Vec<String> = db
                .prepare(&format!("EXPLAIN QUERY PLAN {statement}"))
                .unwrap()
                .query_map([], |row| row.get(3))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert!(plan.iter().any(|step| step == "SCAN messages"), "{plan:?}");
            assert!(!plan.iter().any(|step| step.contains("INDEX")), "{plan:?}");
            // Counted for each sender only after the scan: a flattened
            // subquery would sort the envelopes themselves.
            assert_eq!(
                statement.contains("GROUP BY"),
                plan.iter().any(|step| step.starts_with("CO-ROUTINE")),
                "{plan:?}"
            );
        }
    }

    #[test]
    fn migrations_are_numbered_from_1_and_end_at_the_schema_version() {
        for (i, m) in MIGRATIONS.iter().enumerate() {
            assert_eq!(m.version, i as i64 + 1, "{}", m.name);
        }
        assert_eq!(MIGRATIONS.last().map(|m| m.version), Some(SCHEMA_VERSION));
    }

    #[test]
    fn every_migration_statement_keeps_receipts_verifiable() {
        for m in MIGRATIONS {
            for stmt in m.statements {
                check_statement(stmt).unwrap();
            }
        }
    }

    #[test]
    fn the_baseline_only_creates_what_is_missing() {
        // Version 1 also runs over stores made before versions existed.
        for stmt in MIGRATIONS[0].statements {
            assert!(stmt.contains("IF NOT EXISTS"), "{stmt}");
        }
    }

    #[test]
    fn statements_that_rewrite_what_receipts_cover_are_refused() {
        for bad in [
            "UPDATE receipts SET body = ''",
            "DELETE FROM messages WHERE seq > 3",
            "INSERT INTO receipts (seq, hash, body) VALUES (9, 'x', 'y')",
            "REPLACE INTO messages (seq) VALUES (1)",
            "DROP TABLE receipts",
            "ALTER TABLE messages RENAME TO old_messages",
            "ALTER TABLE receipts RENAME COLUMN body TO b",
            "ALTER TABLE receipts DROP COLUMN hash",
            "CREATE TRIGGER t AFTER INSERT ON cards BEGIN DELETE FROM receipts; END",
            "update \"Receipts\" set hash = ''",
            "UPDATE meta SET v = '0' WHERE k = 'head'",
            "DELETE FROM meta",
            // A second statement after an allowed opening.
            "CREATE TABLE IF NOT EXISTS x (a INT); DELETE FROM receipts",
            "ALTER TABLE messages ADD COLUMN n TEXT; UPDATE meta SET v = '0' WHERE k = 'head'",
            "CREATE INDEX i ON cards (id);DELETE FROM cards",
            // A comment cannot supply an allowed opening.
            "/* CREATE TABLE x */ UPDATE receipts SET body = ''",
            "-- create index\nDELETE FROM messages",
            "/* create table */ DELETE FROM meta",
            "/**/CREATE TRIGGER t AFTER INSERT ON cards BEGIN DELETE FROM receipts; END",
        ] {
            assert!(check_statement(bad).is_err(), "{bad}");
        }
        for good in [
            "CREATE INDEX IF NOT EXISTS receipts_by_hash ON receipts (hash)",
            "CREATE UNIQUE INDEX x ON messages (sender, message_id)",
            "ALTER TABLE messages ADD COLUMN note TEXT",
            "ALTER TABLE cards ADD COLUMN labels TEXT",
            "UPDATE cards SET body = NULL WHERE body = ''",
            "CREATE TABLE IF NOT EXISTS cosignatures (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)",
            "DROP INDEX IF EXISTS messages_by_card",
            // A trailing `;`, or a `;` inside a string or comment, is one statement.
            "CREATE TABLE IF NOT EXISTS notes (a TEXT DEFAULT ';x');",
            "CREATE INDEX IF NOT EXISTS n ON cards (id); -- done",
            "CREATE TRIGGER t AFTER INSERT ON cards BEGIN SELECT 1; END",
            "/* note */ CREATE INDEX IF NOT EXISTS n ON cards (id)",
            "-- add a column\nALTER TABLE messages ADD COLUMN tag TEXT",
        ] {
            check_statement(good).unwrap();
        }
    }

    #[test]
    fn ulid_shape() {
        let u = super::ulid(1_797_035_468_174, &"ab".repeat(32));
        assert_eq!(u.len(), 26);
        assert!(crate::envelope::is_board_id(&u));
    }
}
