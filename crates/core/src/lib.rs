//! The caravanserai board core (THE-1919, THE-1997): spec/v1.md sections 4 to 12, host-independent.
//!
//! It also holds the pure checks a client needs to find a board (section
//! 12.2 tickets, 12.3 home records): see [`Ticket`] and [`choose_home`].
//!
//! The core owns the rules; the host owns I/O. A host gives the core one
//! [`Host`] (SQL, clock and the in-transaction policies of section 14,
//! peer policy among them for federation: see [`federation`])
//! and one [`Signer`] (the board key). The host also owns transactions:
//! every call that writes runs inside one host transaction, committed when
//! the call returns `Ok` and rolled back when it returns `Err`.
//!
//! Two writes in section 7 need their own transactions, so they are separate
//! calls rather than hidden steps:
//!
//! * **Expire first.** [`Board::send`] returns [`Sent::ExpireFirst`] without
//!   writing when the envelope names a card whose lease has passed. The host
//!   commits that transaction (nothing was written), runs [`Board::expire`]
//!   in a new one, then retries the send in a third.
//! * **Cascades.** A commit that moves a card to `failed`, `canceled` or
//!   `rejected` queues its `cancel` dependents in a table. After commit the
//!   host calls [`Board::cascade_next`], one transaction per call, until it
//!   returns [`Cascade::Empty`]. The queue survives a crash, and the bytes
//!   are fixed, so a replay after a crash is absorbed by the duplicate check.

#![forbid(unsafe_code)]

mod card;
mod envelope;
mod error;
pub mod federation;
mod home;
mod json;
mod locate;
mod read;
mod receipt;
mod schema;
mod write;

pub use caravanserai_jcs as jcs;
pub use envelope::{
    BOARD, Envelope, Kind, is_agent_id, is_board_id, is_card_state, is_home_locator, is_id,
    is_key_id, locator_names_board, parse_envelope,
};
pub use error::Refusal;
pub use home::{EXPORT_DOMAIN, HOME_DOMAIN};
pub use json::{Obj, hash, obj};
pub use locate::{HomeChoice, HomeRecord, TICKET_PREFIX, Ticket, choose_home, verify_home_record};
pub use read::{
    Ack, CARD_BYTES, CardList, CardListQuery, CardQuery, CardView, Cards, FullCard, Inbox,
    InboxItem, ListedCard, PartyView, ReadyCard, Whoami, is_card_role, ready_value,
};
pub use receipt::{
    Ed25519Signer, HostSigner, RECEIPT_DOMAIN, Signer, b64url, b64url_decode, verify_chain,
    verify_sig,
};
pub use schema::{MIGRATIONS, Migration, SCHEMA_VERSION, VERSION_KEY, check_statement};
pub use write::{Cascade, Committed, Sent, WakeEvent};

use jcs::Value;

/// The board's only spec version.
pub const VERSION: i64 = 1;

/// A value bound to or read from SQL.
#[derive(Debug, Clone, PartialEq)]
pub enum Sql {
    Null,
    Int(i64),
    Text(String),
}

impl Sql {
    pub fn int(&self) -> Option<i64> {
        match self {
            Sql::Int(n) => Some(*n),
            _ => None,
        }
    }
    pub fn text(&self) -> Option<&str> {
        match self {
            Sql::Text(s) => Some(s),
            _ => None,
        }
    }
}

impl From<i64> for Sql {
    fn from(n: i64) -> Self {
        Sql::Int(n)
    }
}
impl From<&str> for Sql {
    fn from(s: &str) -> Self {
        Sql::Text(s.to_owned())
    }
}
impl From<String> for Sql {
    fn from(s: String) -> Self {
        Sql::Text(s)
    }
}
impl From<Option<&str>> for Sql {
    fn from(s: Option<&str>) -> Self {
        s.map_or(Sql::Null, Sql::from)
    }
}
impl From<Option<i64>> for Sql {
    fn from(n: Option<i64>) -> Self {
        n.map_or(Sql::Null, Sql::Int)
    }
}

/// What the approval gate (section 14) decided.
#[derive(Debug, Clone, PartialEq)]
pub enum Approval {
    Allow,
    /// `limit` names the gate's own limit that refused, if one did. A
    /// decision about the write itself, such as a person's, has none.
    Deny {
        limit: Option<String>,
    },
    Hold {
        approval: String,
    },
}

/// What admission policy (section 7 step 5) sees for one client write: the
/// envelope's own facts, and the board state the threat model's admission
/// limits need (design/0002-threat-model.md section 6). The core gathers it
/// because the core owns the schema; the host decides.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Admission {
    pub board: String,
    pub sender: String,
    pub kind: String,
    pub recipient: String,
    pub card: Option<String>,
    /// Length of the canonical stored envelope, in bytes.
    pub bytes: i64,
    /// For `card.claim` and `card.heartbeat`: the lease asked for, the
    /// default when the payload has none.
    pub lease_ms: Option<i64>,
    /// For agent kinds: deliveries to `recipient` it has not acknowledged.
    pub waiting: Option<i64>,
    /// Canonical bytes of every envelope the board stores.
    pub stored_bytes: i64,
    /// Canonical bytes of the stored envelopes `sender` sent. What the board
    /// writes itself (expiries, cascades, a move) counts toward no sender.
    pub sender_stored_bytes: i64,
    /// For `card.heartbeat` on a held card: when its lease was last set (by
    /// a claim or heartbeat) and that lease's length.
    pub renewed_at: Option<i64>,
    pub held_lease_ms: Option<i64>,
    /// The write lets work in flight finish: a heartbeat, a transition to a
    /// terminal state, or the `result` that closes an open `assign` sent to
    /// the sender. `progress` and `message` replies do not count.
    pub finishing: bool,
}

/// An admission refusal: `rate_limited` with `retry_after_ms`, and the
/// name of the limit that refused when the host gives one.
#[derive(Debug, Clone, PartialEq)]
pub struct Limited {
    pub retry_after_ms: u64,
    pub limit: Option<String>,
}

impl From<u64> for Limited {
    fn from(retry_after_ms: u64) -> Self {
        Limited {
            retry_after_ms,
            limit: None,
        }
    }
}

/// A host failure that is not a refusal (SQL error, broken import). The host
/// MUST roll back the transaction.
#[derive(Debug, Clone, PartialEq)]
pub struct HostError(pub String);

impl std::fmt::Display for HostError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "host error: {}", self.0)
    }
}
impl std::error::Error for HostError {}

/// One row of the edge-kind policy, without its subject: `action` is `send:`
/// and a kind a client may send, `card.notify` or `*`; `resource` is an agent
/// ID, [`BOARD`] or `*`, which means any agent and never [`BOARD`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Edge {
    pub action: String,
    pub resource: String,
}

/// The edges of one agent, as the policy has them.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct EdgeList {
    pub edges: Vec<Edge>,
    /// Whether the agent has no other edge, implied ones apart.
    pub complete: bool,
}

/// Everything the core needs from its host. All calls are synchronous and
/// MUST NOT yield (section 14).
pub trait Host {
    /// Run one SQL statement with positional `?` parameters, returning rows.
    fn sql(&mut self, statement: &str, params: &[Sql]) -> Result<Vec<Vec<Sql>>, HostError>;
    /// Board time, integer milliseconds since the Unix epoch.
    fn now(&mut self) -> i64;
    /// Edge-kind policy: may `sender` perform `action` toward `recipient`?
    /// `action` is a kind or `card.notify`. The core adds implied edges.
    fn edge(&mut self, sender: &str, recipient: &str, action: &str) -> bool;
    /// The edges of `agent`, for `whoami`. They MUST agree with
    /// [`Host::edge`]. The default is a policy that cannot list them.
    fn edges(&mut self, agent: &str) -> Result<EdgeList, HostError> {
        let _ = agent;
        Ok(EdgeList::default())
    }
    /// Admission policy: `Err` to refuse with `rate_limited`.
    fn admit(&mut self, request: &Admission) -> Result<(), Limited>;
    /// Approval gate over the stored envelope.
    fn approve(&mut self, stored: &Value) -> Approval;
    /// Receipt signer (section 14): the 64-byte Ed25519 signature by the
    /// board key over exactly `message`: a domain prefix and the canonical
    /// bytes of a receipt body (section 8.3), a home record (12.3) or a move's
    /// export statement (12.4). Synchronous. Only called for boards
    /// whose signer is a [`HostSigner`], which verifies the result; the
    /// default has no signer and fails the write.
    fn sign(&mut self, message: &[u8]) -> Result<[u8; 64], HostError> {
        let _ = message;
        Err(HostError("host has no receipt signer".to_owned()))
    }
    /// Peer policy (section 14): may machine `machine` (a `key_id`) speak
    /// for `agent` in a `forward` or `query` frame (section 12.5)? Runs
    /// inside the write transaction, so it MUST NOT yield. The default
    /// allows no machine: a host that does not federate refuses forwards.
    fn peer(&mut self, machine: &str, agent: &str) -> bool {
        let _ = (machine, agent);
        false
    }
}

/// Why a call failed: a protocol refusal, or a host failure.
#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    Refused(Refusal),
    Host(HostError),
}

impl From<Refusal> for Error {
    fn from(r: Refusal) -> Self {
        Error::Refused(r)
    }
}
impl From<HostError> for Error {
    fn from(e: HostError) -> Self {
        Error::Host(e)
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Refused(r) => write!(f, "{}: {}", r.code, r.message),
            Error::Host(e) => std::fmt::Display::fmt(e, f),
        }
    }
}
impl std::error::Error for Error {}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// One board, as its home sees it.
pub struct Board<S: Signer> {
    id: String,
    signer: S,
}

impl<S: Signer> Board<S> {
    /// `id` MUST be a `board_id` (section 2). Call [`Board::init`] once per store.
    pub fn new(id: &str, signer: S) -> std::result::Result<Self, Refusal> {
        if !envelope::is_board_id(id) {
            return Err(
                Refusal::new("bad_request", "board id is not a ULID").detail("path", "board")
            );
        }
        Ok(Board {
            id: id.to_owned(),
            signer,
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn signer(&self) -> &S {
        &self.signer
    }

    /// Create the store, or check that it belongs to this board. `nonce` is
    /// 16 random bytes from the shell; it makes the delivery epoch unique
    /// even when a store is rebuilt within the same millisecond.
    ///
    /// It also brings the store to [`SCHEMA_VERSION`]: every migration
    /// above the stored version runs, in order, inside the caller's
    /// transaction. A store at a newer version, or one that belongs to
    /// another board, is refused unchanged.
    pub fn init(&self, host: &mut dyn Host, nonce: &[u8; 16]) -> Result<()> {
        schema::init(host, &self.id, nonce)?;
        // As in `init_with`: count a missing stored-bytes total now.
        write::stored_bytes(host)?;
        Ok(())
    }

    /// [`Board::init`] over another migration list, which must start with
    /// [`MIGRATIONS`]. For tests of the migration runner; hosts call `init`.
    #[doc(hidden)]
    pub fn init_with(
        &self,
        host: &mut dyn Host,
        nonce: &[u8; 16],
        migrations: &[Migration],
    ) -> Result<()> {
        // A list that drops or changes a shipped step would stamp a store at
        // a version whose tables it never made.
        let shipped = MIGRATIONS.len();
        if migrations.len() < shipped
            || migrations
                .iter()
                .zip(MIGRATIONS)
                .any(|(a, b)| a.version != b.version || a.statements != b.statements)
        {
            return Err(HostError(
                "init_with: the migration list must start with MIGRATIONS".to_owned(),
            )
            .into());
        }
        schema::init_with(host, &self.id, nonce, migrations)?;
        // Count a missing stored-bytes total now, in the open's own
        // transaction, so admission never counts it inside a write that
        // it then refuses (and rolls back).
        write::stored_bytes(host)?;
        Ok(())
    }
}

// The integration tests' host, for unit tests that reach private functions.
#[cfg(test)]
extern crate self as caravanserai_core;
#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod common;

#[cfg(test)]
mod display_tests {
    use super::{Error, HostError};

    #[test]
    fn a_host_error_displays_its_message() {
        let e: Error = HostError("disk full".to_owned()).into();
        assert_eq!(e.to_string(), HostError("disk full".to_owned()).to_string());
        assert!(!e.to_string().contains("HostError("), "{e}");
    }
}
