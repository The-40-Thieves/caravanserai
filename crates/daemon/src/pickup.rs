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

use crate::api::{ApiError, BoardApi, InboxItem, Receipt};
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

/// Claim a card and record the pickup. Returns the receipt and the pickup.
pub async fn claim(
    store: &Store,
    api: &dyn BoardApi,
    c: &Claim,
) -> Result<(Receipt, Pickup), ClaimError> {
    let id = message_id();
    let receipt = api
        .claim(&id, &c.card, c.generation, c.lease_ms)
        .await
        .map_err(ClaimError::Api)?;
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
    let p = pickup.clone();
    store
        .call(move |s| s.record_pickup(&p))
        .await
        .map_err(ClaimError::Store)?;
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
