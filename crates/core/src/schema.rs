//! Tables (informative, spec/v1.md section 1). SQLite dialect; every
//! statement is plain enough for both `bun:sqlite` and a Durable Object.

use crate::json::sha_hex;
use crate::{Error, Host, Refusal, Result, Sql};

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
    // Check ownership before touching anything: a store that belongs to
    // another board is refused unchanged.
    let owner = if has_table(host, "meta")? {
        meta(host, "board")?
    } else {
        None
    };
    if let Some(other) = owner.as_deref()
        && other != board
    {
        return Err(Error::Refused(
            Refusal::new("bad_request", format!("store belongs to board {other}"))
                .detail("path", "board"),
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
    for stmt in DDL {
        host.sql(stmt, &[])?;
    }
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
    #[test]
    fn ulid_shape() {
        let u = super::ulid(1_797_035_468_174, &"ab".repeat(32));
        assert_eq!(u.len(), 26);
        assert!(crate::envelope::is_board_id(&u));
    }
}
