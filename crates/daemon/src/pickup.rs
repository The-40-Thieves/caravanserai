//! Claims and the pickup record: which session picked up which card.
//!
//! [`claim`] calls the board's `claim` tool and, when the board commits it
//! with a receipt that checks out, records a [`Pickup`] with the lease epoch
//! and `seq` from the receipt.
//! [`Store::release`], [`Store::pickups_for_card`] and
//! [`Store::pickups_for_session`] read and end pickups. This table is the
//! join key agent-graph reads (THE-1936).
//!
//! [`lost`] reads the holder's own deliveries for proof that a pickup's
//! lease is gone, so the daemon can release the pickup and stop the run
//! working on the card (threat model F-09).
//!
//! A session the daemon spawns can claim a card itself, with the board's
//! `claim` tool or by sending a `card.claim` envelope with `send`. Its calls
//! pass through the daemon's MCP proxy, which reads each one with
//! [`claim_calls`] and the board's answer with [`claimed`], and records the
//! same pickup a [`claim`] would. Both check the receipt with the same code.

use std::cell::Cell;
use std::time::Duration;

use caravanserai_core::federation::verify_receipt;
use caravanserai_core::{hash, jcs};
use serde_json::{Value, json};

use crate::api::{ApiError, BoardApi, InboxItem, Receipt, Refusal};
use crate::events::Event;
use crate::federation::from_json;
use crate::guard::confirm_as;
use crate::store::{LeaseEnd, Pickup, Recorded, Store, StoreError};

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
    /// The ID to send the claim with ([`message_id`]), unless one is still
    /// pending. One run of a command keeps one, so it can tell a claim it
    /// sends again, after a move, from one an earlier run left.
    pub message_id: String,
}

/// Why a claim failed.
#[derive(Debug, Clone, PartialEq)]
pub enum ClaimError {
    Api(ApiError),
    Store(StoreError),
    /// The board answered with a receipt that is not one for this claim, or
    /// that contradicts one seen before. Nothing was recorded.
    Receipt(String),
    /// Another session of the agent recorded this claim.
    Taken {
        session: String,
    },
    /// The claim was committed some time ago, and its lease is gone. It is
    /// forgotten, so the next claim is a new one.
    Passed(Refusal),
    /// The claim was committed, but a delivery read before it was recorded
    /// shows its lease is gone, for this reason. The pickup is stored as
    /// released.
    Lost(String),
    /// The claim was committed some time ago, and the board could not say
    /// whether its lease still holds. It stays pending.
    Unconfirmed(ApiError),
    /// The board committed the claim with another lease than it was now sent
    /// with. It stays pending, for a retry that names the right one.
    OtherLease,
}

/// ` in 30 s`, when `e` names the wait before the next try.
fn retry_after(e: &ApiError) -> String {
    let ApiError::Refused(r) = e else {
        return String::new();
    };
    r.details
        .as_ref()
        .and_then(|d| d.get("retry_after_ms"))
        .and_then(Value::as_u64)
        .map_or_else(String::new, |ms| format!(" in {} s", ms.div_ceil(1000)))
}

impl std::fmt::Display for ClaimError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ClaimError::Api(e) => e.fmt(f),
            ClaimError::Store(e) => e.fmt(f),
            ClaimError::Receipt(e) => write!(f, "{e}; no pickup was recorded"),
            ClaimError::Taken { session } => write!(
                f,
                "another session ({session}) recorded this claim, so this one does not hold the card"
            ),
            ClaimError::Passed(r) => write!(
                f,
                "the claim was committed, but its lease has passed ({r}); no pickup was recorded"
            ),
            ClaimError::Lost(why) => write!(
                f,
                "the claim was committed, but its lease is gone already: {why}"
            ),
            ClaimError::Unconfirmed(e) => write!(
                f,
                "the claim was committed, but its lease could not be confirmed ({e}); no pickup was recorded. The claim is kept: repeat it{}",
                retry_after(e)
            ),
            ClaimError::OtherLease => f.write_str(
                "the board committed an earlier try of this claim with another lease; repeat the claim with its original --lease-ms (or without it, if it had none)",
            ),
        }
    }
}

impl std::error::Error for ClaimError {}

/// Why a claim that was recorded before holds nothing now.
pub(crate) const RELEASED: &str = "its pickup is released";

/// A new message ID for a tool that writes: a ULID.
pub fn message_id() -> String {
    ulid::Ulid::new().to_string()
}

/// Whether this refusal is answered by sending the same write again later
/// (spec sections 10 and 12.5), so its message ID must be kept:
///
/// * `moved`: retried at the new home, which replays a committed write;
/// * `home_unreachable`: the forward failed, and the home may still have
///   committed it;
/// * `approval_pending`: the sender retries the identical envelope once a
///   human decides;
/// * `approval_denied` with the limit `open_approvals`: too many writes of
///   the sender wait for a decision, or for the retry that uses it, and the
///   gate may take the identical envelope once fewer do;
/// * `rate_limited`: refused before anything was stored, retried later.
pub fn retried_as_sent(r: &Refusal) -> bool {
    match r.code.as_str() {
        "moved" | "home_unreachable" | "approval_pending" | "rate_limited" => true,
        "approval_denied" => r
            .details
            .as_ref()
            .is_some_and(|d| d["limit"] == "open_approvals"),
        _ => false,
    }
}

/// Claim a card and record the pickup. Returns the receipt and the pickup.
///
/// The receipt must be signed by `board_key` (the ticket's) for exactly this
/// claim, and must not contradict one seen before. Until it is, nothing is
/// recorded and the claim stays pending.
///
/// The message ID is stored before the board sees it, and reused until the
/// pickup is stored. A retry after a lost answer, a crash between the
/// board's commit and the local insert, or a move to a new home therefore
/// sends the same ID, and the board's duplicate check (spec step 4) returns
/// the original receipt instead of committing a second claim. The ID goes
/// with the envelope it was first sent with, its lease included, whatever
/// lease `c` names. A refusal that asks for the same write later
/// ([`retried_as_sent`]) keeps the ID, and so does `conflict`, which says
/// that the claim was committed with another lease. Any other refusal
/// commits nothing, so its ID is dropped, unless an earlier run sent the
/// claim too and the refusal cannot tell what became of that
/// (`unauthenticated`, `wrong_board` and `reentrant_write`).
///
/// A receipt for a claim an earlier run sent may be an old one, so it says
/// only that the claim was made once. So does one that took as long as the
/// lease to come. The lease is then confirmed with a heartbeat
/// ([`confirm_as`]). When the board says it is gone, the claim is forgotten;
/// when the board cannot say, the claim stays pending, and either way
/// nothing is recorded.
///
/// The daemon may read that the lease is gone before the pickup is recorded.
/// The pickup is then recorded as released, and the claim fails.
pub async fn claim(
    store: &Store,
    api: &dyn BoardApi,
    c: &Claim,
    board_key: &str,
) -> Result<(Receipt, Pickup), ClaimError> {
    let row = c.clone();
    let pending = store
        .call(move |s| s.pending_claim(&row, crate::now_ms()))
        .await
        .map_err(ClaimError::Store)?;
    if pending.lease_ms != c.lease_ms {
        tracing::warn!(
            board = %c.board,
            card = %c.card,
            lease_ms = ?pending.lease_ms,
            "an earlier try of this claim named another lease; sending that one again"
        );
    }
    // `Instant` stands still while some systems sleep, so the wall clock
    // counts too.
    let sent = (std::time::Instant::now(), crate::now_ms());
    let receipt = match api
        .claim(&pending.message_id, &c.card, c.generation, pending.lease_ms)
        .await
    {
        Ok(r) => r,
        Err(e) => return Err(refused(store, c, e, pending.sent_before).await),
    };
    let call = ClaimCall::tool(
        Value::Null,
        c.board.clone(),
        pending.message_id,
        c.card.clone(),
        json!(c.generation),
        pending.lease_ms.map(|l| json!(l)),
    );
    let pickup = claim_pickup(&receipt, &call, &c.agent, board_key, &c.session)
        .map_err(ClaimError::Receipt)?;
    join(store, &receipt, &c.board, board_key).await?;
    // `api` may have sent the claim twice, so this run's receipt can be old
    // too: after as long as the lease, it says as little.
    let lease = pending.lease_ms.unwrap_or(crate::guard::DEFAULT_LEASE_MS);
    let waited = sent.0.elapsed().max(Duration::from_millis(
        (crate::now_ms() - sent.1).max(0) as u64
    ));
    if pending.sent_before || waited >= Duration::from_millis(lease) {
        still_held(store, api, c, &pickup, pending.lease_ms, board_key).await?;
    }
    let (p, generation) = (pickup.clone(), c.generation);
    let recorded = store
        .call(move |s| s.record_claimed(&p, generation))
        .await
        .map_err(ClaimError::Store)?;
    let lost = match recorded {
        Recorded::New => None,
        // The same command run twice at once.
        Recorded::Before { released: true, .. } => {
            return Err(ClaimError::Lost(RELEASED.into()));
        }
        Recorded::Before { session, .. } if session == c.session => return Ok((receipt, pickup)),
        Recorded::Before { session, .. } => return Err(ClaimError::Taken { session }),
        Recorded::Lost { at, why } => Some((at, why)),
    };
    store.events().record(
        &Event::sent(&c.board, &c.agent, "card.claim", &receipt)
            .in_session(&c.session)
            .to(Some("@board".into())),
    );
    match lost {
        None => Ok((receipt, pickup)),
        Some((at, why)) => {
            store.events().record(&Event::released(&pickup, at, &why));
            Err(ClaimError::Lost(why))
        }
    }
}

/// What `e`, the board's answer to the pending claim `c`, leaves of it:
/// updates the stored claim and returns the error to report. With
/// `sent_before` an earlier run sent the claim too, and `e` answers only
/// this one's.
async fn refused(store: &Store, c: &Claim, e: ApiError, sent_before: bool) -> ClaimError {
    let ApiError::Refused(r) = &e else {
        return ClaimError::Api(e);
    };
    let (row, refusal) = (c.clone(), r.clone());
    let kept = store
        .call(move |s| match refusal.code.as_str() {
            "conflict" => s.pending_claim_conflicted(&row),
            // These come after the board's duplicate check (spec section 7),
            // so it holds no claim under this ID. The gate judges one
            // envelope; a lease the home's limit refuses may be made shorter.
            "approval_pending" | "approval_denied" if retried_as_sent(&refusal) => {
                s.pending_claim_refused(&row, true)
            }
            "rate_limited" => s.pending_claim_refused(&row, false),
            _ if retried_as_sent(&refusal) => Ok(()),
            // These come before the duplicate check and judge the caller or
            // the home, not the envelope, so they say nothing of a claim
            // committed earlier.
            "unauthenticated" | "wrong_board" | "reentrant_write" if sent_before => Ok(()),
            _ => s.drop_pending_claim(&row),
        })
        .await;
    match kept {
        Err(e) => ClaimError::Store(e),
        Ok(()) if r.code == "conflict" => ClaimError::OtherLease,
        Ok(()) => ClaimError::Api(e),
    }
}

/// Check the receipt of a write made here against the ones seen before, and
/// keep it with them.
async fn join(
    store: &Store,
    receipt: &Receipt,
    board: &str,
    board_key: &str,
) -> Result<(), ClaimError> {
    crate::receipts::check_own(store, &receipt.text, board, board_key)
        .await
        .map_err(ClaimError::Store)?
        .map_err(|bad| ClaimError::Receipt(bad.to_string()))
}

/// How long [`still_held`] waits in all when the home rate-limits its
/// heartbeat, as it does within a tenth of the lease after the claim.
const CONFIRM_WAIT: Duration = Duration::from_secs(60);

/// Confirm that the claim `pickup` is from still holds its lease, with a
/// heartbeat at its epoch that renews it to the lease it was claimed with.
async fn still_held(
    store: &Store,
    api: &dyn BoardApi,
    c: &Claim,
    pickup: &Pickup,
    lease_ms: Option<u64>,
    board_key: &str,
) -> Result<(), ClaimError> {
    tracing::info!(
        board = %c.board,
        card = %c.card,
        "the receipt of this claim may be an old one; asking the board whether the lease still holds"
    );
    let left = Cell::new(CONFIRM_WAIT);
    match confirm_as("claim", api, board_key, pickup, lease_ms, &left).await {
        Ok(receipt) => {
            join(store, &receipt, &c.board, board_key).await?;
            store.events().record(
                &Event::sent(&c.board, &c.agent, "card.heartbeat", &receipt)
                    .in_session(&c.session)
                    .to(Some("@board".into())),
            );
            Ok(())
        }
        // A heartbeat is an `illegal_transition` only on a card in a terminal
        // state, which nobody holds.
        Err(ApiError::Refused(r))
            if matches!(
                r.code.as_str(),
                "stale_lease" | "not_holder" | "illegal_transition"
            ) =>
        {
            let row = c.clone();
            store
                .call(move |s| s.drop_pending_claim(&row))
                .await
                .map_err(ClaimError::Store)?;
            Err(ClaimError::Passed(r))
        }
        // The caller follows the move and claims again there.
        Err(e) if e.is_moved() => Err(ClaimError::Api(e)),
        Err(e) => Err(ClaimError::Unconfirmed(e)),
    }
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
    if item.card() != Some(pickup.card.as_str()) || seq(item)? <= pickup.seq {
        return None;
    }
    if let Some(e) = lease_epoch(item).filter(|e| *e > pickup.lease_epoch) {
        return Some(format!("the card was claimed again at lease epoch {e}"));
    }
    match item.kind()? {
        "card.claim" => None,
        "card.expire" if expired_epoch(item)? < pickup.lease_epoch => None,
        _ => ends_lease(item),
    }
}

/// Why `item` proves to the agent it was delivered to that any lease it won
/// on the card with an earlier claim is gone, or `None` when it does not: the
/// deliveries [`lost`] lists, at whatever epoch.
fn ends_lease(item: &InboxItem) -> Option<String> {
    match item.kind()? {
        "card.claim" => Some(format!(
            "the card was claimed again at lease epoch {}",
            lease_epoch(item)?
        )),
        "card.expire" => Some(format!(
            "the lease at epoch {} expired",
            expired_epoch(item)?
        )),
        "card.cascade" => Some("a prerequisite failed and the card was canceled".into()),
        "card.transition" => {
            let to = item.envelope.pointer("/payload/to")?.as_str()?;
            (!matches!(to, "working" | "input-required"))
                .then(|| format!("another agent moved the card to {to}"))
        }
        "card.link" => Some("the card was linked, which it can be only with no holder".into()),
        _ => None,
    }
}

fn seq(item: &InboxItem) -> Option<i64> {
    item.receipt.get("seq")?.as_i64()
}

/// The card's lease epoch after the write `item` delivers.
fn lease_epoch(item: &InboxItem) -> Option<i64> {
    item.receipt.pointer("/card/lease_epoch")?.as_i64()
}

/// The epoch of the lease a `card.expire` ends.
fn expired_epoch(item: &InboxItem) -> Option<i64> {
    item.envelope.pointer("/payload/lease_epoch")?.as_i64()
}

/// When the write `item` delivers was committed, in board time.
pub(crate) fn committed_at(item: &InboxItem) -> i64 {
    item.receipt
        .get("committed_at")
        .and_then(Value::as_i64)
        .unwrap_or_else(crate::now_ms)
}

/// The deliveries among `items` that end a lease ([`ends_lease`]).
pub(crate) fn lease_ends(items: &[InboxItem]) -> Vec<LeaseEnd> {
    items
        .iter()
        .filter_map(|i| {
            Some(LeaseEnd {
                card: i.card()?.to_owned(),
                seq: seq(i)?,
                at: committed_at(i),
                why: ends_lease(i)?,
            })
        })
        .collect()
}

/// A claim a session made, seen in its MCP traffic.
#[derive(Debug, Clone, PartialEq)]
pub struct ClaimCall {
    /// The JSON-RPC request id, which the answer carries.
    pub id: Value,
    pub board: String,
    pub message_id: String,
    pub card: String,
    /// The `card.claim` envelope the board was sent, or builds from the
    /// `claim` tool's arguments, before it fills in the sender. Its numbers
    /// are as the session wrote them: the envelope's hash is over canonical
    /// JSON, where 3.0 is 3.
    sent: Value,
}

impl ClaimCall {
    /// A call of the `claim` tool, which builds the envelope from these
    /// arguments (spec section 11).
    fn tool(
        id: Value,
        board: String,
        message_id: String,
        card: String,
        generation: Value,
        lease_ms: Option<Value>,
    ) -> ClaimCall {
        let payload = match lease_ms {
            Some(l) => json!({ "lease_ms": l }),
            None => json!({}),
        };
        let sent = json!({
            "v": 1, "board": board, "message_id": message_id,
            "recipient": "@board", "kind": "card.claim",
            "card": { "id": card, "generation": generation },
            "payload": payload
        });
        ClaimCall {
            id,
            board,
            message_id,
            card,
            sent,
        }
    }

    /// The envelope of this claim, with `sender` filled in as the board does
    /// (spec section 4).
    pub fn envelope(&self, sender: &str) -> Value {
        let mut envelope = self.sent.clone();
        envelope["sender"] = json!(sender);
        envelope
    }
}

/// The text field `k` of `v`.
fn text(v: &Value, k: &str) -> Option<String> {
    v.get(k).and_then(Value::as_str).map(str::to_owned)
}

/// The id, tool name and arguments of a `tools/call` request. `None` for
/// anything else, and for a call without an id: nobody hears its answer.
fn tool_call(m: &Value) -> Option<(Value, &str, &Value)> {
    if m.get("method").and_then(Value::as_str) != Some("tools/call") {
        return None;
    }
    let params = m.get("params")?;
    let tool = params.get("name").and_then(Value::as_str)?;
    let id = m.get("id").filter(|i| !i.is_null())?.clone();
    Some((id, tool, params.get("arguments")?))
}

/// The envelope in the arguments of the `send` tool: an object, or JSON text.
fn sent_envelope(args: &Value) -> Option<Value> {
    match args.get("envelope")? {
        Value::String(s) => crate::json::from_str(s).ok(),
        e => Some(e.clone()),
    }
}

/// `one` applied to each message of a JSON-RPC value: one message or a batch.
fn each<T>(v: &Value, one: impl Fn(&Value) -> Option<T>) -> Vec<T> {
    match v {
        Value::Array(batch) => batch.iter().filter_map(one).collect(),
        m => one(m).into_iter().collect(),
    }
}

/// The claims in a JSON-RPC value: calls of the `claim` tool, and of `send`
/// with a `card.claim` envelope. One whose arguments are not the tool's is
/// left out: the board refuses it.
pub fn claim_calls(v: &Value) -> Vec<ClaimCall> {
    each(v, |m| {
        let (id, tool, args) = tool_call(m)?;
        match tool {
            "claim" => Some(ClaimCall::tool(
                id,
                text(args, "board")?,
                text(args, "message_id")?,
                text(args, "card_id")?,
                args.get("generation")?.clone(),
                args.get("lease_ms").filter(|l| !l.is_null()).cloned(),
            )),
            "send" => {
                let sent = sent_envelope(args)?;
                if text(&sent, "kind")? != "card.claim" {
                    return None;
                }
                Some(ClaimCall {
                    id,
                    board: text(&sent, "board")?,
                    message_id: text(&sent, "message_id")?,
                    card: text(sent.get("card")?, "id")?,
                    sent,
                })
            }
            _ => None,
        }
    })
}

/// Read the board's answer `m` (one JSON-RPC message) to `call`, made by
/// `agent` on `board` in `session`.
///
/// `Ok(Some((pickup, receipt)))` when the board committed the claim: the answer is a
/// tool result carrying a receipt signed by `board_key` for this board
/// (spec 8.3), for exactly the envelope the call built, naming the card.
/// `Ok(None)` when the board refused or the answer is not a tool result.
/// `Err` when it claims success with a receipt that does not check out.
/// Whether the receipt agrees with those seen before is the caller's to
/// check ([`crate::receipts::check_own`]).
pub fn claimed(
    m: &Value,
    call: &ClaimCall,
    agent: &str,
    board: &str,
    board_key: &str,
    session: &str,
) -> Result<Option<(Pickup, Receipt)>, String> {
    if call.board != board {
        return Ok(None);
    }
    let Some(receipt) = answered(m, "claim")? else {
        return Ok(None);
    };
    let pickup = claim_pickup(&receipt, call, agent, board_key, session)?;
    Ok(Some((pickup, receipt)))
}

/// The pickup `receipt` proves: it is signed by `board_key` for the board of
/// `call` (spec 8.3), for exactly the envelope that call builds as `agent`,
/// and names the card.
fn claim_pickup(
    receipt: &Receipt,
    call: &ClaimCall,
    agent: &str,
    board_key: &str,
    session: &str,
) -> Result<Pickup, String> {
    let body = verified(
        receipt,
        "claim",
        agent,
        &call.message_id,
        &call.board,
        board_key,
    )?;
    let envelope =
        from_json(&call.envelope(agent)).ok_or("the claim envelope is not plain JSON")?;
    if body["envelope"].as_str() != Some(hash(&envelope).as_str()) {
        return Err("the claim receipt is not for the claim that was sent".into());
    }
    let card = receipt
        .card
        .as_ref()
        .filter(|c| c.id == call.card)
        .ok_or_else(|| format!("the claim receipt does not name card {}", call.card))?;
    Ok(Pickup {
        board: call.board.clone(),
        card: call.card.clone(),
        agent: agent.to_owned(),
        session: session.to_owned(),
        lease_epoch: card.lease_epoch,
        seq: receipt.seq,
        claimed_at: receipt.committed_at,
        released_at: None,
    })
}

/// The receipt in the board's answer `m` to a write `what`, not checked yet:
/// `Ok(None)` when the board refused or the answer is not a tool result.
fn answered(m: &Value, what: &str) -> Result<Option<Receipt>, String> {
    let Some(result) = m.get("result").filter(|r| !r.is_null()) else {
        return Ok(None);
    };
    let Ok(result) = serde_json::from_value::<rmcp::model::CallToolResult>(result.clone()) else {
        return Ok(None);
    };
    match crate::api::interpret(result) {
        Err(ApiError::Refused(_)) => Ok(None),
        answer => answer
            .and_then(|body| Receipt::from_value(&body))
            .map(Some)
            .map_err(|e| format!("the {what} answer: {e}")),
    }
}

/// Check that `receipt` is signed by `board_key` for `board` (spec 8.3) and
/// names the write `what` that `agent` sent with `message_id`. Returns the
/// receipt's JSON.
fn verified(
    receipt: &Receipt,
    what: &str,
    agent: &str,
    message_id: &str,
    board: &str,
    board_key: &str,
) -> Result<Value, String> {
    let value = jcs::parse_plain(receipt.text.as_bytes())
        .map_err(|e| format!("the {what} receipt is not plain JSON: {e:?}"))?;
    verify_receipt(&value, board_key, board)
        .map_err(|e| format!("the {what} receipt does not verify: {e}"))?;
    let body: Value =
        serde_json::from_str(&receipt.text).map_err(|e| format!("the {what} receipt: {e}"))?;
    if body["sender"].as_str() != Some(agent) || body["message_id"].as_str() != Some(message_id) {
        return Err(format!(
            "the {what} receipt names another sender or message"
        ));
    }
    Ok(body)
}

/// A call of one of the board's write tools (`send`, `claim`, `heartbeat`,
/// `transition`, `link`) seen in a session's MCP traffic, for the receipts
/// seen before and the event log.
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
    each(v, |m| {
        let (id, tool, args) = tool_call(m)?;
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
                let envelope = sent_envelope(args)?;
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
    })
}

/// Read the board's answer `m` to `call`, made by `agent` on `board` in
/// `session`: the `sent` event and the receipt when the board committed the
/// write with a receipt that checks out ([`verified`]), `Ok(None)` when it
/// refused. Whether the receipt agrees with those seen before is the
/// caller's to check ([`crate::receipts::check_own`]).
pub fn written(
    m: &Value,
    call: &WriteCall,
    agent: &str,
    board: &str,
    board_key: &str,
    session: &str,
) -> Result<Option<(crate::events::Event, Receipt)>, String> {
    if call.board != board {
        return Ok(None);
    }
    let Some(receipt) = answered(m, "write")? else {
        return Ok(None);
    };
    verified(&receipt, "write", agent, &call.message_id, board, board_key)?;
    let mut event = crate::events::Event::sent(board, agent, &call.kind, &receipt)
        .in_session(session)
        .to(call.recipient.clone());
    if event.card.is_none() {
        event.card = call.card.clone();
    }
    Ok(Some((event, receipt)))
}
