//! Claims and the pickup record: which session picked up which card.
//!
//! [`claim`] calls the board's `claim` tool and, when the board commits it,
//! records a [`Pickup`] with the lease epoch and `seq` from the receipt.
//! [`Store::release`], [`Store::pickups_for_card`] and
//! [`Store::pickups_for_session`] read and end pickups. This table is the
//! join key agent-graph reads (THE-1936).

use crate::api::{ApiError, BoardApi, Receipt};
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
