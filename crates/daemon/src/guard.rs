//! The git pre-push fencing guard (THE-1928, threat model T3).
//!
//! The board fences its own writes with `lease_epoch` (spec/v1.md 6.2), but
//! a git push never reaches the board, so a holder whose lease passed or
//! was reclaimed could still push. The guard is a pre-push hook that closes
//! that gap for branches tied to a card.
//!
//! A branch is tied to a card by git config: `branch.<name>.caravanserai-card`
//! names the card, and `branch.<name>.caravanserai-board` (or the repo-wide
//! `caravanserai.board`) the board. For each such card the guard:
//!
//! 1. finds the daemon's newest pickup of the card ([`crate::pickup::claim`]
//!    records one with the lease epoch the claim got), and refuses if there
//!    is none, it was released, or it is by another agent than the one
//!    pushing ([`pusher`], [`held_pickup`]);
//! 2. sends a `card.heartbeat` at that epoch, as the agent that claimed it.
//!    The home accepts a heartbeat only from the current holder at the
//!    current epoch, with expiry checked first (6.2), so a committed
//!    heartbeat is the board saying, in board order and on the board's
//!    clock, that the lease is still held. It also renews the lease, which
//!    a holder does anyway;
//! 3. checks the receipt: signed by the ticket's board key for this board
//!    (8.3), for exactly the heartbeat the guard sent (its envelope hash),
//!    naming the card at the pickup's epoch, and in agreement with the
//!    receipts seen before, which it then joins
//!    ([`crate::receipts::check_own`]).
//!
//! Any refusal, and any failure to reach the home or read its answer,
//! refuses the push: the guard fails closed (design 0001 D5). Branches with
//! no card pass unless the hook asks for every branch to have one. An
//! update is checked against the remote branch it writes (whatever the
//! source, `HEAD` or a tag included) and against the local branch pushed,
//! which for `HEAD` is the one checked out. Updates of tags and other refs
//! from no bound branch pass.
//!
//! The guard checks the lease once, just before the push. A lease that
//! passes during the push itself is not caught; git has no later hook.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use caravanserai_core::federation::verify_receipt;
use caravanserai_core::{hash, jcs};
use serde_json::{Value, json};

use crate::api::{ApiError, BoardApi, Receipt};
use crate::federation::from_json;
use crate::store::{Pickup, Store};

/// The shortest wait between two tries of a rate-limited check.
pub const MIN_RETRY: Duration = Duration::from_millis(100);

/// The lease a heartbeat with no `lease_ms` renews to (spec 6.4).
pub const DEFAULT_LEASE_MS: u64 = 300_000;

/// How long a lease confirmed by a heartbeat sent at `sent` stays held, at
/// the least: the home set its expiry to its own now + `lease_ms`, and its
/// now was no earlier than `sent`.
pub fn held_until(sent: Instant, lease_ms: Option<u64>) -> Instant {
    sent + Duration::from_millis(lease_ms.unwrap_or(DEFAULT_LEASE_MS))
}

/// The confirmed cards whose leases may have passed by `now`. A push that
/// checks several cards in turn can wait on a later one's rate limit for
/// longer than an earlier one's lease, so every confirmation must still
/// hold when the last one is done.
pub fn lapsed(confirmed: &[(Binding, Instant)], now: Instant) -> Vec<&Binding> {
    confirmed
        .iter()
        .filter(|(_, until)| now >= *until)
        .map(|(b, _)| b)
        .collect()
}

/// One line of the pre-push hook's standard input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Update {
    pub local_ref: String,
    pub local_sha: String,
    pub remote_ref: String,
    pub remote_sha: String,
}

impl Update {
    /// The update deletes the remote ref: the local object is all zeros.
    pub fn is_delete(&self) -> bool {
        !self.local_sha.is_empty() && self.local_sha.bytes().all(|b| b == b'0')
    }

    /// The remote branch the update writes or deletes. `None` when the
    /// remote ref is not under `refs/heads/` (tags, notes).
    pub fn target(&self) -> Option<&str> {
        branch_name(&self.remote_ref)
    }

    /// The update pushes `HEAD`, which git gives as written: the branch it
    /// stands for has to be asked for ([`Bindings::head`]).
    pub fn is_head(&self) -> bool {
        !self.is_delete() && matches!(self.local_ref.as_str(), "HEAD" | "@")
    }

    /// The branches whose bindings apply: the remote branch updated, and the
    /// local branch pushed when the source names one. git gives the source
    /// as it was written (`HEAD`, a tag, a revision), so the target is what
    /// decides; a bound local branch pushed elsewhere is checked as well,
    /// and [`plan`] adds the current branch for `HEAD`.
    pub fn branches(&self) -> Vec<&str> {
        let mut names: Vec<&str> = self.target().into_iter().collect();
        if !self.is_delete()
            && let Some(local) = branch_name(&self.local_ref)
            && !names.contains(&local)
        {
            names.push(local);
        }
        names
    }
}

fn branch_name(r: &str) -> Option<&str> {
    r.strip_prefix("refs/heads/").filter(|b| !b.is_empty())
}
/// Read the hook's standard input: one `<local ref> <local sha> <remote
/// ref> <remote sha>` line per ref to update.
pub fn parse_updates(stdin: &str) -> Result<Vec<Update>, String> {
    stdin
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let parts: Vec<&str> = l.split_whitespace().collect();
            match parts.as_slice() {
                [lr, ls, rr, rs] => Ok(Update {
                    local_ref: (*lr).into(),
                    local_sha: (*ls).into(),
                    remote_ref: (*rr).into(),
                    remote_sha: (*rs).into(),
                }),
                _ => Err(format!("cannot read the pre-push line {l:?}")),
            }
        })
        .collect()
}

/// A card a branch is tied to.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Binding {
    pub board: String,
    pub card: String,
}

/// Where branch bindings come from: git config, or a fake in tests.
pub trait Bindings {
    /// The card `branch` is tied to, or `None` when it has none. An error
    /// when the binding cannot be read or is incomplete.
    fn binding(&self, branch: &str) -> Result<Option<Binding>, String>;

    /// The branch checked out now, or `None` when `HEAD` is detached.
    fn head(&self) -> Result<Option<String>, String>;
}

/// The variable that names the agent in every process a wake starts.
pub const AGENT_ENV: &str = "CARAVANSERAI_AGENT";

/// The git config key that names the agent working in a repository, beside
/// `caravanserai.board`.
pub const AGENT_CONFIG: &str = "caravanserai.agent";

/// The agent pushing, when something names it: the hook's `--agent` option,
/// then [`AGENT_ENV`], then [`AGENT_CONFIG`], read by `config`. An empty
/// name counts as none.
pub fn pusher(
    option: Option<String>,
    env: Option<String>,
    config: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<String>, String> {
    let named = |a: Option<String>| a.map(|a| a.trim().to_owned()).filter(|a| !a.is_empty());
    match named(option).or_else(|| named(env)) {
        Some(agent) => Ok(Some(agent)),
        None => Ok(named(config()?)),
    }
}

/// The cards to check for a push, each once, in order. With `require`, an
/// update of a remote branch where neither it nor the local branch pushed
/// has a card refuses the push.
pub fn plan(
    updates: &[Update],
    bindings: &dyn Bindings,
    require: bool,
) -> Result<Vec<Binding>, String> {
    let mut cards: Vec<Binding> = Vec::new();
    for u in updates {
        let mut bound = false;
        let head = if u.is_head() { bindings.head()? } else { None };
        for branch in u.branches().into_iter().chain(head.as_deref()) {
            if let Some(b) = bindings.binding(branch)? {
                bound = true;
                if !cards.contains(&b) {
                    cards.push(b);
                }
            }
        }
        if require
            && !bound
            && let Some(target) = u.target()
        {
            return Err(format!(
                "branch {target} is not tied to a card; set branch.{target}.caravanserai-card"
            ));
        }
    }
    cards.sort();
    Ok(cards)
}

/// The pickup whose lease the push depends on: the newest of the card, if
/// it has not been released and is by `agent`, the one pushing. An earlier
/// holder may still be running here, and its push must not pass on the
/// lease of the agent that claimed the card after it. When nothing names
/// the agent, only a card that one agent alone held on this machine passes.
pub fn held_pickup(store: &Store, b: &Binding, agent: Option<&str>) -> Result<Pickup, String> {
    let pickups = store
        .pickups_for_card(&b.board, &b.card)
        .map_err(|e| e.to_string())?;
    let holders: BTreeSet<String> = pickups.iter().map(|p| p.agent.clone()).collect();
    let newest = pickups.into_iter().max_by_key(|p| p.seq).ok_or_else(|| {
        format!(
            "card {} on board {} was never claimed through this daemon",
            b.card, b.board
        )
    })?;
    match agent {
        Some(agent) if agent != newest.agent => {
            return Err(format!(
                "the newest claim of card {} on board {} is by {}, not {agent}, which is pushing",
                b.card, b.board, newest.agent
            ));
        }
        None if holders.len() > 1 => {
            let holders: Vec<String> = holders.into_iter().collect();
            return Err(format!(
                "several agents held card {} on board {} on this machine ({}), so the one pushing must be named: give pre-push --agent, set {AGENT_ENV}, or run git config {AGENT_CONFIG} <agent>",
                b.card,
                b.board,
                holders.join(", ")
            ));
        }
        _ => {}
    }
    if newest.released_at.is_some() {
        return Err(format!(
            "the pickup of card {} at lease epoch {} was released",
            newest.card, newest.lease_epoch
        ));
    }
    Ok(newest)
}

/// Ask the home whether `pickup` still holds its lease: send a heartbeat at
/// the pickup's epoch and check the receipt against `board_key`.
///
/// Admission policy refuses a heartbeat that comes too soon after the last
/// renewal with `rate_limited` (by default within a tenth of the lease), so
/// a push right after a claim or heartbeat is told to wait. That refusal
/// says nothing about who holds the lease, so it is never taken as a pass:
/// the guard waits the `retry_after_ms` the home names and asks again while
/// the allowance in `left` lasts, then gives up and refuses. Each wait is
/// taken off `left`, so a check asked again at a new home, after a move,
/// goes on with what the old one left.
///
/// The `ApiError` is returned as is, so the caller can follow a `moved`
/// refusal; every other error refuses the push.
pub async fn confirm(
    api: &dyn BoardApi,
    board_key: &str,
    pickup: &Pickup,
    lease_ms: Option<u64>,
    left: &Cell<Duration>,
) -> Result<Receipt, ApiError> {
    confirm_as("pre-push", api, board_key, pickup, lease_ms, left).await
}

/// [`confirm`] with heartbeats whose message IDs start with `who`, which
/// asks.
pub(crate) async fn confirm_as(
    who: &str,
    api: &dyn BoardApi,
    board_key: &str,
    pickup: &Pickup,
    lease_ms: Option<u64>,
    left: &Cell<Duration>,
) -> Result<Receipt, ApiError> {
    loop {
        let message_id = format!("{who}.{}", ulid::Ulid::new());
        match api
            .heartbeat(&message_id, &pickup.card, pickup.lease_epoch, lease_ms)
            .await
        {
            Ok(receipt) => {
                check_receipt(&receipt, board_key, pickup, &message_id, lease_ms)
                    .map_err(ApiError::Protocol)?;
                return Ok(receipt);
            }
            Err(ApiError::Refused(r)) if r.code == "rate_limited" => {
                let after = r
                    .details
                    .as_ref()
                    .and_then(|d| d.get("retry_after_ms"))
                    .and_then(serde_json::Value::as_u64)
                    // Never retry sooner than MIN_RETRY, so a home that
                    // keeps saying 0 ms still uses up the allowance.
                    .map(|ms| Duration::from_millis(ms).max(MIN_RETRY));
                let rest = after.and_then(|after| left.get().checked_sub(after));
                match (after, rest) {
                    (Some(after), Some(rest)) => {
                        left.set(rest);
                        tokio::time::sleep(after).await;
                    }
                    _ => return Err(ApiError::Refused(r)),
                }
            }
            Err(e) => return Err(e),
        }
    }
}
/// The stored envelope the `heartbeat` tool builds (spec section 11), with
/// `sender` filled in as the board does (section 4).
pub fn heartbeat_envelope(pickup: &Pickup, message_id: &str, lease_ms: Option<u64>) -> Value {
    let payload = match lease_ms {
        Some(l) => json!({ "lease_ms": l }),
        None => json!({}),
    };
    json!({
        "v": 1, "board": pickup.board, "message_id": message_id,
        "sender": pickup.agent, "recipient": "@board", "kind": "card.heartbeat",
        "card": { "id": pickup.card, "lease_epoch": pickup.lease_epoch },
        "payload": payload
    })
}

/// The receipt is the board's for exactly this heartbeat.
fn check_receipt(
    receipt: &Receipt,
    board_key: &str,
    pickup: &Pickup,
    message_id: &str,
    lease_ms: Option<u64>,
) -> Result<(), String> {
    let value = jcs::parse_plain(receipt.text.as_bytes())
        .map_err(|e| format!("the heartbeat receipt is not plain JSON: {e:?}"))?;
    verify_receipt(&value, board_key, &pickup.board)
        .map_err(|e| format!("the heartbeat receipt does not verify: {e}"))?;
    let json: Value =
        serde_json::from_str(&receipt.text).map_err(|e| format!("the heartbeat receipt: {e}"))?;
    let envelope = from_json(&heartbeat_envelope(pickup, message_id, lease_ms))
        .ok_or("the heartbeat envelope is not plain JSON")?;
    if json["envelope"].as_str() != Some(hash(&envelope).as_str()) {
        return Err("the heartbeat receipt is not for the heartbeat that was sent".into());
    }
    if json["sender"].as_str() != Some(pickup.agent.as_str())
        || json["message_id"].as_str() != Some(message_id)
    {
        return Err("the heartbeat receipt names another sender or message".into());
    }
    match &receipt.card {
        Some(c) if c.id == pickup.card && c.lease_epoch == pickup.lease_epoch => Ok(()),
        _ => Err(format!(
            "the heartbeat receipt does not name card {} at lease epoch {}",
            pickup.card, pickup.lease_epoch
        )),
    }
}

/// Why a push was refused, in words for the person or agent pushing.
pub fn refusal(b: &Binding, e: &ApiError) -> String {
    let what = format!("card {} on board {}", b.card, b.board);
    match e {
        ApiError::Refused(r) => match r.code.as_str() {
            "stale_lease" | "not_holder" => {
                format!("the lease on {what} is no longer held ({r})")
            }
            "rate_limited" => format!(
                "the home kept rate-limiting the lease check for {what}; push again shortly ({r})"
            ),
            _ => format!("the home refused the lease check for {what} ({r})"),
        },
        ApiError::Transport(t) => {
            format!(
                "cannot reach the home to check the lease on {what}, so the push is refused ({t})"
            )
        }
        other => format!("cannot confirm the lease on {what} ({other})"),
    }
}

/// Bindings read with `git` in the current directory.
pub struct GitBindings;

impl GitBindings {
    /// The agent this repository's config names, if it does.
    pub fn agent() -> Result<Option<String>, String> {
        Self::get(AGENT_CONFIG)
    }

    fn get(key: &str) -> Result<Option<String>, String> {
        let out = std::process::Command::new("git")
            .args(["config", "--get", key])
            .output()
            .map_err(|e| format!("cannot run git config: {e}"))?;
        match out.status.code() {
            Some(0) => Ok(Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())),
            // Exit 1: the key is not set.
            Some(1) => Ok(None),
            _ => Err(format!(
                "git config --get {key} failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )),
        }
    }
}

impl Bindings for GitBindings {
    fn head(&self) -> Result<Option<String>, String> {
        let out = std::process::Command::new("git")
            .args(["symbolic-ref", "--quiet", "HEAD"])
            .output()
            .map_err(|e| format!("cannot run git symbolic-ref: {e}"))?;
        match out.status.code() {
            Some(0) => {
                let name = String::from_utf8_lossy(&out.stdout);
                Ok(branch_name(name.trim()).map(str::to_owned))
            }
            // Exit 1: HEAD is detached.
            Some(1) => Ok(None),
            _ => Err(format!(
                "git symbolic-ref HEAD failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )),
        }
    }

    fn binding(&self, branch: &str) -> Result<Option<Binding>, String> {
        let Some(card) = Self::get(&format!("branch.{branch}.caravanserai-card"))? else {
            return Ok(None);
        };
        let board = match Self::get(&format!("branch.{branch}.caravanserai-board"))? {
            Some(b) => b,
            None => Self::get("caravanserai.board")?.ok_or_else(|| {
                format!(
                    "branch {branch} names card {card} but no board; set branch.{branch}.caravanserai-board or caravanserai.board"
                )
            })?,
        };
        Ok(Some(Binding { board, card }))
    }
}
