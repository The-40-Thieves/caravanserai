//! Checking the receipts the daemon receives (threat model F-10).
//!
//! Every inbox item carries the receipt the board signed when it committed
//! the delivery (spec/v1.md section 8). The daemon sees only its own
//! agents' deliveries, a sparse view of the chain, so it runs the checks of
//! section 8.5 that fit one:
//!
//! * **signature**: the receipt's `key` is the ticket's board key, `v` is 1,
//!   `board` is this board, and `sig` verifies strictly (checks 1, 2, 6).
//! * **envelope**: `envelope` is H of the delivered envelope (check 7).
//! * **first**: a receipt with `seq` 1 has the all-zero `prev` (check 3).
//! * **seq**: within one agent's inbox, `seq` rises with `dseq`. The board
//!   makes one delivery per agent per commit, in commit order, so a `seq`
//!   that does not rise was reused or replayed (check 4).
//! * **prev**: `prev` is H of the receipt at `seq - 1` when the daemon has
//!   seen that one, from any of its agents. Across a gap it is not checked
//!   (check 5).
//! * **fork**: two receipts with the same `seq` and different bodies prove
//!   the board key signed two histories (section 12.4). The daemon keeps
//!   the hash of each receipt it has seen, for the last [`KEPT`] `seq`s per
//!   board, to notice one.
//!
//! The per-receipt checks are [`read`]; the ones against what was seen
//! before run in [`crate::store::Store::check_receipts`], in one
//! transaction. A failed check stops the board: the daemon cannot tell
//! which of its homes or keys to trust any more. These checks catch forged
//! and forked receipts, not dropped ones: a home can still leave out the
//! newest receipts, which only co-signing (THE-1925) bounds.

use caravanserai_core::federation::verify_receipt;
use caravanserai_core::{hash, jcs};

use crate::api::InboxItem;
use crate::federation::from_json;

/// How many of the newest `seq`s per board keep their receipt hash.
pub const KEPT: i64 = 100_000;

/// Which check failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Check {
    Signature,
    Envelope,
    First,
    Seq,
    Prev,
    Fork,
}

impl Check {
    pub fn as_str(self) -> &'static str {
        match self {
            Check::Signature => "signature",
            Check::Envelope => "envelope",
            Check::First => "first",
            Check::Seq => "seq",
            Check::Prev => "prev",
            Check::Fork => "fork",
        }
    }
}

/// A receipt that failed a check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bad {
    pub check: Check,
    /// The delivery that carried it.
    pub dseq: i64,
    pub reason: String,
}

impl std::fmt::Display for Bad {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "receipt check {} failed at dseq {}: {}",
            self.check.as_str(),
            self.dseq,
            self.reason
        )
    }
}

/// What the later checks need from a receipt that passed [`read`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seen {
    pub dseq: i64,
    pub seq: i64,
    /// The receipt hash: H of the receipt without `sig` (section 8.2).
    pub hash: String,
    pub prev: String,
}

fn zero() -> String {
    format!("sha256:{}", "0".repeat(64))
}

/// The checks that need only the receipt, its envelope and the board key.
pub fn read(item: &InboxItem, board: &str, board_key: &str) -> Result<Seen, Bad> {
    let bad = |check, reason: String| Bad {
        check,
        dseq: item.dseq,
        reason,
    };
    let receipt = from_json(&item.receipt)
        .ok_or_else(|| bad(Check::Signature, "the receipt is not plain JSON".into()))?;
    verify_receipt(&receipt, board_key, board).map_err(|e| bad(Check::Signature, e))?;
    let jcs::Value::Object(members) = &receipt else {
        return Err(bad(Check::Signature, "the receipt is not an object".into()));
    };
    let member = |name: &str| members.iter().find(|(k, _)| k == name).map(|(_, v)| v);
    let text = |name: &str| match member(name) {
        Some(jcs::Value::String(s)) => Some(s.clone()),
        _ => None,
    };
    let seq = item.receipt["seq"]
        .as_i64()
        .filter(|s| *s >= 1)
        .ok_or_else(|| bad(Check::Seq, "seq is not a positive integer".into()))?;
    let prev = text("prev").ok_or_else(|| bad(Check::Prev, "prev is missing".into()))?;
    let envelope = from_json(&item.envelope)
        .ok_or_else(|| bad(Check::Envelope, "the envelope is not plain JSON".into()))?;
    if text("envelope").as_deref() != Some(hash(&envelope).as_str()) {
        return Err(bad(
            Check::Envelope,
            "envelope is not the hash of the delivered envelope".into(),
        ));
    }
    if seq == 1 && prev != zero() {
        return Err(bad(
            Check::First,
            "seq 1 does not have the zero prev".into(),
        ));
    }
    let body = jcs::Value::Object(
        members
            .iter()
            .filter(|(k, _)| k != "sig")
            .cloned()
            .collect(),
    );
    Ok(Seen {
        dseq: item.dseq,
        seq,
        hash: hash(&body),
        prev,
    })
}
