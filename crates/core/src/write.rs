//! The write path (spec/v1.md section 7), board-generated envelopes (6.6),
//! deliveries (9.1) and wake events (9.3).

use crate::card::{Card, Role, find_cycle, transition_row};
use crate::envelope::{self, BOARD, Envelope, Kind, LEASE_MS_DEFAULT, TERMINAL, is_agent_id};
use crate::json::{canonical, get, get_str, n, obj, s, sha_hex};
use crate::receipt::{self, ReceiptCard, ReceiptInput};
use crate::schema::{meta, set_meta};
use crate::{Admission, Approval, Board, Error, Host, Refusal, Result, Signer, Sql};
use caravanserai_jcs::Value;

/// One wake event per delivery, emitted by the host after commit (section 9.3).
#[derive(Debug, Clone, PartialEq)]
pub struct WakeEvent {
    pub recipient: String,
    pub epoch: String,
    pub dseq: i64,
    pub seq: i64,
    pub kind: String,
    pub card: Option<String>,
}

impl WakeEvent {
    pub fn to_value(&self, board: &str) -> Value {
        obj([
            ("v", n(crate::VERSION)),
            ("board", s(board)),
            ("recipient", s(&self.recipient)),
            ("epoch", s(&self.epoch)),
            ("dseq", n(self.dseq)),
            ("seq", n(self.seq)),
            ("kind", s(&self.kind)),
            ("card", self.card.as_deref().and_then(s)),
        ])
    }

    /// Read a wake event a host emitted (`spec/schemas/wake-event.schema.json`),
    /// returning its board and the event. `None` for anything else: unknown
    /// members, a wrong `v`, or a malformed member.
    pub fn from_value(v: &Value) -> Option<(String, WakeEvent)> {
        const MEMBERS: [&str; 8] = [
            "board",
            "card",
            "dseq",
            "epoch",
            "kind",
            "recipient",
            "seq",
            "v",
        ];
        let Value::Object(m) = v else { return None };
        if !m.iter().all(|(k, _)| MEMBERS.contains(&k.as_str())) {
            return None;
        }
        if get(v, "v").and_then(crate::json::as_int) != Some(crate::VERSION) {
            return None;
        }
        let int = |name| {
            get(v, name)
                .and_then(crate::json::as_int)
                .filter(|i| *i >= 1)
        };
        let board = get_str(v, "board").filter(|b| envelope::is_board_id(b))?;
        let card = match get(v, "card") {
            None => None,
            Some(Value::String(c)) if envelope::is_id(c) => Some(c.clone()),
            Some(_) => return None,
        };
        Some((
            board.to_owned(),
            WakeEvent {
                recipient: get_str(v, "recipient")
                    .filter(|r| is_agent_id(r))?
                    .to_owned(),
                epoch: get_str(v, "epoch")
                    .filter(|e| envelope::is_board_id(e))?
                    .to_owned(),
                dseq: int("dseq")?,
                seq: int("seq")?,
                kind: get_str(v, "kind")?.to_owned(),
                card,
            },
        ))
    }
}

/// A committed write.
#[derive(Debug, Clone, PartialEq)]
pub struct Committed {
    /// The receipt, canonical JSON.
    pub receipt: String,
    pub seq: i64,
    pub wake: Vec<WakeEvent>,
    /// The commit queued cascades: call [`Board::cascade_next`] after it.
    pub cascades: bool,
}

/// What [`Board::send`] did.
#[derive(Debug, Clone, PartialEq)]
pub enum Sent {
    Committed(Committed),
    /// Same envelope sent before: the stored receipt, byte for byte. No wake events.
    Duplicate(String),
    /// Nothing was written. Run [`Board::expire`] for this card in its own
    /// transaction, then send again (section 7 step 3).
    ExpireFirst(String),
}

/// What [`Board::cascade_next`] did.
#[derive(Debug, Clone, PartialEq)]
pub enum Cascade {
    Committed(Committed),
    /// It dropped as many entries as one call may, and wrote nothing. Call it
    /// again.
    Dropped,
    /// The queue is empty.
    Empty,
}

/// The most queue entries one [`Board::cascade_next`] drops because their
/// dependent is already terminal, so a queue of them never holds the store
/// in one transaction.
const CASCADE_DROPS: usize = 100;

thread_local! {
    /// Boards with a write in progress on this thread.
    static BUSY: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) };
}

struct Guard(String);
impl Drop for Guard {
    fn drop(&mut self) {
        BUSY.with(|b| b.borrow_mut().retain(|id| id != &self.0));
    }
}

/// Refuse a write that starts while another write on the same board is in
/// progress (`reentrant_write`). Writes to other boards may nest.
pub(crate) fn enter<T>(board: &str, f: impl FnOnce() -> Result<T>) -> Result<T> {
    let busy = BUSY.with(|b| {
        let mut b = b.borrow_mut();
        if b.iter().any(|id| id == board) {
            return true;
        }
        b.push(board.to_owned());
        false
    });
    if busy {
        return Err(Refusal::new(
            "reentrant_write",
            "another write on this board is in progress",
        )
        .into());
    }
    let _g = Guard(board.to_owned());
    f()
}

fn refuse<T>(code: &'static str, message: impl Into<String>) -> Result<T> {
    Err(Refusal::new(code, message).into())
}

fn invalid_reply<T>(reason: &str) -> Result<T> {
    Err(
        Refusal::new("invalid_reply", format!("invalid reply: {reason}"))
            .detail("reason", reason)
            .into(),
    )
}

/// Who held lease `epoch` of a card. Only `card.claim` raises the epoch, by
/// one, so lease `epoch` came from the card's `epoch`-th committed claim.
fn lease_holder(host: &mut dyn Host, card: &str, epoch: i64) -> Result<Option<String>> {
    let rows = host.sql(
        "SELECT sender FROM messages WHERE card = ? AND kind = 'card.claim' \
         ORDER BY seq LIMIT 1 OFFSET ?",
        &[card.into(), (epoch - 1).into()],
    )?;
    Ok(rows
        .first()
        .and_then(|r| r.first())
        .and_then(Sql::text)
        .map(str::to_owned))
}

/// A stored message, as the reply rules need it.
struct Stored {
    seq: i64,
    recipient: String,
    kind: String,
    closed: bool,
}

fn stored_message(host: &mut dyn Host, sender: &str, message_id: &str) -> Result<Option<Stored>> {
    let rows = host.sql(
        "SELECT seq, recipient, kind, closed_by FROM messages WHERE sender = ? AND message_id = ?",
        &[sender.into(), message_id.into()],
    )?;
    Ok(rows.into_iter().next().map(|r| Stored {
        seq: r[0].int().unwrap_or_default(),
        recipient: r[1].text().unwrap_or_default().to_owned(),
        kind: r[2].text().unwrap_or_default().to_owned(),
        closed: r[3] != Sql::Null,
    }))
}

/// The `board_usage` key holding the canonical bytes of every stored envelope.
const STORED_BYTES: &str = "stored_bytes";

/// Canonical bytes of every envelope the board stores. Counted when a store
/// is first opened at schema version 3 and by an import, then kept in
/// `board_usage` as each message commits. If the row has gone missing, it is
/// counted again, and so is every sender's total.
pub(crate) fn stored_bytes(host: &mut dyn Host) -> Result<i64> {
    let read = |host: &mut dyn Host| -> Result<Option<i64>> {
        let rows = host.sql(
            "SELECT v FROM board_usage WHERE k = ?",
            &[STORED_BYTES.into()],
        )?;
        Ok(rows.first().and_then(|r| r.first()).and_then(Sql::int))
    };
    if let Some(v) = read(host)? {
        return Ok(v);
    }
    count_stored_bytes(host)?;
    Ok(read(host)?.unwrap_or(0))
}

/// Count the board's and every sender's stored bytes from the messages.
pub(crate) fn count_stored_bytes(host: &mut dyn Host) -> Result<()> {
    for statement in crate::schema::COUNT_STORED_BYTES {
        host.sql(statement, &[])?;
    }
    Ok(())
}

/// Canonical bytes of the stored envelopes `sender` sent. Read it after
/// [`stored_bytes`], which counts the totals when they are missing.
fn sender_stored_bytes(host: &mut dyn Host, sender: &str) -> Result<i64> {
    let rows = host.sql(
        "SELECT stored_bytes FROM sender_usage WHERE sender = ?",
        &[sender.into()],
    )?;
    Ok(rows
        .first()
        .and_then(|r| r.first())
        .and_then(Sql::int)
        .unwrap_or(0))
}

/// Deliveries to `recipient` past its acknowledged cursor. Each recipient's
/// dseq counts up from 1 with no gaps, so this is the highest dseq minus
/// the cursor.
pub(crate) fn waiting(host: &mut dyn Host, recipient: &str) -> Result<i64> {
    let int = |rows: Vec<Vec<Sql>>| {
        rows.first()
            .and_then(|r| r.first())
            .and_then(Sql::int)
            .unwrap_or(0)
    };
    let top = int(host.sql(
        "SELECT COALESCE(MAX(dseq), 0) FROM deliveries WHERE recipient = ?",
        &[recipient.into()],
    )?);
    let cursor = int(host.sql(
        "SELECT cursor FROM cursors WHERE agent = ?",
        &[recipient.into()],
    )?);
    Ok((top - cursor).max(0))
}

/// The lease length the card's latest claim or heartbeat set.
fn held_lease_ms(host: &mut dyn Host, card: &str) -> Result<Option<i64>> {
    let mut latest: Option<(i64, String)> = None;
    for kind in ["card.claim", "card.heartbeat"] {
        let rows = host.sql(
            "SELECT seq, envelope FROM messages WHERE card = ? AND kind = ? ORDER BY seq DESC LIMIT 1",
            &[card.into(), kind.into()],
        )?;
        if let Some(r) = rows.into_iter().next() {
            let seq = r[0].int().unwrap_or_default();
            if latest.as_ref().is_none_or(|(s, _)| seq > *s) {
                latest = Some((seq, r[1].text().unwrap_or_default().to_owned()));
            }
        }
    }
    let Some((_, text)) = latest else {
        return Ok(None);
    };
    let stored = crate::json::parse_stored(&text)?;
    let lease = get(&stored, "payload")
        .and_then(|p| get(p, "lease_ms"))
        .and_then(crate::json::as_int)
        .unwrap_or(LEASE_MS_DEFAULT);
    Ok(Some(lease))
}

impl<S: Signer> Board<S> {
    /// Run a client envelope through the write path. `agent` is the token
    /// subject (step 1 is the host's). Call inside one host transaction.
    pub fn send(&self, host: &mut dyn Host, agent: &str, envelope: &Value) -> Result<Sent> {
        self.write_as(host, None, agent, envelope)
    }

    /// Run the envelope of a `forward` frame through the write path
    /// (section 12.5): machine `machine` speaks for `agent`. Peer policy
    /// takes the place of the token check and runs first, before the
    /// duplicate check, so a machine cannot replay a stored envelope to
    /// collect another agent's receipt. Expire first works as for
    /// [`Board::send`]: run [`Board::expire`], then forward again.
    pub fn forward(
        &self,
        host: &mut dyn Host,
        machine: &str,
        agent: &str,
        envelope: &Value,
    ) -> Result<Sent> {
        self.write_as(host, Some(machine), agent, envelope)
    }

    fn write_as(
        &self,
        host: &mut dyn Host,
        machine: Option<&str>,
        agent: &str,
        envelope: &Value,
    ) -> Result<Sent> {
        enter(&self.id, || {
            self.not_moved(host)?;
            if let Some(machine) = machine {
                crate::federation::check_peer(host, machine, agent)?;
            }
            if !is_agent_id(agent) {
                return refuse("unauthenticated", "token subject is not an agent_id");
            }
            // 2. parse
            let env = envelope::validate(&self.id, agent, envelope)?;
            let now = host.now();

            // 3. expire first
            if let Some(id) = &env.card_id
                && let Some(card) = Card::load(host, id)?
                && card.lease_passed(now)
            {
                return Ok(Sent::ExpireFirst(id.clone()));
            }

            // 4. duplicate check
            if let Some(receipt) = self.duplicate(host, &env)? {
                return Ok(Sent::Duplicate(receipt));
            }

            // 5. admission
            let request = self.admission(host, &env)?;
            if let Err(limited) = host.admit(&request) {
                let mut refusal =
                    Refusal::new("rate_limited", "admission policy refused this write")
                        .detail("retry_after_ms", limited.retry_after_ms);
                if let Some(limit) = limited.limit {
                    refusal = refusal.detail("limit", limit);
                }
                return Err(refusal.into());
            }

            // 6. edge check
            self.check_edges(host, &env)?;

            // 7. approval gate
            match host.approve(&env.stored) {
                Approval::Allow => {}
                Approval::Deny { limit } => {
                    let mut refusal =
                        Refusal::new("approval_denied", "the approval gate denied this write");
                    if let Some(limit) = limit {
                        refusal = refusal.detail("limit", limit);
                    }
                    return Err(refusal.into());
                }
                Approval::Hold { approval } => {
                    return Err(Refusal::new(
                        "approval_pending",
                        "held for approval; retry the identical envelope once approved",
                    )
                    .detail("approval", approval)
                    .into());
                }
            }

            // 8. kind rules, 9. commit
            self.apply(host, &env, now).map(Sent::Committed)
        })
    }

    /// The facts admission policy decides on (see [`Admission`]).
    fn admission(&self, host: &mut dyn Host, env: &Envelope) -> Result<Admission> {
        let leased = matches!(env.kind, Kind::Claim | Kind::Heartbeat);
        let mut a = Admission {
            board: self.id.clone(),
            sender: env.sender.clone(),
            kind: env.kind.as_str().to_owned(),
            recipient: env.recipient.clone(),
            card: env.card_id.clone(),
            bytes: env.canonical.len() as i64,
            lease_ms: leased.then(|| env.payload_int("lease_ms").unwrap_or(LEASE_MS_DEFAULT)),
            stored_bytes: stored_bytes(host)?,
            sender_stored_bytes: sender_stored_bytes(host, &env.sender)?,
            ..Admission::default()
        };
        if env.kind.is_agent() {
            a.waiting = Some(waiting(host, &env.recipient)?);
        }
        if env.kind == Kind::Heartbeat
            && let Some(id) = &env.card_id
            && let Some(card) = Card::load(host, id)?
            && card.holder.is_some()
            && let Some(expires) = card.lease_expires_at
            && let Some(held) = held_lease_ms(host, id)?
        {
            a.renewed_at = Some(expires - held);
            a.held_lease_ms = Some(held);
        }
        a.finishing = match env.kind {
            Kind::Heartbeat => true,
            Kind::Transition => env
                .payload_str("to")
                .is_some_and(|to| TERMINAL.contains(&to)),
            // Only the result closes the assign. Any number of progress and
            // message replies may follow one assign, so they are ordinary.
            Kind::Result => match &env.reply_to {
                Some(reply_to) => stored_message(host, &env.recipient, reply_to)?
                    .is_some_and(|m| m.kind == "assign" && !m.closed && m.recipient == env.sender),
                None => false,
            },
            _ => false,
        };
        Ok(a)
    }

    /// Commit `card.expire` for a card whose lease has passed, in its own
    /// transaction. `None` when the lease has not passed (nothing written).
    pub fn expire(&self, host: &mut dyn Host, card_id: &str) -> Result<Option<Committed>> {
        enter(&self.id, || {
            // A lease timer that outlived the move gets the same answer as
            // every other write at a former home.
            self.not_moved(host)?;
            let now = host.now();
            let Some(card) = Card::load(host, card_id)? else {
                return Ok(None);
            };
            if !card.lease_passed(now) {
                return Ok(None);
            }
            let message_id = format!(
                "board.expire.{}.{}",
                sha_hex(card_id.as_bytes()),
                card.lease_epoch
            );
            let env = self.board_envelope(
                &message_id,
                "card.expire",
                Some(card_id),
                obj([("lease_epoch", n(card.lease_epoch))]),
            )?;
            self.board_write(host, &env, now)
        })
    }

    /// Write the next queued cascade, in its own transaction. Entries before
    /// it whose dependent is already terminal are dropped, at most 100 in
    /// one call.
    pub fn cascade_next(&self, host: &mut dyn Host) -> Result<Cascade> {
        enter(&self.id, || {
            let now = host.now();
            for _ in 0..CASCADE_DROPS {
                let rows = host.sql(
                    "SELECT pos, dependent, cause FROM cascade_queue ORDER BY pos LIMIT 1",
                    &[],
                )?;
                let Some(r) = rows.into_iter().next() else {
                    return Ok(Cascade::Empty);
                };
                let (pos, dependent, cause) = (
                    r[0].int().unwrap_or_default(),
                    r[1].text().unwrap_or_default().to_owned(),
                    r[2].text().unwrap_or_default().to_owned(),
                );
                host.sql("DELETE FROM cascade_queue WHERE pos = ?", &[pos.into()])?;
                let pair = Value::Array(vec![
                    Value::String(dependent.clone()),
                    Value::String(cause.clone()),
                ]);
                let message_id = format!("board.cascade.{}", sha_hex(canonical(&pair).as_bytes()));
                let env = self.board_envelope(
                    &message_id,
                    "card.cascade",
                    Some(&dependent),
                    obj([("cause", s(&cause)), ("reason", s("prerequisite_failed"))]),
                )?;
                if let Some(c) = self.board_write(host, &env, now)? {
                    return Ok(Cascade::Committed(c));
                }
            }
            Ok(Cascade::Dropped)
        })
    }

    /// Whether any cascade is queued, without writing one. A queued entry whose
    /// dependent is already terminal still counts, though
    /// [`Board::cascade_next`] will drop it and may write nothing.
    pub fn cascades_queued(&self, host: &mut dyn Host) -> Result<bool> {
        let rows = host.sql("SELECT 1 FROM cascade_queue LIMIT 1", &[])?;
        Ok(!rows.is_empty())
    }

    /// The earliest lease on the board, as `(lease_expires_at, card_id)`, so a
    /// host can arm one timer per board and expire that card when it fires.
    pub fn next_expiry(&self, host: &mut dyn Host) -> Result<Option<(i64, String)>> {
        let rows = host.sql(
            "SELECT lease_expires_at, id FROM cards \
             WHERE holder IS NOT NULL AND lease_expires_at IS NOT NULL \
             ORDER BY lease_expires_at, id LIMIT 1",
            &[],
        )?;
        Ok(rows.first().and_then(|r| {
            let at = r.first().and_then(Sql::int)?;
            let id = r.get(1).and_then(Sql::text)?;
            Some((at, id.to_owned()))
        }))
    }

    pub(crate) fn board_envelope(
        &self,
        message_id: &str,
        kind: &str,
        card: Option<&str>,
        payload: Value,
    ) -> Result<Envelope> {
        let v = obj([
            ("v", n(crate::VERSION)),
            ("board", s(&self.id)),
            ("sender", s(BOARD)),
            ("recipient", s(BOARD)),
            ("message_id", s(message_id)),
            ("kind", s(kind)),
            ("card", card.map(|c| obj([("id", s(c))]))),
            ("payload", Some(payload)),
        ]);
        Ok(envelope::validate(&self.id, BOARD, &v)?)
    }

    /// Board-generated write: duplicate check, then the effect if its
    /// condition still holds. `None` when nothing is written.
    fn board_write(
        &self,
        host: &mut dyn Host,
        env: &Envelope,
        now: i64,
    ) -> Result<Option<Committed>> {
        // A replay of a stored board envelope is absorbed. Its bytes are fixed,
        // so a conflict here cannot happen; treat it the same way.
        match self.duplicate(host, env) {
            Ok(None) => {}
            Ok(Some(_)) | Err(Error::Refused(_)) => return Ok(None),
            Err(e) => return Err(e),
        }
        let Some(card) = Card::load(host, env.card_id.as_deref().unwrap_or_default())? else {
            return Ok(None);
        };
        let holds = match env.kind {
            Kind::Expire => {
                card.lease_passed(now) && env.payload_int("lease_epoch") == Some(card.lease_epoch)
            }
            _ => !card.is_terminal(),
        };
        if !holds {
            return Ok(None);
        }
        self.commit(host, env, now, Some(card), Vec::new())
            .map(Some)
    }

    /// Step 4. `Some(receipt)` for the same envelope; `conflict` for a
    /// different one with the same `(sender, message_id)`.
    fn duplicate(&self, host: &mut dyn Host, env: &Envelope) -> Result<Option<String>> {
        let rows = host.sql(
            "SELECT m.hash, r.body FROM messages m JOIN receipts r ON r.seq = m.seq WHERE m.sender = ? AND m.message_id = ?",
            &[env.sender.as_str().into(), env.message_id.as_str().into()],
        )?;
        let Some(r) = rows.into_iter().next() else {
            return Ok(None);
        };
        let stored = r[0].text().unwrap_or_default();
        if stored == env.hash {
            Ok(Some(r[1].text().unwrap_or_default().to_owned()))
        } else {
            Err(Refusal::new(
                "conflict",
                "this message_id was used for a different envelope",
            )
            .detail("stored", stored)
            .into())
        }
    }

    /// Step 6, with implied edges (section 5.4) and the naming rule (6.4).
    fn check_edges(&self, host: &mut dyn Host, env: &Envelope) -> Result<()> {
        let (s, r, k) = (
            env.sender.as_str(),
            env.recipient.as_str(),
            env.kind.as_str(),
        );
        let allowed = host.edge(s, r, k)
            || match env.kind {
                Kind::Progress | Kind::Result => host.edge(r, s, "assign"),
                Kind::Cancel => host.edge(s, r, "assign"),
                _ => false,
            };
        if !allowed {
            return refuse("no_edge", format!("no {k} edge from {s} to {r}"));
        }
        let mut named: Vec<&str> = match env.kind {
            Kind::Create => ["owner", "reviewer"]
                .iter()
                .filter_map(|m| env.payload_str(m))
                .collect(),
            Kind::Handoff => env.payload_str("to").into_iter().collect(),
            _ => Vec::new(),
        };
        named.dedup();
        for agent in named {
            if agent != s && !host.edge(s, agent, "card.notify") {
                return Err(Refusal::new(
                    "no_edge",
                    format!("no card.notify edge from {s} to {agent}"),
                )
                .detail("agent", agent)
                .into());
            }
        }
        Ok(())
    }

    /// Step 8 (kind rules, in the order of section 10), then step 9.
    fn apply(&self, host: &mut dyn Host, env: &Envelope, now: i64) -> Result<Committed> {
        // 8.1 reply and cancel rules
        match env.kind {
            Kind::Progress | Kind::Result => {
                let Some(reply_to) = &env.reply_to else {
                    return invalid_reply("missing");
                };
                let Some(req) = stored_message(host, &env.recipient, reply_to)? else {
                    return invalid_reply("not_found");
                };
                if req.recipient != env.sender {
                    return invalid_reply("not_addressed");
                }
                if req.kind != "assign" {
                    return invalid_reply("kind_mismatch");
                }
                if req.closed {
                    return invalid_reply("closed");
                }
            }
            Kind::Message => {
                if let Some(reply_to) = &env.reply_to {
                    let Some(req) = stored_message(host, &env.recipient, reply_to)? else {
                        return invalid_reply("not_found");
                    };
                    if req.recipient != env.sender {
                        return invalid_reply("not_addressed");
                    }
                }
            }
            Kind::Cancel => {
                let target = env.payload_str("target");
                let ok = match target {
                    Some(t) => stored_message(host, &env.sender, t)?.is_some_and(|m| {
                        m.kind == "assign" && m.recipient == env.recipient && !m.closed
                    }),
                    None => false,
                };
                if !ok {
                    return invalid_reply("cancel_target");
                }
            }
            _ => {}
        }

        // 8.2 unknown_card / card_exists
        let card = match &env.card_id {
            Some(id) => Card::load(host, id)?,
            None => None,
        };
        let card_id = env.card_id.clone().unwrap_or_default();
        match (env.kind, &card) {
            (Kind::Create, Some(_)) => {
                return refuse("card_exists", format!("card {card_id} exists"));
            }
            (Kind::Create, None) => {}
            (_, None) if env.card_id.is_some() => {
                return Err(Refusal::new("unknown_card", format!("no card {card_id}"))
                    .detail("card", card_id.as_str())
                    .into());
            }
            _ => {}
        }

        if env.kind.is_agent() {
            return self.commit(host, env, now, None, Vec::new());
        }

        // 8.3 terminal card
        if let Some(c) = &card
            && c.is_terminal()
        {
            let to = env
                .payload_str("to")
                .filter(|_| env.kind == Kind::Transition)
                .unwrap_or(c.state.as_str());
            return Err(Refusal::new(
                "illegal_transition",
                format!("card {card_id} is {}", c.state),
            )
            .detail("from", c.state.as_str())
            .detail("to", to)
            .into());
        }

        // 8.4 prerequisite rules
        let mut new_prerequisites: Vec<(String, String)> = Vec::new();
        match env.kind {
            Kind::Create => {
                if let Some(Value::Array(items)) = env.payload_get("prerequisites") {
                    for item in items {
                        let p = get_str(item, "card").unwrap_or_default().to_owned();
                        let f = get_str(item, "on_failure").unwrap_or_default().to_owned();
                        self.check_prerequisite(
                            host,
                            &p,
                            new_prerequisites.iter().any(|(q, _)| *q == p),
                        )?;
                        new_prerequisites.push((p, f));
                    }
                }
            }
            Kind::Link => {
                let p = env
                    .payload_str("prerequisite")
                    .unwrap_or_default()
                    .to_owned();
                let f = env.payload_str("on_failure").unwrap_or("block").to_owned();
                let already = Card::prerequisites(host, &card_id)?
                    .iter()
                    .any(|(q, _)| *q == p);
                self.check_prerequisite(host, &p, already)?;
                new_prerequisites.push((p, f));
            }
            _ => {}
        }

        let Some(c) = card else {
            // card.create: no role, generation, readiness or table checks apply.
            return self.commit(host, env, now, None, new_prerequisites);
        };

        // 8.5 role and holder
        let sender = env.sender.as_str();
        let is_holder = c.holder.as_deref() == Some(sender);
        let to = env.payload_str("to").unwrap_or_default();
        let to_awaiting = env.payload_str("awaiting");
        let row = (env.kind == Kind::Transition)
            .then(|| transition_row(&c.state, c.awaiting.as_deref(), to, to_awaiting))
            .flatten();
        let role_denied = |role: Role| -> Error {
            Refusal::new(
                "role_denied",
                format!("only the card's {} may do this", role.as_str()),
            )
            .detail("role", role.as_str())
            .into()
        };
        match env.kind {
            Kind::Claim if c.reviewer.as_deref() == Some(sender) => {
                return Err(
                    Refusal::new("role_denied", "the reviewer cannot claim the card")
                        .detail("role", "reviewer")
                        .into(),
                );
            }
            Kind::Heartbeat if !is_holder => {
                return refuse("not_holder", "only the holder may heartbeat");
            }
            Kind::Link | Kind::Handoff if c.owner != sender => {
                return Err(role_denied(Role::Owner));
            }
            Kind::Transition => {
                let has = |role: Role| match role {
                    Role::Holder => is_holder,
                    Role::Reviewer => c.reviewer.as_deref() == Some(sender),
                    Role::Owner => c.owner == sender,
                };
                if let Some(row) = row {
                    if !has(row.role) {
                        return Err(role_denied(row.role));
                    }
                } else if let Some(e) = env.lease_epoch
                    && (1..=c.lease_epoch).contains(&e)
                    && !is_holder
                    && lease_holder(host, &card_id, e)?.as_deref() == Some(sender)
                {
                    // No row from this state, but the sender held lease `e`
                    // and writes as its holder: an ex-holder whose lease
                    // expired or was released (sections 6.2 and 6.5). Role
                    // and holder come before the table. Anyone else, an
                    // owner sending a lease_epoch included, falls through
                    // to illegal_transition.
                    return refuse("not_holder", "only the holder may do this");
                }
            }
            _ => {}
        }

        // 8.6 generation, then lease epoch
        if let Some(g) = env.generation
            && g != c.generation
        {
            return Err(Refusal::new(
                "stale_generation",
                format!("card {card_id} is at generation {}", c.generation),
            )
            .detail("current", c.generation)
            .into());
        }
        if is_holder && matches!(env.kind, Kind::Heartbeat | Kind::Transition) {
            match env.lease_epoch {
                None => {
                    return Err(Refusal::bad_envelope(
                        "/card/lease_epoch",
                        "the holder must send lease_epoch",
                    )
                    .into());
                }
                Some(e) if e != c.lease_epoch => {
                    return Err(Refusal::new(
                        "stale_lease",
                        format!("card {card_id} is at lease epoch {}", c.lease_epoch),
                    )
                    .detail("current", c.lease_epoch)
                    .into());
                }
                _ => {}
            }
        }

        // 8.7 readiness
        if env.kind == Kind::Claim {
            let unfinished = Card::unfinished_prerequisites(host, &card_id)?;
            let free = c.holder.is_none() || c.lease_passed(now);
            if c.state != "submitted" || !free || !unfinished.is_empty() {
                let mut r = Refusal::new("not_ready", format!("card {card_id} is not ready"));
                if !unfinished.is_empty() {
                    r = r.detail(
                        "blocked_by",
                        unfinished.into_iter().map(|(p, _)| p).collect::<Vec<_>>(),
                    );
                }
                return Err(r.into());
            }
        }

        // 8.8 transition table
        let illegal = |to: &str| -> Error {
            Refusal::new(
                "illegal_transition",
                format!("card {card_id} cannot go from {} to {to}", c.state),
            )
            .detail("from", c.state.as_str())
            .detail("to", to)
            .into()
        };
        match env.kind {
            Kind::Transition => match row {
                None => return Err(illegal(to)),
                Some(row) => {
                    if let Some(needs) = row.needs_reviewer
                        && needs != c.reviewer.is_some()
                    {
                        return Err(illegal(to));
                    }
                }
            },
            Kind::Link if c.state != "submitted" || c.holder.is_some() => {
                // card.link changes no state, so `to` is the current state.
                return Err(Refusal::new(
                    "illegal_transition",
                    format!(
                        "card {card_id} takes card.link only while submitted with no holder (it is {}{})",
                        c.state,
                        if c.holder.is_some() { ", held" } else { "" }
                    ),
                )
                .detail("from", c.state.as_str())
                .detail("to", c.state.as_str())
                .into());
            }
            _ => {}
        }

        // 8.9 cycle
        if env.kind == Kind::Link {
            let p = &new_prerequisites[0].0;
            if let Some(path) = find_cycle(host, &card_id, p)? {
                return Err(
                    Refusal::new("cycle", format!("linking {p} would close a cycle"))
                        .detail("path", path)
                        .into(),
                );
            }
        }

        self.commit(host, env, now, Some(c), new_prerequisites)
    }

    fn check_prerequisite(&self, host: &mut dyn Host, p: &str, already: bool) -> Result<()> {
        let Some(pc) = Card::load(host, p)? else {
            return Err(
                Refusal::new("undeclared_prerequisite", format!("no card {p}"))
                    .detail("card", p)
                    .into(),
            );
        };
        if ["failed", "canceled", "rejected"].contains(&pc.state.as_str()) {
            return Err(
                Refusal::new("prerequisite_failed", format!("card {p} is {}", pc.state))
                    .detail("card", p)
                    .into(),
            );
        }
        if already {
            return Err(Refusal::new(
                "duplicate_prerequisite",
                format!("{p} is already a prerequisite"),
            )
            .detail("card", p)
            .into());
        }
        Ok(())
    }

    /// Step 9: store the envelope, apply the card change, write deliveries,
    /// assign `seq`, sign and store the receipt.
    pub(crate) fn commit(
        &self,
        host: &mut dyn Host,
        env: &Envelope,
        now: i64,
        before: Option<Card>,
        prerequisites: Vec<(String, String)>,
    ) -> Result<Committed> {
        let seq = meta(host, "seq")?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0)
            + 1;
        let prev = meta(host, "head")?.unwrap_or_default();

        host.sql(
            "INSERT INTO messages (seq, sender, message_id, recipient, kind, reply_to, card, hash, envelope) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[
                seq.into(),
                env.sender.as_str().into(),
                env.message_id.as_str().into(),
                env.recipient.as_str().into(),
                env.kind.as_str().into(),
                env.reply_to.as_deref().into(),
                env.card_id.as_deref().into(),
                env.hash.as_str().into(),
                env.canonical.as_str().into(),
            ],
        )?;
        // The totals are counted from the messages when missing, so these
        // only add to ones that already hold every earlier message.
        host.sql(
            "UPDATE board_usage SET v = v + ? WHERE k = ?",
            &[(env.canonical.len() as i64).into(), STORED_BYTES.into()],
        )?;
        if env.sender != BOARD {
            host.sql(
                "INSERT INTO sender_usage (sender, stored_bytes) VALUES (?, ?) \
                 ON CONFLICT (sender) DO UPDATE SET stored_bytes = stored_bytes + excluded.stored_bytes",
                &[
                    env.sender.as_str().into(),
                    (env.canonical.len() as i64).into(),
                ],
            )?;
        }
        if env.kind == Kind::Result
            && let Some(req) = stored_message(
                host,
                &env.recipient,
                env.reply_to.as_deref().unwrap_or_default(),
            )?
        {
            host.sql(
                "UPDATE messages SET closed_by = ? WHERE seq = ?",
                &[seq.into(), req.seq.into()],
            )?;
        }

        // Card change.
        let after = self.card_effect(host, env, now, before.as_ref(), &prerequisites)?;
        let mut cascades = false;
        if let Some(a) = &after
            && ["failed", "canceled", "rejected"].contains(&a.state.as_str())
            && before.as_ref().is_some_and(|b| b.state != a.state)
        {
            for dependent in Card::cancel_dependents(host, &a.id)? {
                host.sql(
                    "INSERT INTO cascade_queue (dependent, cause) VALUES (?, ?)",
                    &[dependent.into(), a.id.as_str().into()],
                )?;
                cascades = true;
            }
        }

        // Deliveries.
        let recipients: Vec<String> = match (env.kind, &after) {
            (Kind::Heartbeat, _) => Vec::new(),
            (k, _) if k.is_agent() => vec![env.recipient.clone()],
            (_, Some(a)) => {
                let mut set: Vec<String> = [Some(&a.owner), a.reviewer.as_ref(), a.holder.as_ref()]
                    .into_iter()
                    .chain(
                        before
                            .iter()
                            .flat_map(|b| [Some(&b.owner), b.holder.as_ref()]),
                    )
                    .flatten()
                    .filter(|x| **x != env.sender && x.as_str() != BOARD)
                    .cloned()
                    .collect();
                set.sort();
                set.dedup();
                set
            }
            _ => Vec::new(),
        };
        let epoch = meta(host, "epoch")?.unwrap_or_default();
        let mut wake = Vec::with_capacity(recipients.len());
        for r in recipients {
            let rows = host.sql(
                "SELECT COALESCE(MAX(dseq), 0) FROM deliveries WHERE recipient = ?",
                &[r.as_str().into()],
            )?;
            let dseq = rows
                .first()
                .and_then(|x| x.first())
                .and_then(Sql::int)
                .unwrap_or(0)
                + 1;
            host.sql(
                "INSERT INTO deliveries (recipient, dseq, seq) VALUES (?, ?, ?)",
                &[r.as_str().into(), dseq.into(), seq.into()],
            )?;
            wake.push(WakeEvent {
                recipient: r,
                epoch: epoch.clone(),
                dseq,
                seq,
                kind: env.kind.as_str().to_owned(),
                card: env.card_id.clone(),
            });
        }

        // Receipt.
        let card = after
            .filter(|_| env.kind.changes_card())
            .map(|a| ReceiptCard {
                id: a.id,
                generation: a.generation,
                lease_epoch: a.lease_epoch,
            });
        let (receipt, receipt_hash) = receipt::build(
            ReceiptInput {
                board: &self.id,
                seq,
                sender: &env.sender,
                message_id: &env.message_id,
                envelope: &env.hash,
                prev: &prev,
                card,
                committed_at: now,
            },
            &self.signer,
            host,
        )?;
        host.sql(
            "INSERT INTO receipts (seq, hash, body) VALUES (?, ?, ?)",
            &[
                seq.into(),
                receipt_hash.as_str().into(),
                receipt.as_str().into(),
            ],
        )?;
        set_meta(host, "seq", &seq.to_string())?;
        set_meta(host, "head", &receipt_hash)?;

        Ok(Committed {
            receipt,
            seq,
            wake,
            cascades,
        })
    }

    /// The card after the write, stored. `None` for agent kinds.
    fn card_effect(
        &self,
        host: &mut dyn Host,
        env: &Envelope,
        now: i64,
        before: Option<&Card>,
        prerequisites: &[(String, String)],
    ) -> Result<Option<Card>> {
        if env.kind.is_agent() {
            return Ok(None);
        }
        let lease_ms = env.payload_int("lease_ms").unwrap_or(LEASE_MS_DEFAULT);
        let id = env.card_id.clone().unwrap_or_default();
        let card = match (env.kind, before) {
            (Kind::Create, _) => {
                let c = Card {
                    id: id.clone(),
                    state: "submitted".to_owned(),
                    generation: 1,
                    owner: env.payload_str("owner").unwrap_or(&env.sender).to_owned(),
                    reviewer: env.payload_str("reviewer").map(str::to_owned),
                    holder: None,
                    lease_epoch: 0,
                    lease_expires_at: None,
                    awaiting: None,
                    title: env.payload_str("title").unwrap_or_default().to_owned(),
                    body: env.payload_get("body").map(canonical),
                };
                c.insert(host)?;
                c
            }
            (kind, Some(b)) => {
                let mut c = b.clone();
                match kind {
                    Kind::Claim => {
                        c.holder = Some(env.sender.clone());
                        c.lease_epoch += 1;
                        c.lease_expires_at = Some(now + lease_ms);
                        c.state = "working".to_owned();
                        c.generation += 1;
                    }
                    Kind::Heartbeat => c.lease_expires_at = Some(now + lease_ms),
                    Kind::Transition => {
                        let to = env.payload_str("to").unwrap_or_default();
                        let awaiting = env.payload_str("awaiting");
                        if transition_row(&b.state, b.awaiting.as_deref(), to, awaiting)
                            .is_some_and(|r| r.clears_lease)
                        {
                            c.clear_lease();
                        }
                        c.state = to.to_owned();
                        c.awaiting = awaiting.map(str::to_owned);
                        c.generation += 1;
                    }
                    Kind::Link => c.generation += 1,
                    Kind::Handoff => {
                        c.owner = env.payload_str("to").unwrap_or_default().to_owned();
                        c.generation += 1;
                    }
                    Kind::Expire => {
                        c.clear_lease();
                        c.awaiting = None;
                        c.state = "submitted".to_owned();
                        c.generation += 1;
                    }
                    Kind::Cascade => {
                        c.clear_lease();
                        c.awaiting = None;
                        c.state = "canceled".to_owned();
                        c.generation += 1;
                    }
                    _ => {}
                }
                debug_assert!(!TERMINAL.contains(&c.state.as_str()) || c.holder.is_none());
                c.save(host, b)?;
                c
            }
            (_, None) => return Ok(None),
        };
        for (p, f) in prerequisites {
            host.sql(
                "INSERT INTO card_edges (card, prerequisite, on_failure) VALUES (?, ?, ?)",
                &[id.as_str().into(), p.as_str().into(), f.as_str().into()],
            )?;
        }
        Ok(Some(card))
    }
}

/// A replayed or outdated board envelope at the write itself. The public
/// calls build each envelope from the card as it is, so they cannot make one.
#[cfg(test)]
mod tests {
    use super::*;
    use crate::common::{Fixture, card_env, text, tx};

    /// A board where bob's claim of card T1, under lease epoch 1, has expired
    /// but the expiry is not written yet.
    fn lapsed() -> Fixture {
        let mut f = Fixture::new();
        f.host.allow("alice", BOARD, "card.create");
        f.host.allow("bob", BOARD, "card.claim");
        f.send(
            "alice",
            &card_env("c", "card.create", r#"{"id":"T1"}"#, r#"{"title":"t"}"#),
        )
        .receipt();
        claim(&mut f, "claim-1", 1);
        f
    }

    fn claim(f: &mut Fixture, id: &str, generation: i64) {
        let card = format!(r#"{{"id":"T1","generation":{generation}}}"#);
        f.send(
            "bob",
            &card_env(id, "card.claim", &card, r#"{"lease_ms":1000}"#),
        )
        .receipt();
        f.host.now += 1_000;
    }

    /// Write the expiry of T1 under `epoch`, as `expire` builds it.
    fn write_expiry(f: &mut Fixture, epoch: i64) -> Option<Committed> {
        let board = &f.board;
        let env = board
            .board_envelope(
                &format!("board.expire.{}.{epoch}", sha_hex(b"T1")),
                "card.expire",
                Some("T1"),
                obj([("lease_epoch", n(epoch))]),
            )
            .unwrap();
        tx(&mut f.host, |h| {
            let now = h.now();
            board.board_write(h, &env, now)
        })
        .unwrap()
    }

    fn counts(f: &mut Fixture) -> Vec<Sql> {
        f.query_one(
            "SELECT (SELECT COUNT(*) FROM messages), (SELECT v FROM meta WHERE k = 'seq'), \
             (SELECT generation FROM cards), (SELECT holder FROM cards)",
        )
    }

    #[test]
    fn a_replayed_expiry_writes_nothing() {
        let mut f = lapsed();
        assert!(write_expiry(&mut f, 1).is_some());
        // The card as it was before the expiry: only the stored envelope
        // can tell that this one was written already.
        f.host
            .sql(
                "UPDATE cards SET state = 'working', holder = 'bob', lease_expires_at = 1",
                &[],
            )
            .unwrap();
        let before = counts(&mut f);
        assert!(write_expiry(&mut f, 1).is_none());
        assert_eq!(counts(&mut f), before);
    }

    #[test]
    fn an_expiry_for_an_earlier_lease_writes_nothing() {
        let mut f = lapsed();
        // The first lease ends without an expiry, and a second one runs out.
        f.host
            .sql(
                "UPDATE cards SET state = 'submitted', holder = NULL, lease_expires_at = NULL",
                &[],
            )
            .unwrap();
        claim(&mut f, "claim-2", 2);
        let before = counts(&mut f);
        assert_eq!(before[3].text(), Some("bob"));
        assert!(write_expiry(&mut f, 1).is_none());
        assert_eq!(counts(&mut f), before);
        // The lease that did run out still expires.
        let c = write_expiry(&mut f, 2).unwrap();
        let receipt = crate::common::parse(&c.receipt);
        let id = text(crate::common::get(&receipt, &["message_id"]));
        assert!(id.ends_with(".2"), "{id}");
    }
}
