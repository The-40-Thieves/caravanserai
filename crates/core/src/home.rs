//! A board's home (spec/v1.md section 12): home records (12.3), moving a
//! board (6.6 `board.move`, 12.4), and the export and verified import that
//! carry a moved board to its new home.
//!
//! State kept in `meta`:
//!
//! * `home`: this home's locator, once known (set on import, or the first
//!   time a record is made).
//! * `since`: the first `seq` this home commits (absent means 1).
//! * `home_record`: the newest home record, canonical JSON with `sig`.
//! * `moved_to`: the new home's locator, once `board.move` has committed.

use crate::envelope::{BOARD, Kind, is_home_locator, locator_names_board};
use crate::json::{as_int, canonical, get, get_str, hash, n, obj, s};
use crate::receipt::{b64url, verify_chain};
use crate::schema::{meta, set_meta};
use crate::write::Committed;
use crate::{Board, Error, Host, HostError, Refusal, Result, Signer, Sql};
use caravanserai_jcs::Value;

/// Domain prefix for home record signatures (section 12.3).
pub const HOME_DOMAIN: &[u8] = b"caravanserai/1 home\n";

/// The tables an export carries, with their columns in a fixed order. The
/// cascade queue is not among them: a move first drains it.
const TABLES: [(&str, &[&str]); 6] = [
    (
        "messages",
        &[
            "seq",
            "sender",
            "message_id",
            "recipient",
            "kind",
            "reply_to",
            "card",
            "hash",
            "envelope",
            "closed_by",
        ],
    ),
    ("receipts", &["seq", "hash", "body"]),
    ("deliveries", &["recipient", "dseq", "seq"]),
    ("cursors", &["agent", "cursor"]),
    (
        "cards",
        &[
            "id",
            "state",
            "generation",
            "owner",
            "reviewer",
            "holder",
            "lease_epoch",
            "lease_expires_at",
            "awaiting",
            "title",
            "body",
        ],
    ),
    ("card_edges", &["card", "prerequisite", "on_failure"]),
];

/// One exported table: its name, its columns and its rows.
type TableRows = (&'static str, &'static [&'static str], Vec<Vec<Sql>>);

fn bad(message: impl Into<String>) -> Error {
    Refusal::new("bad_request", message).into()
}

fn sql_value(v: &Sql) -> Value {
    match v {
        Sql::Null => Value::Null,
        Sql::Int(i) => Value::Number(*i as f64),
        Sql::Text(t) => Value::String(t.clone()),
    }
}

fn value_sql(v: &Value, table: &str) -> Result<Sql> {
    match v {
        Value::Null => Ok(Sql::Null),
        Value::String(t) => Ok(Sql::Text(t.clone())),
        Value::Number(_) => as_int(v).map(Sql::Int).ok_or_else(|| {
            bad(format!(
                "export: {table} holds a number that is not an integer"
            ))
        }),
        _ => Err(bad(format!(
            "export: {table} holds a value that is not text, integer or null"
        ))),
    }
}

impl<S: Signer> Board<S> {
    /// The new home's locator, once `board.move` has committed.
    pub fn moved(&self, host: &mut dyn Host) -> Result<Option<String>> {
        meta(host, "moved_to")
    }

    /// Refuse with `moved` once the board has moved (section 12.4).
    pub(crate) fn not_moved(&self, host: &mut dyn Host) -> Result<()> {
        match self.moved(host)? {
            None => Ok(()),
            Some(home) => Err(
                Refusal::new("moved", format!("board {} has moved", self.id))
                    .detail("home", home)
                    .into(),
            ),
        }
    }

    fn sign_record(&self, host: &mut dyn Host, home: &str, since: i64, now: i64) -> Result<String> {
        let body = obj([
            ("v", n(crate::VERSION)),
            ("board", s(&self.id)),
            ("key", s(&self.signer.key_id())),
            ("home", s(home)),
            ("since", n(since)),
            ("issued_at", n(now)),
        ]);
        let mut message = HOME_DOMAIN.to_vec();
        message.extend_from_slice(canonical(&body).as_bytes());
        let sig = self.signer.sign(host, &message)?;
        let Value::Object(mut members) = body else {
            unreachable!("obj builds an object")
        };
        members.push(("sig".to_owned(), Value::String(b64url(&sig))));
        let record = canonical(&Value::Object(members));
        set_meta(host, "home_record", &record)?;
        Ok(record)
    }

    /// The board's newest home record (section 12.3), canonical JSON. The
    /// first call on a home that has none makes one naming `locator` (and
    /// writes it, so call inside a transaction); later calls return the
    /// stored record, whatever `locator` says.
    pub fn home_record(&self, host: &mut dyn Host, locator: &str) -> Result<String> {
        if let Some(record) = meta(host, "home_record")? {
            return Ok(record);
        }
        if !is_home_locator(locator) {
            return Err(bad("locator is not a home locator (section 12.2)"));
        }
        if !locator_names_board(locator, &self.id) {
            return Err(bad("locator names another board"));
        }
        let home = match meta(host, "home")? {
            Some(h) => h,
            None => {
                set_meta(host, "home", locator)?;
                locator.to_owned()
            }
        };
        let since = meta(host, "since")?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(1);
        let now = host.now();
        self.sign_record(host, &home, since, now)
    }

    /// Move the board to `locator` (section 12.4 step 1): commit
    /// `board.move` as this home's last write and sign the home record that
    /// points at the new home. Refused while cascades are queued: drain them
    /// first. Returns the commit and the new record.
    ///
    /// `from` is this home's own locator, when the host knows it: a board
    /// that has never served a home record learns it here, so a move to
    /// where it already lives is refused even then.
    pub fn move_to(
        &self,
        host: &mut dyn Host,
        locator: &str,
        from: Option<&str>,
    ) -> Result<(Committed, String)> {
        crate::write::enter(&self.id, || {
            self.not_moved(host)?;
            if !is_home_locator(locator) {
                return Err(bad("locator is not a home locator (section 12.2)"));
            }
            if !locator_names_board(locator, &self.id) {
                return Err(bad("locator names another board"));
            }
            if let Some(from) = from {
                if !is_home_locator(from) || !locator_names_board(from, &self.id) {
                    return Err(bad("from is not a home locator (section 12.2)"));
                }
                match meta(host, "home")? {
                    None => set_meta(host, "home", from)?,
                    Some(h) if h != from => {
                        return Err(bad("from is not this board's home locator"));
                    }
                    Some(_) => {}
                }
            }
            if meta(host, "home")?.as_deref() == Some(locator) {
                return Err(bad("the board already lives at that locator"));
            }
            if self.cascades_queued(host)? {
                return Err(bad("finish the queued cascades before moving the board"));
            }
            let now = host.now();
            let seq = meta(host, "seq")?
                .and_then(|v| v.parse::<i64>().ok())
                .unwrap_or(0)
                + 1;
            let env = self.board_envelope(
                &format!("board.move.{seq}"),
                Kind::Move.as_str(),
                None,
                obj([("home", s(locator))]),
            )?;
            let committed = self.commit(host, &env, now, None, Vec::new())?;
            debug_assert_eq!(committed.seq, seq);
            set_meta(host, "moved_to", locator)?;
            let record = self.sign_record(host, locator, seq + 1, now)?;
            Ok((committed, record))
        })
    }

    /// Everything a new home needs to continue the board (section 12.4 step
    /// 3), as plain JSON. Only a moved board can be exported, so the store
    /// cannot change after it.
    pub fn export(&self, host: &mut dyn Host) -> Result<Value> {
        if self.moved(host)?.is_none() {
            return Err(bad("only a moved board can be exported"));
        }
        let mut tables = Vec::new();
        for (table, cols) in TABLES {
            let rows = host.sql(
                &format!("SELECT {} FROM {table} ORDER BY rowid", cols.join(", ")),
                &[],
            )?;
            let rows = rows
                .iter()
                .map(|r| Value::Array(r.iter().map(sql_value).collect()))
                .collect();
            tables.push((table.to_owned(), Value::Array(rows)));
        }
        Ok(obj([
            ("v", n(crate::VERSION)),
            ("board", s(&self.id)),
            ("epoch", meta(host, "epoch")?.as_deref().and_then(s)),
            ("tables", Some(Value::Object(tables))),
        ]))
    }

    /// Continue a moved board here (section 12.4 step 4). The store MUST be
    /// freshly initialized for this board. The whole chain is verified
    /// against this board's key, every stored envelope against its receipt,
    /// and the last receipt MUST be a `board.move` naming `locator`.
    ///
    /// Each message row's lookup columns must match its envelope. Cards,
    /// deliveries, cursors and prerequisite edges are taken as the old home
    /// stored them (section 12.4): they are derived from the verified
    /// envelopes, and the board key moves with the board, so whoever hands
    /// over the export already holds the key that signs everything after it.
    ///
    /// Returns this home's new home record.
    pub fn import(&self, host: &mut dyn Host, dump: &Value, locator: &str) -> Result<String> {
        crate::write::enter(&self.id, || {
            if !is_home_locator(locator) {
                return Err(bad("locator is not a home locator (section 12.2)"));
            }
            if !locator_names_board(locator, &self.id) {
                return Err(bad("locator names another board"));
            }
            let fresh = meta(host, "seq")?.as_deref() == Some("0")
                && host.sql("SELECT 1 FROM messages LIMIT 1", &[])?.is_empty();
            if !fresh {
                return Err(bad("import needs a freshly initialized store"));
            }
            if get(dump, "v").and_then(as_int) != Some(crate::VERSION)
                || get_str(dump, "board") != Some(self.id.as_str())
            {
                return Err(bad("export is not version 1 or is for another board"));
            }
            let epoch = get_str(dump, "epoch")
                .ok_or_else(|| bad("export has no delivery epoch"))?
                .to_owned();
            let tables = get(dump, "tables").ok_or_else(|| bad("export has no tables"))?;

            // Rows of each table, checked against its column count.
            let mut rows_of: Vec<TableRows> = Vec::new();
            for (table, cols) in TABLES {
                let Some(Value::Array(rows)) = get(tables, table) else {
                    return Err(bad(format!("export has no {table} table")));
                };
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let Value::Array(cells) = row else {
                        return Err(bad(format!("export: a {table} row is not an array")));
                    };
                    if cells.len() != cols.len() {
                        return Err(bad(format!("export: a {table} row has the wrong width")));
                    }
                    out.push(
                        cells
                            .iter()
                            .map(|c| value_sql(c, table))
                            .collect::<Result<Vec<_>>>()?,
                    );
                }
                rows_of.push((table, cols, out));
            }

            // Messages and receipts, in seq order, one of each per seq.
            let mut messages: Vec<&Vec<Sql>> = rows_of[0].2.iter().collect();
            let mut receipts: Vec<&Vec<Sql>> = rows_of[1].2.iter().collect();
            messages.sort_by_key(|r| r[0].int());
            receipts.sort_by_key(|r| r[0].int());
            let count = messages.len();
            if count == 0 || receipts.len() != count {
                return Err(bad(
                    "export needs one receipt per message, and at least one",
                ));
            }
            let mut envelopes = Vec::with_capacity(count);
            let mut bodies = Vec::with_capacity(count);
            for (i, (m, r)) in messages.iter().zip(&receipts).enumerate() {
                let seq = i as i64 + 1;
                if m[0].int() != Some(seq) || r[0].int() != Some(seq) {
                    return Err(bad(format!("export: seq {seq} is missing or repeated")));
                }
                let envelope = caravanserai_jcs::parse(m[8].text().unwrap_or_default().as_bytes())
                    .map_err(|_| bad(format!("export: envelope {seq} is not JSON")))?;
                let body = caravanserai_jcs::parse(r[2].text().unwrap_or_default().as_bytes())
                    .map_err(|_| bad(format!("export: receipt {seq} is not JSON")))?;
                if m[7].text() != Some(hash(&envelope).as_str()) {
                    return Err(bad(format!(
                        "export: message {seq} hash does not match its envelope"
                    )));
                }
                // The chain is this board's, not another board's with the
                // export's own `board` member changed.
                if get_str(&envelope, "board") != Some(self.id.as_str())
                    || get_str(&body, "board") != Some(self.id.as_str())
                {
                    return Err(bad(format!("export: write {seq} is for another board")));
                }
                // The columns the write path looks up by (duplicates, replies,
                // cards) are the envelope's own, so retries still match.
                let card = get(&envelope, "card").and_then(|c| get_str(c, "id"));
                if m[1].text() != get_str(&envelope, "sender")
                    || m[2].text() != get_str(&envelope, "message_id")
                    || m[3].text() != get_str(&envelope, "recipient")
                    || m[4].text() != get_str(&envelope, "kind")
                    || m[5].text() != get_str(&envelope, "reply_to")
                    || m[6].text() != card
                {
                    return Err(bad(format!(
                        "export: message {seq} columns do not match its envelope"
                    )));
                }
                envelopes.push(envelope);
                bodies.push(body);
            }
            verify_chain(&bodies, &self.signer.key_id(), Some(&envelopes)).map_err(
                |(check, why)| {
                    Error::from(
                        Refusal::new(
                            "bad_request",
                            format!("export chain fails check {check}: {why}"),
                        )
                        .detail("check", i64::from(check)),
                    )
                },
            )?;
            // Stored receipt hashes match the receipts (section 8.2).
            for (r, body) in receipts.iter().zip(&bodies) {
                let without_sig = match body {
                    Value::Object(m) => {
                        Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect())
                    }
                    _ => Value::Null,
                };
                if r[1].text() != Some(hash(&without_sig).as_str()) {
                    return Err(bad(
                        "export: a stored receipt hash does not match its receipt",
                    ));
                }
            }

            // The last write is the move to here.
            let last = &envelopes[count - 1];
            let want_id = format!("board.move.{count}");
            if get_str(last, "kind") != Some(Kind::Move.as_str())
                || get_str(last, "sender") != Some(BOARD)
                || get_str(last, "message_id") != Some(want_id.as_str())
                || get(last, "payload").and_then(|p| get_str(p, "home")) != Some(locator)
            {
                return Err(bad(
                    "the export's last write is not a board.move naming this home",
                ));
            }

            for (table, cols, rows) in &rows_of {
                let marks = vec!["?"; cols.len()].join(", ");
                let statement =
                    format!("INSERT INTO {table} ({}) VALUES ({marks})", cols.join(", "));
                for row in rows {
                    host.sql(&statement, row)?;
                }
            }
            // Admission's running totals are counted again from the imported
            // messages, in the import's own transaction.
            host.sql(crate::schema::COUNT_STORED_BYTES, &[])?;
            let head = receipts[count - 1][1]
                .text()
                .ok_or_else(|| Error::Host(HostError("receipt hash vanished".to_owned())))?
                .to_owned();
            set_meta(host, "seq", &count.to_string())?;
            set_meta(host, "head", &head)?;
            set_meta(host, "epoch", &epoch)?;
            set_meta(host, "since", &(count + 1).to_string())?;
            set_meta(host, "home", locator)?;
            let now = host.now();
            self.sign_record(host, locator, count as i64 + 1, now)
        })
    }
}
