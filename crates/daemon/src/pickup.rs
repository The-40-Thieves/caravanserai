//! Claims and the pickup record: which session picked up which card.
//!
//! [`claim`] calls the board's `claim` tool and, when the board commits it,
//! records a [`Pickup`] with the lease epoch and `seq` from the receipt.
//! [`Store::release`], [`Store::pickups_for_card`] and
//! [`Store::pickups_for_session`] read and end pickups. This table is the
//! join key agent-graph reads (THE-1936).
//!
//! [`lost`] reads the holder's own deliveries for proof that a pickup's
//! lease is gone, so the daemon can release the pickup and stop the run
//! working on the card (threat model F-09).
//!
//! A session the daemon spawns can claim a card itself, with the board's
//! `claim` tool. Its calls pass through the daemon's MCP proxy, which reads
//! each one with [`claim_calls`] and the board's answer with [`claimed`],
//! and records the same pickup a [`claim`] would.

use caravanserai_core::federation::verify_receipt;
use caravanserai_core::{hash, jcs};
use serde_json::{Value, json};

use crate::api::{ApiError, BoardApi, InboxItem, Receipt};
use crate::events::Event;
use crate::federation::from_json;
use crate::store::{Pickup, Store, StoreError};

/// A claim to make.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Claim {
    pub board: String,
    pub agent: String,
    pub card: String,
    /// The card generation the claim is made at.
    pub generation: i64,
    /// The session picking the card up.
    pub session: String,
    pub lease_ms: Option<u64>,
}

/// Why a claim failed.
#[derive(Debug, Clone, PartialEq)]
pub enum ClaimError {
    Api(ApiError),
    Store(StoreError),
}

impl std::fmt::Display for ClaimError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClaimError::Api(e) => e.fmt(f),
            ClaimError::Store(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for ClaimError {}

/// A new message ID for a tool that writes: a ULID.
pub fn message_id() -> String {
    ulid::Ulid::new().to_string()
}

/// Whether a refusal with this code is answered by sending the same write
/// again later (spec sections 10 and 12.5), so its message ID must be kept:
///
/// * `moved`: retried at the new home, which replays a committed write;
/// * `home_unreachable`: the forward failed, and the home may still have
///   committed it;
/// * `approval_pending`: the sender retries the identical envelope once a
///   human decides;
/// * `rate_limited`: refused before anything was stored, retried later.
pub fn retried_as_sent(code: &str) -> bool {
    matches!(
        code,
        "moved" | "home_unreachable" | "approval_pending" | "rate_limited"
    )
}

/// Claim a card and record the pickup. Returns the receipt and the pickup.
///
/// The message ID is stored before the board sees it, and reused until the
/// pickup is stored. A retry after a lost answer, a crash between the
/// board's commit and the local insert, or a move to a new home therefore
/// sends the same ID, and the board's duplicate check (spec step 4) returns
/// the original receipt instead of committing a second claim. A refusal
/// that asks for the same bytes later ([`retried_as_sent`]) keeps the ID;
/// any other refusal commits nothing, so its ID is dropped.
pub async fn claim(
    store: &Store,
    api: &dyn BoardApi,
    c: &Claim,
) -> Result<(Receipt, Pickup), ClaimError> {
    let (board, agent, card, generation) = (
        c.board.clone(),
        c.agent.clone(),
        c.card.clone(),
        c.generation,
    );
    let id = store
        .call(move |s| {
            s.pending_claim(
                &board,
                &agent,
                &card,
                generation,
                &message_id(),
                crate::now_ms(),
            )
        })
        .await
        .map_err(ClaimError::Store)?;
    let receipt = match api.claim(&id, &c.card, c.generation, c.lease_ms).await {
        Ok(r) => r,
        Err(e) => {
            if matches!(&e, ApiError::Refused(r) if !retried_as_sent(&r.code)) {
                let (board, agent, card, generation) = (
                    c.board.clone(),
                    c.agent.clone(),
                    c.card.clone(),
                    c.generation,
                );
                store
                    .call(move |s| s.drop_pending_claim(&board, &agent, &card, generation))
                    .await
                    .map_err(ClaimError::Store)?;
            }
            return Err(ClaimError::Api(e));
        }
    };
    let card = receipt
        .card
        .as_ref()
        .filter(|rc| rc.id == c.card)
        .ok_or_else(|| {
            ClaimError::Api(ApiError::Protocol(
                "the claim receipt does not name the card".into(),
            ))
        })?;
    let pickup = Pickup {
        board: c.board.clone(),
        card: c.card.clone(),
        agent: c.agent.clone(),
        session: c.session.clone(),
        lease_epoch: card.lease_epoch,
        seq: receipt.seq,
        claimed_at: receipt.committed_at,
        released_at: None,
    };
    let (p, generation) = (pickup.clone(), c.generation);
    store
        .call(move |s| s.record_claimed(&p, generation))
        .await
        .map_err(ClaimError::Store)?;
    store.events().record(
        &Event::sent(&c.board, &c.agent, "card.claim", &receipt)
            .in_session(&c.session)
            .to(Some("@board".into())),
    );
    Ok((receipt, pickup))
}

/// Renew a lease with a new message ID.
pub async fn heartbeat(
    api: &dyn BoardApi,
    card: &str,
    lease_epoch: i64,
    lease_ms: Option<u64>,
) -> Result<Receipt, ApiError> {
    api.heartbeat(&message_id(), card, lease_epoch, lease_ms)
        .await
}

/// Why `item`, delivered to the pickup's agent, proves the pickup's lease
/// is gone, or `None` when it does not.
///
/// The board delivers a card change to the holder before the change (spec
/// 9.1), so the holder hears of every write that takes the card from it.
/// Only a write committed after the claim counts (its receipt's `seq` is
/// above the pickup's), so an old delivery still unacked from before the
/// claim never does. The holder is never sent its own writes (9.1 excludes
/// the sender), so every write below is someone else's:
///
/// * a receipt naming a newer `lease_epoch`: the card was claimed again;
/// * `card.expire` at the pickup's epoch or later: the lease passed;
/// * `card.cascade`: a prerequisite failed and the card was canceled;
/// * `card.transition` to a state but `working` or `input-required`: only
///   the owner (cancel) or the reviewer (after the holder left for review)
///   sends these, and they leave the card with no holder;
/// * `card.link`: allowed only on a card with no holder.
pub fn lost(item: &InboxItem, pickup: &Pickup) -> Option<String> {
    if item.card() != Some(pickup.card.as_str()) {
        return None;
    }
    let seq = item
        .receipt
        .get("seq")
        .and_then(serde_json::Value::as_i64)?;
    if seq <= pickup.seq {
        return None;
    }
    let epoch = item
        .receipt
        .get("card")
        .and_then(|c| c.get("lease_epoch"))
        .and_then(serde_json::Value::as_i64);
    if let Some(e) = epoch.filter(|e| *e > pickup.lease_epoch) {
        return Some(format!("the card was claimed again at lease epoch {e}"));
    }
    let payload = item.envelope.get("payload");
    match item.kind()? {
        "card.expire" => {
            let expired = payload
                .and_then(|p| p.get("lease_epoch"))
                .and_then(serde_json::Value::as_i64)?;
            (expired >= pickup.lease_epoch).then(|| format!("the lease at epoch {expired} expired"))
        }
        "card.cascade" => Some("a prerequisite failed and the card was canceled".into()),
        "card.transition" => {
            let to = payload
                .and_then(|p| p.get("to"))
                .and_then(serde_json::Value::as_str)?;
            (!matches!(to, "working" | "input-required"))
                .then(|| format!("another agent moved the card to {to}"))
        }
        "card.link" => Some("the card was linked, which it can be only with no holder".into()),
        _ => None,
    }
}

/// A call of the board's `claim` tool seen in a session's MCP traffic.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaimCall {
    /// The JSON-RPC request id, which the answer carries.
    pub id: Value,
    pub board: String,
    pub message_id: String,
    pub card: String,
    /// `generation` and `lease_ms` as the session sent them, so the
    /// envelope rebuilt from them is the one the board built.
    pub generation: Value,
    pub lease_ms: Option<Value>,
}

impl ClaimCall {
    /// The envelope the `claim` tool builds from this call (spec section
    /// 11), with `sender` filled in as the board does (section 4).
    pub fn envelope(&self, sender: &str) -> Value {
        let payload = match &self.lease_ms {
            Some(l) => json!({ "lease_ms": l }),
            None => json!({}),
        };
        json!({
            "v": 1, "board": self.board, "message_id": self.message_id,
            "sender": sender, "recipient": "@board", "kind": "card.claim",
            "card": { "id": self.card, "generation": self.generation },
            "payload": payload
        })
    }
}

/// The `claim` tool calls in a JSON-RPC value: one message or a batch. A
/// call without an id, or whose arguments are not the tool's, is left out:
/// the board refuses it, or nobody hears the answer.
pub fn claim_calls(v: &Value) -> Vec<ClaimCall> {
    let one = |m: &Value| {
        if m.get("method").and_then(Value::as_str) != Some("tools/call") {
            return None;
        }
        let params = m.get("params")?;
        if params.get("name").and_then(Value::as_str) != Some("claim") {
            return None;
        }
        let id = m.get("id").filter(|i| !i.is_null())?.clone();
        let args = params.get("arguments")?;
        let text = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_owned);
        Some(ClaimCall {
            id,
            board: text("board")?,
            message_id: text("message_id")?,
            card: text("card_id")?,
            generation: args.get("generation").filter(|g| g.is_i64())?.clone(),
            lease_ms: args.get("lease_ms").filter(|l| !l.is_null()).cloned(),
        })
    };
    match v {
        Value::Array(batch) => batch.iter().filter_map(one).collect(),
        m => one(m).into_iter().collect(),
    }
}

/// Read the board's answer `m` (one JSON-RPC message) to `call`, made by
/// `agent` on `board` in `session`.
///
/// `Ok(Some(pickup))` when the board committed the claim: the answer is a
/// tool result carrying a receipt signed by `board_key` for this board
/// (spec 8.3), for exactly the envelope the call built, naming the card.
/// `Ok(None)` when the board refused or the answer is not a tool result.
/// `Err` when it claims success with a receipt that does not check out.
pub fn claimed(
    m: &Value,
    call: &ClaimCall,
    agent: &str,
    board: &str,
    board_key: &str,
    session: &str,
) -> Result<Option<Pickup>, String> {
    if call.board != board {
        return Ok(None);
    }
    let Some((body, receipt)) = committed(m, "claim", agent, &call.message_id, board, board_key)?
    else {
        return Ok(None);
    };
    let envelope =
        from_json(&call.envelope(agent)).ok_or("the claim envelope is not plain JSON")?;
    if body.get("envelope").and_then(Value::as_str) != Some(hash(&envelope).as_str()) {
        return Err("the claim receipt is not for the claim the session sent".into());
    }
    let card = receipt
        .card
        .as_ref()
        .filter(|c| c.id == call.card)
        .ok_or_else(|| format!("the claim receipt does not name card {}", call.card))?;
    Ok(Some(Pickup {
        board: board.to_owned(),
        card: call.card.clone(),
        agent: agent.to_owned(),
        session: session.to_owned(),
        lease_epoch: card.lease_epoch,
        seq: receipt.seq,
        claimed_at: receipt.committed_at,
        released_at: None,
    }))
}

/// The receipt in the board's answer `m` to a write `what` that `agent`
/// sent with `message_id`: `Ok(Some)` when the answer is a tool result whose
/// receipt is signed by `board_key` for `board` (spec 8.3) and names that
/// sender and message, `Ok(None)` when the board refused or the answer is
/// not a tool result, `Err` when a receipt does not check out.
fn committed(
    m: &Value,
    what: &str,
    agent: &str,
    message_id: &str,
    board: &str,
    board_key: &str,
) -> Result<Option<(Value, Receipt)>, String> {
    let Some(result) = m.get("result").filter(|r| !r.is_null()) else {
        return Ok(None);
    };
    let Ok(result) = serde_json::from_value::<rmcp::model::CallToolResult>(result.clone()) else {
        return Ok(None);
    };
    let body = match crate::api::interpret(result) {
        Ok(body) => body,
        Err(ApiError::Refused(_)) => return Ok(None),
        Err(e) => return Err(format!("the {what} answer: {e}")),
    };
    let receipt = Receipt::from_value(&body).map_err(|e| format!("the {what} answer: {e}"))?;
    let value = jcs::parse_plain(receipt.text.as_bytes())
        .map_err(|e| format!("the {what} receipt is not plain JSON: {e:?}"))?;
    verify_receipt(&value, board_key, board)
        .map_err(|e| format!("the {what} receipt does not verify: {e}"))?;
    if body.get("sender").and_then(Value::as_str) != Some(agent)
        || body.get("message_id").and_then(Value::as_str) != Some(message_id)
    {
        return Err(format!(
            "the {what} receipt names another sender or message"
        ));
    }
    Ok(Some((body, receipt)))
}

/// A call of one of the board's write tools (`send`, `claim`, `heartbeat`,
/// `transition`, `link`) seen in a session's MCP traffic, for the event log.
#[derive(Debug, Clone, PartialEq)]
pub struct WriteCall {
    /// The JSON-RPC request id, which the answer carries.
    pub id: Value,
    pub board: String,
    pub message_id: String,
    /// The envelope kind the tool sends, such as `card.transition`.
    pub kind: String,
    pub recipient: Option<String>,
    /// The card the write names: `card_id`, or the envelope's `card.id`.
    /// A receipt names the card only for card kinds, so an agent message
    /// about a card is joined by this.
    pub card: Option<String>,
}

/// The write tool calls in a JSON-RPC value: one message or a batch. A call
/// without an id, or without the board and message ID it writes under, is
/// left out.
pub fn write_calls(v: &Value) -> Vec<WriteCall> {
    let one = |m: &Value| {
        if m.get("method").and_then(Value::as_str) != Some("tools/call") {
            return None;
        }
        let params = m.get("params")?;
        let tool = params.get("name").and_then(Value::as_str)?;
        let id = m.get("id").filter(|i| !i.is_null())?.clone();
        let args = params.get("arguments")?;
        let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        match tool {
            "claim" | "heartbeat" | "transition" | "link" => Some(WriteCall {
                id,
                board: text(args, "board")?,
                message_id: text(args, "message_id")?,
                kind: format!("card.{tool}"),
                recipient: Some("@board".into()),
                card: text(args, "card_id"),
            }),
            "send" => {
                // The envelope, as an object or as JSON text.
                let envelope = match args.get("envelope")? {
                    Value::String(s) => serde_json::from_str(s).ok()?,
                    e => e.clone(),
                };
                Some(WriteCall {
                    id,
                    board: text(&envelope, "board")?,
                    message_id: text(&envelope, "message_id")?,
                    kind: text(&envelope, "kind")?,
                    recipient: text(&envelope, "recipient"),
                    card: envelope.get("card").and_then(|c| text(c, "id")),
                })
            }
            _ => None,
        }
    };
    match v {
        Value::Array(batch) => batch.iter().filter_map(one).collect(),
        m => one(m).into_iter().collect(),
    }
}

/// Read the board's answer `m` to `call`, made by `agent` on `board` in
/// `session`: the `sent` event when the board committed the write with a
/// receipt that checks out ([`committed`]), `Ok(None)` when it refused.
pub fn written(
    m: &Value,
    call: &WriteCall,
    agent: &str,
    board: &str,
    board_key: &str,
    session: &str,
) -> Result<Option<crate::events::Event>, String> {
    if call.board != board {
        return Ok(None);
    }
    let Some((_, receipt)) = committed(m, "write", agent, &call.message_id, board, board_key)?
    else {
        return Ok(None);
    };
    let mut event = crate::events::Event::sent(board, agent, &call.kind, &receipt)
        .in_session(session)
        .to(call.recipient.clone());
    if event.card.is_none() {
        event.card = call.card.clone();
    }
    Ok(Some(event))
}
