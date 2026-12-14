//! Reads: `inbox`, `ack` and `ready` (spec/v1.md sections 9.2 and 11).

use crate::envelope::{BOARD, is_agent_id};
use crate::json::{n, obj, parse_stored, s};
use crate::schema::meta;
use crate::{Board, Host, Refusal, Result, Signer, Sql};
use caravanserai_jcs::Value;

/// `inbox` stops once the items' canonical envelopes total this many bytes.
pub const INBOX_BYTES: usize = 1_048_576;

#[derive(Debug, Clone, PartialEq)]
pub struct InboxItem {
    pub dseq: i64,
    /// Canonical stored envelope.
    pub envelope: String,
    /// Canonical receipt.
    pub receipt: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Inbox {
    pub epoch: String,
    pub cursor: i64,
    pub items: Vec<InboxItem>,
}

impl Inbox {
    /// The wire form. Fails only when a stored envelope or receipt is corrupt.
    pub fn to_value(&self) -> crate::Result<Value> {
        let mut items = Vec::with_capacity(self.items.len());
        for i in &self.items {
            items.push(obj([
                ("dseq", n(i.dseq)),
                ("envelope", Some(parse_stored(&i.envelope)?)),
                ("receipt", Some(parse_stored(&i.receipt)?)),
            ]));
        }
        Ok(obj([
            ("epoch", s(&self.epoch)),
            ("cursor", n(self.cursor)),
            ("items", Some(Value::Array(items))),
        ]))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ack {
    pub epoch: String,
    pub cursor: i64,
}

impl Ack {
    pub fn to_value(&self) -> Value {
        obj([("epoch", s(&self.epoch)), ("cursor", n(self.cursor))])
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReadyCard {
    pub id: String,
    pub generation: i64,
    pub title: String,
    pub owner: String,
}

pub fn ready_value(cards: &[ReadyCard]) -> Value {
    let cards = cards
        .iter()
        .map(|c| {
            obj([
                ("id", s(&c.id)),
                ("generation", n(c.generation)),
                ("title", s(&c.title)),
                ("owner", s(&c.owner)),
            ])
        })
        .collect();
    obj([("cards", Some(Value::Array(cards)))])
}

fn bad_request(path: &str, message: &str) -> crate::Error {
    Refusal::new("bad_request", message)
        .detail("path", path)
        .into()
}

fn check_agent(agent: &str) -> Result<()> {
    if is_agent_id(agent) {
        Ok(())
    } else {
        Err(Refusal::new("unauthenticated", "token subject is not an agent_id").into())
    }
}

/// `limit`: 1 to 200, default 50.
pub fn limit(v: Option<i64>) -> Result<i64> {
    match v {
        None => Ok(50),
        Some(l) if (1..=200).contains(&l) => Ok(l),
        Some(_) => Err(bad_request("limit", "limit must be from 1 to 200")),
    }
}

fn cursor(host: &mut dyn Host, agent: &str) -> Result<i64> {
    let rows = host.sql(
        "SELECT cursor FROM cursors WHERE agent = ?",
        &[agent.into()],
    )?;
    Ok(rows
        .first()
        .and_then(|r| r.first())
        .and_then(Sql::int)
        .unwrap_or(0))
}

impl<S: Signer> Board<S> {
    /// Deliveries after the agent's stored cursor. Does not move the cursor.
    pub fn inbox(&self, host: &mut dyn Host, agent: &str, limit_: Option<i64>) -> Result<Inbox> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(limit_)?;
        let epoch = meta(host, "epoch")?.unwrap_or_default();
        let cursor = cursor(host, agent)?;
        let rows = host.sql(
            "SELECT d.dseq, m.envelope, r.body FROM deliveries d \
             JOIN messages m ON m.seq = d.seq JOIN receipts r ON r.seq = d.seq \
             WHERE d.recipient = ? AND d.dseq > ? ORDER BY d.dseq LIMIT ?",
            &[agent.into(), cursor.into(), limit.into()],
        )?;
        let mut items = Vec::new();
        let mut bytes = 0;
        for r in rows {
            let envelope = r[1].text().unwrap_or_default().to_owned();
            bytes += envelope.len();
            if bytes > INBOX_BYTES && !items.is_empty() {
                break;
            }
            items.push(InboxItem {
                dseq: r[0].int().unwrap_or_default(),
                envelope,
                receipt: r[2].text().unwrap_or_default().to_owned(),
            });
        }
        Ok(Inbox {
            epoch,
            cursor,
            items,
        })
    }

    /// Move the agent's cursor to `through`. Writes no envelope or receipt.
    pub fn ack(&self, host: &mut dyn Host, agent: &str, epoch: &str, through: i64) -> Result<Ack> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let current = meta(host, "epoch")?.unwrap_or_default();
        if epoch != current {
            return Err(Refusal::new(
                "stale_epoch",
                "the delivery store was rebuilt; resync from the inbox",
            )
            .detail("current", current.as_str())
            .into());
        }
        let cursor = cursor(host, agent)?;
        let rows = host.sql(
            "SELECT COALESCE(MAX(dseq), 0) FROM deliveries WHERE recipient = ?",
            &[agent.into()],
        )?;
        let max = rows
            .first()
            .and_then(|r| r.first())
            .and_then(Sql::int)
            .unwrap_or(0);
        if through < cursor || through > max {
            return Err(bad_request(
                "through",
                "through must be from the current cursor to the highest delivered dseq",
            ));
        }
        // The check above and this write are one statement's worth of
        // guarantee: the upsert only moves the cursor forward, so an ack that
        // raced past this one can never be undone by it.
        let moved = host.sql(
            "INSERT INTO cursors (agent, cursor) VALUES (?, ?) \
             ON CONFLICT (agent) DO UPDATE SET cursor = excluded.cursor \
             WHERE excluded.cursor >= cursors.cursor RETURNING cursor",
            &[agent.into(), through.into()],
        )?;
        if moved.is_empty() {
            // Passed the check above, so another ack moved the cursor past
            // `through` in between. Same code (section 10 has no race code),
            // but say what happened: the agent's reads are already ahead.
            return Err(bad_request(
                "through",
                "another ack already moved the cursor past through; read the inbox again",
            ));
        }
        Ok(Ack {
            epoch: current,
            cursor: through,
        })
    }

    /// Ready cards the agent may claim and does not review, by card ID as
    /// UTF-8 bytes. Passed leases count as released.
    pub fn ready(
        &self,
        host: &mut dyn Host,
        agent: &str,
        limit_: Option<i64>,
    ) -> Result<Vec<ReadyCard>> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(limit_)?;
        if !host.edge(agent, BOARD, "card.claim") {
            return Ok(Vec::new());
        }
        let now = host.now();
        let rows = host.sql(
            "SELECT c.id, \
                    CASE WHEN c.holder IS NULL THEN c.generation ELSE c.generation + 1 END, \
                    c.title, c.owner FROM cards c \
             WHERE ((c.state = 'submitted' AND c.holder IS NULL) \
                    OR (c.holder IS NOT NULL AND c.lease_expires_at <= ?)) \
               AND (c.reviewer IS NULL OR c.reviewer != ?) \
               AND NOT EXISTS (SELECT 1 FROM card_edges e JOIN cards p ON p.id = e.prerequisite \
                               WHERE e.card = c.id AND p.state != 'completed') \
             ORDER BY c.id LIMIT ?",
            &[now.into(), agent.into(), limit.into()],
        )?;
        Ok(rows
            .into_iter()
            .map(|r| ReadyCard {
                id: r[0].text().unwrap_or_default().to_owned(),
                generation: r[1].int().unwrap_or_default(),
                title: r[2].text().unwrap_or_default().to_owned(),
                owner: r[3].text().unwrap_or_default().to_owned(),
            })
            .collect())
    }
}
