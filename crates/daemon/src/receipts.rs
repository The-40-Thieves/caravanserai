//! Checking the receipts the daemon receives (threat model F-10).
//!
//! Every inbox item carries the receipt the board signed when it committed
//! the delivery (spec/v1.md section 8). The daemon sees only its own
//! agents' deliveries, a sparse view of the chain, so it runs the checks of
//! section 8.5 that fit one:
//!
//! * **order**: within a page, `dseq` rises from item to item. The board
//!   serves an inbox in `dseq` order (section 9.2).
//! * **signature**: the receipt's `key` is the ticket's board key, `v` is 1,
//!   `board` is this board, and `sig` verifies strictly (checks 1, 2, 6).
//! * **shape**: the receipt has exactly the members of section 8.1.
//! * **envelope**: `envelope` is H of the delivered envelope (check 7).
//! * **delivery**: the receipt's `sender`, `message_id` and `card` are the
//!   envelope's, and the board could have delivered that envelope to this
//!   agent (section 9.1).
//! * **first**: a receipt with `seq` 1 has the all-zero `prev` (check 3).
//! * **seq**: within one agent's inbox, `seq` rises with `dseq`. The board
//!   makes one delivery per agent per commit, in commit order, so a `seq`
//!   that does not rise was reused or replayed (check 4). A `dseq` read
//!   before comes back with the same `seq` or not at all: a board restored
//!   from a backup counts its new deliveries from an older `dseq`.
//! * **prev**: `prev` is H of the receipt at `seq - 1` when the daemon has
//!   seen that one, from any of its agents. Across a gap it is not checked
//!   (check 5).
//! * **fork**: two receipts with the same `seq` and different bodies prove
//!   the board key signed two histories (section 12.4). The daemon keeps
//!   the hashes of the [`KEPT`] newest receipts it has seen per board, to
//!   notice one.
//!
//! The checks on one page alone are [`read_page`]; the ones against what was
//! seen before run in [`crate::store::Store::check_receipts_from`], in one
//! transaction. The receipt of a write the daemon made itself has no
//! delivery: [`own`] reads it, and
//! [`crate::store::Store::check_own_receipt`] remembers it with the others,
//! so an inbox receipt that contradicts it is a fork too. A failed check on
//! a page stops the board: the daemon cannot tell
//! which of its homes or keys to trust any more. These checks catch forged
//! and forked receipts, not dropped ones: a home can still leave out the
//! newest receipts, and no check here notices (spec section 8.5).

use caravanserai_core::federation::verify_receipt;
use caravanserai_core::{BOARD, Kind, hash, is_agent_id, is_board_id, is_id, jcs};
use jcs::Value;

use crate::api::{InboxItem, InboxPage};
use crate::federation::from_json;
use crate::store::{Store, StoreError};

/// How many receipts per board keep their hash at least: the newest ones seen,
/// by `seq`, however far apart they are. Older ones are dropped now and then.
pub const KEPT: i64 = 100_000;

/// Which check failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Check {
    Order,
    Signature,
    Shape,
    Envelope,
    Delivery,
    First,
    Seq,
    Prev,
    Fork,
}

impl Check {
    pub fn as_str(self) -> &'static str {
        match self {
            Check::Order => "order",
            Check::Signature => "signature",
            Check::Shape => "shape",
            Check::Envelope => "envelope",
            Check::Delivery => "delivery",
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
    /// The delivery that carried it, or 0 for the receipt of the daemon's
    /// own write.
    pub dseq: i64,
    pub reason: String,
}

impl std::fmt::Display for Bad {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "receipt check {} failed", self.check.as_str())?;
        if self.dseq != 0 {
            write!(f, " at dseq {}", self.dseq)?;
        }
        write!(f, ": {}", self.reason)
    }
}

/// What the later checks need from a receipt that passed the ones here.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seen {
    /// The delivery that carried it, or 0 for the receipt of the daemon's
    /// own write: a `dseq` starts at 1.
    pub dseq: i64,
    pub seq: i64,
    /// The receipt hash: H of the receipt without `sig` (section 8.2).
    pub hash: String,
    pub prev: String,
}

fn zero() -> String {
    format!("sha256:{}", "0".repeat(64))
}

fn get<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.iter().find(|(k, _)| k == name).map(|(_, v)| v),
        _ => None,
    }
}

fn text<'a>(v: &'a Value, name: &str) -> Option<&'a str> {
    match get(v, name) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

/// A member that is an integer of at least `min`.
fn int(v: &Value, name: &str, min: i64) -> Option<i64> {
    match get(v, name) {
        Some(Value::Number(x)) if x.fract() == 0.0 && x.abs() <= jcs::MAX_SAFE_INTEGER => {
            Some(*x as i64).filter(|i| *i >= min)
        }
        _ => None,
    }
}

fn is_hash(s: &str) -> bool {
    s.strip_prefix("sha256:")
        .is_some_and(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Whether `v` has these members and no others but `optional`.
fn members(v: &Value, required: &[&str], optional: Option<&str>) -> bool {
    let Value::Object(m) = v else { return false };
    required.iter().all(|r| get(v, r).is_some())
        && m.iter()
            .all(|(k, _)| required.contains(&k.as_str()) || Some(k.as_str()) == optional)
}

/// Read a receipt: its signature, then its shape (`v`, `board`, `key` and
/// `sig` are checked with the signature), then the `prev` of `seq` 1.
fn receipt(r: &Value, dseq: i64, board: &str, board_key: &str) -> Result<Seen, Bad> {
    let bad = |check, reason: &str| Bad {
        check,
        dseq,
        reason: reason.into(),
    };
    verify_receipt(r, board_key, board).map_err(|e| bad(Check::Signature, &e))?;
    let shape = |what: &str| bad(Check::Shape, &format!("{what} is not valid"));
    const MEMBERS: [&str; 10] = [
        "v",
        "board",
        "seq",
        "sender",
        "message_id",
        "envelope",
        "prev",
        "committed_at",
        "key",
        "sig",
    ];
    if !members(r, &MEMBERS, Some("card")) {
        return Err(bad(Check::Shape, "it lacks a member or has an unknown one"));
    }
    let seq = int(r, "seq", 1).ok_or_else(|| shape("seq"))?;
    text(r, "sender")
        .filter(|s| *s == BOARD || is_agent_id(s))
        .ok_or_else(|| shape("sender"))?;
    text(r, "message_id")
        .filter(|m| is_id(m))
        .ok_or_else(|| shape("message_id"))?;
    text(r, "envelope")
        .filter(|h| is_hash(h))
        .ok_or_else(|| shape("envelope"))?;
    let prev = text(r, "prev")
        .filter(|h| is_hash(h))
        .ok_or_else(|| shape("prev"))?;
    int(r, "committed_at", 0).ok_or_else(|| shape("committed_at"))?;
    if let Some(card) = get(r, "card")
        && !(members(card, &["id", "generation", "lease_epoch"], None)
            && text(card, "id").is_some_and(is_id)
            && int(card, "generation", 1).is_some()
            && int(card, "lease_epoch", 0).is_some())
    {
        return Err(shape("card"));
    }
    if seq == 1 && prev != zero() {
        return Err(bad(Check::First, "seq 1 does not have the zero prev"));
    }
    let body = match r {
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect()),
        other => other.clone(),
    };
    Ok(Seen {
        dseq,
        seq,
        hash: hash(&body),
        prev: prev.to_owned(),
    })
}

/// Check that `receipt` is for `envelope`, and that the board could have
/// delivered it to `agent`. The rules are section 9.1's:
///
/// * an agent kind goes to its `recipient`, and its receipt names no card;
/// * a card kind goes to `@board` and is delivered to the card's owner,
///   reviewer and holder, before and after the write, but never to its
///   sender. The envelope says who they are only for `card.create`, so for
///   the others any agent but the sender may be one;
/// * `card.heartbeat` and `board.move` are never delivered.
fn delivery(envelope: &Value, receipt: &Value, board: &str, agent: &str) -> Result<(), String> {
    if text(envelope, "board") != Some(board) {
        return Err("the envelope is for another board".into());
    }
    for member in ["sender", "message_id"] {
        if text(envelope, member) != text(receipt, member) {
            return Err(format!("the receipt names another {member}"));
        }
    }
    let kind = text(envelope, "kind")
        .and_then(Kind::parse)
        .filter(|k| !matches!(k, Kind::Heartbeat | Kind::Move))
        .ok_or("the board delivers no envelope of this kind")?;
    let sender = text(envelope, "sender").unwrap_or_default();
    if kind.is_board() != (sender == BOARD) {
        return Err(format!("its sender cannot send a {}", kind.as_str()));
    }
    if kind.is_agent() {
        if text(envelope, "recipient") != Some(agent) {
            return Err("the envelope is addressed to another agent".into());
        }
        if get(receipt, "card").is_some() {
            return Err(format!("the receipt of a {} names a card", kind.as_str()));
        }
        return Ok(());
    }
    if text(envelope, "recipient") != Some(BOARD) {
        return Err(format!("a {} is not addressed to @board", kind.as_str()));
    }
    if sender == agent {
        return Err("the board does not deliver an agent's own card write to it".into());
    }
    let card = |v| get(v, "card").and_then(|c| text(c, "id"));
    if card(envelope).is_none() || card(envelope) != card(receipt) {
        return Err("the receipt names another card".into());
    }
    if kind == Kind::Create {
        let party = |role| get(envelope, "payload").and_then(|p| text(p, role)) == Some(agent);
        if !party("owner") && !party("reviewer") {
            return Err("the card was created for other agents".into());
        }
    }
    Ok(())
}

/// The checks on one inbox page of `agent` that need nothing seen before.
pub fn read_page(
    items: &[InboxItem],
    board: &str,
    board_key: &str,
    agent: &str,
) -> Result<Vec<Seen>, Bad> {
    let mut last = 0;
    let mut seen = Vec::with_capacity(items.len());
    for item in items {
        let bad = |check, reason: String| Bad {
            check,
            dseq: item.dseq,
            reason,
        };
        if item.dseq <= last {
            return Err(bad(
                Check::Order,
                format!("it does not come after dseq {last}, listed before it"),
            ));
        }
        last = item.dseq;
        let r = from_json(&item.receipt)
            .ok_or_else(|| bad(Check::Signature, "the receipt is not plain JSON".into()))?;
        let read = receipt(&r, item.dseq, board, board_key)?;
        let envelope = from_json(&item.envelope)
            .ok_or_else(|| bad(Check::Envelope, "the envelope is not plain JSON".into()))?;
        if text(&r, "envelope") != Some(hash(&envelope).as_str()) {
            return Err(bad(
                Check::Envelope,
                "envelope is not the hash of the delivered envelope".into(),
            ));
        }
        delivery(&envelope, &r, board, agent).map_err(|e| bad(Check::Delivery, e))?;
        seen.push(read);
    }
    Ok(seen)
}

/// Read the receipt (`text`, JSON) of a write the daemon made itself. That
/// it is for that write is the caller's to check ([`crate::pickup`]).
pub fn own(text: &str, board: &str, board_key: &str) -> Result<Seen, Bad> {
    let r = jcs::parse_plain(text.as_bytes()).map_err(|_| Bad {
        check: Check::Signature,
        dseq: 0,
        reason: "the receipt is not plain JSON".into(),
    })?;
    receipt(&r, 0, board, board_key)
}

/// How far `agent`'s deliveries are known ([`Store::checked`]). Read it before
/// a page is asked for: what is read through this machine while the page is on
/// its way says nothing about it.
pub async fn noted(
    store: &Store,
    board: &str,
    agent: &str,
) -> Result<Option<(String, i64)>, StoreError> {
    let (board, agent) = (board.to_owned(), agent.to_owned());
    store.call(move |s| s.checked(&board, &agent)).await
}

/// Every check on `page`, an `inbox` answer to `agent` as the home gave it,
/// before the agent gets it: the members and epoch the schema asks for,
/// [`read_page`], then the ones against what `store` has seen, with what
/// [`noted`] gave before the page was asked for. Returns the page as read.
pub async fn check_page(
    page: &serde_json::Value,
    store: Option<&Store>,
    noted: Option<(String, i64)>,
    board: &str,
    board_key: &str,
    agent: &str,
) -> Result<InboxPage, String> {
    let page = InboxPage::from_value(page.clone())?;
    // As for the daemon's own reads: no home gets to put free text there.
    if !is_board_id(&page.epoch) {
        return Err("the delivery epoch is not a ULID".into());
    }
    let seen = read_page(&page.items, board, board_key, agent).map_err(|e| e.to_string())?;
    let Some(store) = store else {
        return Ok(page);
    };
    let (board, agent, epoch) = (board.to_owned(), agent.to_owned(), page.epoch.clone());
    store
        .call(move |s| s.check_receipts_from(&board, &agent, &epoch, noted.as_ref(), &seen))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(page)
}

/// Check the receipt (`text`, JSON) of a write made on this machine, as
/// [`own`] and against the receipts `store` has seen, and remember it with
/// them.
pub async fn check_own(
    store: &Store,
    text: &str,
    board: &str,
    board_key: &str,
) -> Result<Result<(), Bad>, StoreError> {
    let seen = match own(text, board, board_key) {
        Ok(seen) => seen,
        Err(bad) => return Ok(Err(bad)),
    };
    let board = board.to_owned();
    store
        .call(move |s| s.check_own_receipt(&board, &seen))
        .await
}
