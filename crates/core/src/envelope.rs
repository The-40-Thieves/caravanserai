//! Step 2 of the write path: parse and shape-check an envelope (spec/v1.md
//! sections 2, 3, 4, 5 and 6.2/6.4), then compute the stored envelope and its hash.

use crate::error::Refusal;
use crate::json::{as_int, canonical, get, sha_hex};
use caravanserai_jcs::{self as jcs, Value};

/// Stored envelopes larger than this are `too_large` (section 3.1).
pub const MAX_ENVELOPE_BYTES: usize = 262_144;

pub const BOARD: &str = "@board";

pub const LEASE_MS_MIN: i64 = 1_000;
pub const LEASE_MS_MAX: i64 = 3_600_000;
pub const LEASE_MS_DEFAULT: i64 = 300_000;

pub const STATES: [&str; 7] = [
    "submitted",
    "working",
    "input-required",
    "completed",
    "failed",
    "canceled",
    "rejected",
];

/// Whether `state` is a card state.
pub fn is_card_state(state: &str) -> bool {
    STATES.contains(&state)
}

pub const TERMINAL: [&str; 4] = ["completed", "failed", "canceled", "rejected"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Message,
    Assign,
    Progress,
    Result,
    Cancel,
    Create,
    Claim,
    Heartbeat,
    Transition,
    Link,
    Handoff,
    Expire,
    Cascade,
    Move,
}

impl Kind {
    pub const ALL: [Kind; 14] = [
        Kind::Message,
        Kind::Assign,
        Kind::Progress,
        Kind::Result,
        Kind::Cancel,
        Kind::Create,
        Kind::Claim,
        Kind::Heartbeat,
        Kind::Transition,
        Kind::Link,
        Kind::Handoff,
        Kind::Expire,
        Kind::Cascade,
        Kind::Move,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Message => "message",
            Kind::Assign => "assign",
            Kind::Progress => "progress",
            Kind::Result => "result",
            Kind::Cancel => "cancel",
            Kind::Create => "card.create",
            Kind::Claim => "card.claim",
            Kind::Heartbeat => "card.heartbeat",
            Kind::Transition => "card.transition",
            Kind::Link => "card.link",
            Kind::Handoff => "card.handoff",
            Kind::Expire => "card.expire",
            Kind::Cascade => "card.cascade",
            Kind::Move => "board.move",
        }
    }

    pub fn parse(s: &str) -> Option<Kind> {
        Kind::ALL.into_iter().find(|k| k.as_str() == s)
    }

    /// Kinds between agents (section 5.1).
    pub fn is_agent(self) -> bool {
        matches!(
            self,
            Kind::Message | Kind::Assign | Kind::Progress | Kind::Result | Kind::Cancel
        )
    }

    /// Kinds the board writes itself (section 6.6).
    pub fn is_board(self) -> bool {
        matches!(self, Kind::Expire | Kind::Cascade | Kind::Move)
    }

    /// Kinds that change a card: client card kinds, `card.expire` and
    /// `card.cascade`. `board.move` names no card.
    pub fn changes_card(self) -> bool {
        !self.is_agent() && self != Kind::Move
    }
}

/// A shape-checked envelope, ready for the transaction.
#[derive(Debug, Clone)]
pub struct Envelope {
    /// The envelope with `sender` filled in (section 4).
    pub stored: Value,
    /// Canonical bytes of `stored`.
    pub canonical: String,
    /// `H(stored)`.
    pub hash: String,
    pub sender: String,
    pub message_id: String,
    pub recipient: String,
    pub kind: Kind,
    pub reply_to: Option<String>,
    pub card_id: Option<String>,
    pub generation: Option<i64>,
    pub lease_epoch: Option<i64>,
}

impl Envelope {
    /// A member of the payload, read from `stored` so the payload is held once.
    pub fn payload_get(&self, name: &str) -> Option<&Value> {
        get(&self.stored, "payload").and_then(|p| get(p, name))
    }
    pub fn payload_str(&self, name: &str) -> Option<&str> {
        match self.payload_get(name) {
            Some(Value::String(s)) => Some(s),
            _ => None,
        }
    }
    pub fn payload_int(&self, name: &str) -> Option<i64> {
        self.payload_get(name).and_then(as_int)
    }
}

fn chars_in(s: &str, extra: &str) -> bool {
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || extra.as_bytes().contains(&b))
}

/// `agent_id`: 1 to 256 chars from `[A-Za-z0-9._:@/+-]`, not starting with `@`.
pub fn is_agent_id(s: &str) -> bool {
    (1..=256).contains(&s.len()) && !s.starts_with('@') && chars_in(s, "._:@/+-")
}

/// `message_id` and `card_id`: 1 to 128 chars from `[A-Za-z0-9._:-]`.
pub fn is_id(s: &str) -> bool {
    (1..=128).contains(&s.len()) && chars_in(s, "._:-")
}

/// `board_id`: 26-char ULID, Crockford base32, upper case.
pub fn is_board_id(s: &str) -> bool {
    s.len() == 26
        && s.as_bytes()[0] <= b'7'
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
}

fn is_party(s: &str) -> bool {
    s == BOARD || is_agent_id(s)
}

/// Check one envelope. `agent` is the authenticated sender (the token
/// subject, or `@board` for board-generated envelopes).
pub fn validate(board: &str, agent: &str, envelope: &Value) -> Result<Envelope, Refusal> {
    // 2a. plain JSON
    jcs::check_plain(envelope).map_err(not_plain)?;

    // 2b. version, checked before anything else in the envelope
    if get(envelope, "v").and_then(as_int) != Some(crate::VERSION) {
        return Err(
            Refusal::new("unsupported_version", "unsupported envelope version").detail(
                "supported",
                Value::Array(vec![Value::Number(crate::VERSION as f64)]),
            ),
        );
    }
    let Value::Object(members) = envelope else {
        unreachable!("v was found, so this is an object")
    };

    // 2c. size of the stored envelope
    let mut stored_members = Vec::with_capacity(members.len() + 1);
    stored_members.extend_from_slice(members);
    if !members.iter().any(|(k, _)| k == "sender") {
        stored_members.push(("sender".to_owned(), Value::String(agent.to_owned())));
    }
    let stored = Value::Object(stored_members);
    let canonical = canonical(&stored);
    if canonical.len() > MAX_ENVELOPE_BYTES {
        return Err(too_large());
    }

    // 2d. shape
    let shape = shape(&stored, agent == BOARD)?;

    // 2e. board, 2f. sender
    if get_s(&stored, "board") != board {
        return Err(Refusal::new("wrong_board", "envelope is for another board"));
    }
    if shape.sender != agent {
        return Err(Refusal::new(
            "sender_mismatch",
            "sender is not the authenticated agent",
        ));
    }

    let hash = format!("sha256:{}", sha_hex(canonical.as_bytes()));
    Ok(Envelope {
        canonical,
        hash,
        sender: shape.sender,
        message_id: shape.message_id,
        recipient: shape.recipient,
        kind: shape.kind,
        reply_to: shape.reply_to,
        card_id: shape.card_id,
        generation: shape.generation,
        lease_epoch: shape.lease_epoch,
        stored,
    })
}

/// The `too_large` refusal for an envelope over [`MAX_ENVELOPE_BYTES`].
fn too_large() -> Refusal {
    Refusal::new("too_large", "stored envelope is too large")
        .detail("limit", MAX_ENVELOPE_BYTES as i64)
}

/// Read an envelope's raw JSON text for [`crate::Board::send`] or
/// [`crate::Board::forward`]. Parsing stops, as `too_large`, as soon as the
/// canonical form has to exceed [`MAX_ENVELOPE_BYTES`], so a text far over
/// the limit is never held as a value. Filling in `sender` only adds bytes,
/// so nothing that would fit is refused here.
pub fn parse_envelope(text: &str) -> Result<Value, Refusal> {
    jcs::parse_bounded(text.as_bytes(), MAX_ENVELOPE_BYTES).map_err(|e| match e {
        jcs::Bounded::TooLarge => too_large(),
        jcs::Bounded::NotPlain(r) => not_plain(r),
    })
}

fn not_plain(r: jcs::Refusal) -> Refusal {
    Refusal::new("not_plain_json", "envelope is not plain JSON").detail("reason", r.as_str())
}

fn get_s<'a>(v: &'a Value, name: &str) -> &'a str {
    crate::json::get_str(v, name).unwrap_or_default()
}

fn members(v: &Value) -> &[(String, Value)] {
    match v {
        Value::Object(m) => m,
        _ => &[],
    }
}

/// Exactly these member names, no nulls.
fn only(v: &Value, path: &str, allowed: &[&str]) -> Result<(), Refusal> {
    for (k, val) in members(v) {
        let p = format!("{path}/{k}");
        if !allowed.contains(&k.as_str()) {
            return Err(Refusal::bad_envelope(&p, format!("unknown member {k}")));
        }
        if *val == Value::Null {
            return Err(Refusal::bad_envelope(
                &p,
                format!("{k} is null; omit it instead"),
            ));
        }
    }
    Ok(())
}

fn string<'a>(
    v: &'a Value,
    path: &str,
    name: &str,
    ok: fn(&str) -> bool,
) -> Result<Option<&'a str>, Refusal> {
    match get(v, name) {
        None => Ok(None),
        Some(Value::String(s)) if ok(s) => Ok(Some(s)),
        Some(_) => Err(Refusal::bad_envelope(
            &format!("{path}/{name}"),
            format!("{name} is not valid"),
        )),
    }
}

fn required<T>(v: Option<T>, path: &str) -> Result<T, Refusal> {
    v.ok_or_else(|| Refusal::bad_envelope(path, format!("{path} is required")))
}

fn absent(v: &Value, path: &str, name: &str) -> Result<(), Refusal> {
    match get(v, name) {
        None => Ok(()),
        Some(_) => Err(Refusal::bad_envelope(
            &format!("{path}/{name}"),
            format!("{name} must be absent"),
        )),
    }
}

fn integer(v: &Value, path: &str, name: &str, min: i64, max: i64) -> Result<Option<i64>, Refusal> {
    match get(v, name) {
        None => Ok(None),
        Some(x) => match as_int(x) {
            Some(n) if (min..=max).contains(&n) => Ok(Some(n)),
            _ => Err(Refusal::bad_envelope(
                &format!("{path}/{name}"),
                format!("{name} must be an integer from {min} to {max}"),
            )),
        },
    }
}

const MAX: i64 = 9_007_199_254_740_991;

/// The members of a shape-checked envelope that [`Envelope`] keeps on their own.
struct Shape {
    sender: String,
    message_id: String,
    recipient: String,
    kind: Kind,
    reply_to: Option<String>,
    card_id: Option<String>,
    generation: Option<i64>,
    lease_epoch: Option<i64>,
}

fn shape(stored: &Value, board_generated: bool) -> Result<Shape, Refusal> {
    only(
        stored,
        "",
        &[
            "v",
            "board",
            "message_id",
            "sender",
            "recipient",
            "kind",
            "reply_to",
            "card",
            "payload",
        ],
    )?;
    required(string(stored, "", "board", is_board_id)?, "/board")?;
    let message_id = required(string(stored, "", "message_id", is_id)?, "/message_id")?;
    let sender = required(string(stored, "", "sender", is_party)?, "/sender")?;
    let recipient = required(string(stored, "", "recipient", is_party)?, "/recipient")?;
    let kind_s = required(string(stored, "", "kind", |_| true)?, "/kind")?;
    let kind = Kind::parse(kind_s)
        .ok_or_else(|| Refusal::bad_envelope("/kind", format!("unknown kind {kind_s}")))?;
    let reply_to = string(stored, "", "reply_to", is_id)?;
    let payload = required(get(stored, "payload"), "/payload")?;
    if !matches!(payload, Value::Object(_)) {
        return Err(Refusal::bad_envelope(
            "/payload",
            "payload must be an object",
        ));
    }

    if kind.is_board() != board_generated {
        return Err(Refusal::bad_envelope(
            "/kind",
            format!("{kind_s} is written by the board only"),
        ));
    }
    if !board_generated && message_id.starts_with("board.") {
        return Err(Refusal::bad_envelope(
            "/message_id",
            "message IDs starting with board. are reserved",
        ));
    }
    if reply_to.is_some() && !matches!(kind, Kind::Message | Kind::Progress | Kind::Result) {
        return Err(Refusal::bad_envelope(
            "/reply_to",
            format!("{kind_s} takes no reply_to"),
        ));
    }
    if kind.is_agent() == (recipient == BOARD) {
        let want = if kind.is_agent() {
            "an agent"
        } else {
            "@board"
        };
        return Err(Refusal::bad_envelope(
            "/recipient",
            format!("{kind_s} goes to {want}"),
        ));
    }

    // card
    let card = get(stored, "card");
    let (mut card_id, mut generation, mut lease_epoch) = (None, None, None);
    if let Some(c) = card {
        if !matches!(c, Value::Object(_)) {
            return Err(Refusal::bad_envelope("/card", "card must be an object"));
        }
        let allowed: &[&str] = if kind.is_agent() {
            &["id"]
        } else {
            &["id", "generation", "lease_epoch"]
        };
        only(c, "/card", allowed)?;
        card_id = Some(required(string(c, "/card", "id", is_id)?, "/card/id")?.to_owned());
        generation = integer(c, "/card", "generation", 1, MAX)?;
        lease_epoch = integer(c, "/card", "lease_epoch", 0, MAX)?;
        if kind == Kind::Move {
            return Err(Refusal::bad_envelope("/card", "board.move names no card"));
        }
    } else if kind.changes_card() {
        return Err(Refusal::bad_envelope("/card", "card is required"));
    }

    // section 6.2: generation and lease epoch presence
    let card = card.unwrap_or(&Value::Null);
    match kind {
        Kind::Create | Kind::Expire | Kind::Cascade => {
            absent(card, "/card", "generation")?;
            absent(card, "/card", "lease_epoch")?;
        }
        Kind::Claim => {
            required(generation, "/card/generation")?;
            absent(card, "/card", "lease_epoch")?;
        }
        Kind::Heartbeat => {
            absent(card, "/card", "generation")?;
            required(lease_epoch, "/card/lease_epoch")?;
        }
        Kind::Transition | Kind::Link | Kind::Handoff => {
            required(generation, "/card/generation")?;
        }
        _ => {}
    }

    payload_shape(kind, payload)?;

    Ok(Shape {
        sender: sender.to_owned(),
        message_id: message_id.to_owned(),
        recipient: recipient.to_owned(),
        kind,
        reply_to: reply_to.map(str::to_owned),
        card_id,
        generation,
        lease_epoch,
    })
}

fn payload_shape(kind: Kind, p: &Value) -> Result<(), Refusal> {
    const P: &str = "/payload";
    let lease = |p: &Value| integer(p, P, "lease_ms", LEASE_MS_MIN, LEASE_MS_MAX).map(|_| ());
    match kind {
        Kind::Message | Kind::Assign | Kind::Progress => Ok(()),
        Kind::Result => match crate::json::get_str(p, "status") {
            Some(s) if TERMINAL.contains(&s) => Ok(()),
            _ => Err(Refusal::bad_envelope(
                "/payload/status",
                "status must be completed, failed, canceled or rejected",
            )),
        },
        // A missing target is invalid_reply / cancel_target (step 8), not a shape error.
        Kind::Cancel => string(p, P, "target", is_id).map(|_| ()),
        Kind::Create => {
            only(
                p,
                P,
                &["title", "owner", "reviewer", "prerequisites", "body"],
            )?;
            match get(p, "title") {
                Some(Value::String(t)) if !t.is_empty() => {}
                _ => {
                    return Err(Refusal::bad_envelope(
                        "/payload/title",
                        "title must be a non-empty string",
                    ));
                }
            }
            string(p, P, "owner", is_agent_id)?;
            string(p, P, "reviewer", is_agent_id)?;
            if let Some(b) = get(p, "body")
                && !matches!(b, Value::Object(_))
            {
                return Err(Refusal::bad_envelope(
                    "/payload/body",
                    "body must be an object",
                ));
            }
            match get(p, "prerequisites") {
                None => Ok(()),
                Some(Value::Array(items)) => {
                    for (i, item) in items.iter().enumerate() {
                        let path = format!("/payload/prerequisites/{i}");
                        if !matches!(item, Value::Object(_)) {
                            return Err(Refusal::bad_envelope(
                                &path,
                                "prerequisite must be an object",
                            ));
                        }
                        only(item, &path, &["card", "on_failure"])?;
                        required(string(item, &path, "card", is_id)?, &format!("{path}/card"))?;
                        // Only card.link has a default for this.
                        required(
                            string(item, &path, "on_failure", |s| s == "block" || s == "cancel")?,
                            &format!("{path}/on_failure"),
                        )?;
                    }
                    Ok(())
                }
                Some(_) => Err(Refusal::bad_envelope(
                    "/payload/prerequisites",
                    "prerequisites must be an array",
                )),
            }
        }
        Kind::Claim | Kind::Heartbeat => {
            only(p, P, &["lease_ms"])?;
            lease(p)
        }
        Kind::Transition => {
            only(p, P, &["to", "awaiting", "reason"])?;
            let to = required(string(p, P, "to", is_card_state)?, "/payload/to")?;
            let awaiting = string(p, P, "awaiting", |s| s == "input" || s == "review")?;
            if awaiting.is_some() != (to == "input-required") {
                return Err(Refusal::bad_envelope(
                    "/payload/awaiting",
                    "awaiting is required exactly when to is input-required",
                ));
            }
            string(p, P, "reason", |_| true)?;
            Ok(())
        }
        Kind::Link => {
            only(p, P, &["prerequisite", "on_failure"])?;
            required(
                string(p, P, "prerequisite", is_id)?,
                "/payload/prerequisite",
            )?;
            string(p, P, "on_failure", |s| s == "block" || s == "cancel")?;
            Ok(())
        }
        Kind::Handoff => {
            only(p, P, &["to"])?;
            required(string(p, P, "to", is_agent_id)?, "/payload/to")?;
            Ok(())
        }
        Kind::Expire => {
            only(p, P, &["lease_epoch"])?;
            required(
                integer(p, P, "lease_epoch", 0, MAX)?,
                "/payload/lease_epoch",
            )?;
            Ok(())
        }
        Kind::Cascade => {
            only(p, P, &["cause", "reason"])?;
            required(string(p, P, "cause", is_id)?, "/payload/cause")?;
            required(
                string(p, P, "reason", |s| s == "prerequisite_failed")?,
                "/payload/reason",
            )?;
            Ok(())
        }
        Kind::Move => {
            only(p, P, &["home"])?;
            required(string(p, P, "home", is_home_locator)?, "/payload/home")?;
            Ok(())
        }
    }
}

/// A home locator (section 12.2): `https://<host>/boards/<board_id>`, or
/// `iroh:` and a canonical `key_id`.
pub fn is_home_locator(s: &str) -> bool {
    if let Some(rest) = s.strip_prefix("https://") {
        let Some((host, board)) = rest.split_once("/boards/") else {
            return false;
        };
        return is_authority(host) && is_board_id(board);
    }
    s.strip_prefix("iroh:").is_some_and(is_key_id)
}

/// A URL authority without userinfo: a host of graphic characters other than
/// `/?#@`, or a bracketed IPv6 literal, and an optional port from 1 to 65535.
fn is_authority(a: &str) -> bool {
    if a.is_empty()
        || !a
            .bytes()
            .all(|b| b.is_ascii_graphic() && !b"/?#@".contains(&b))
    {
        return false;
    }
    let (host, port) = if let Some(rest) = a.strip_prefix('[') {
        let Some((v6, after)) = rest.split_once(']') else {
            return false;
        };
        if v6.is_empty()
            || !v6
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
        {
            return false;
        }
        match after {
            "" => (v6, None),
            p => match p.strip_prefix(':') {
                Some(port) => (v6, Some(port)),
                None => return false,
            },
        }
    } else {
        match a.split_once(':') {
            Some((h, port)) => (h, Some(port)),
            None => (a, None),
        }
    };
    if host.is_empty() || host.contains(['[', ']']) && !a.starts_with('[') {
        return false;
    }
    match port {
        None => true,
        Some(p) => {
            !p.is_empty()
                && p.len() <= 5
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u32>().is_ok_and(|n| (1..=65535).contains(&n))
        }
    }
}

/// Whether `locator` can be a home of `board`: an https locator names the
/// board in its path; an iroh locator names a machine, not a board.
pub fn locator_names_board(locator: &str, board: &str) -> bool {
    match locator.strip_prefix("https://") {
        Some(rest) => rest.split_once("/boards/").is_some_and(|(_, b)| b == board),
        None => true,
    }
}

/// `key_id` (section 2): `ed25519:` and the canonical base64url of 32 bytes.
pub fn is_key_id(s: &str) -> bool {
    s.strip_prefix("ed25519:")
        .and_then(crate::receipt::b64url_decode)
        .is_some_and(|b| b.len() == 32)
}

#[cfg(test)]
mod locator_tests {
    use super::{is_home_locator, locator_names_board};

    const B: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

    #[test]
    fn ports_must_be_numbers_from_1_to_65535() {
        for ok in [
            "a.example",
            "a.example:443",
            "a.example:65535",
            "127.0.0.1:8787",
            "[::1]",
            "[::1]:8443",
        ] {
            assert!(is_home_locator(&format!("https://{ok}/boards/{B}")), "{ok}");
        }
        for bad in [
            "a.example:",
            "a.example:0",
            "a.example:65536",
            "a.example:99999",
            "a.example:http",
            "a.example:1:2",
            ":443",
            "[::1",
            "[]:1",
            "[::1]x",
            "a]b",
            "u@a.example",
        ] {
            assert!(
                !is_home_locator(&format!("https://{bad}/boards/{B}")),
                "{bad}"
            );
        }
    }

    #[test]
    fn an_https_locator_names_its_board() {
        assert!(locator_names_board(
            &format!("https://a.example/boards/{B}"),
            B
        ));
        assert!(!locator_names_board(
            "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4F",
            B
        ));
        assert!(locator_names_board("iroh:ed25519:anything", B));
    }
}

#[cfg(test)]
mod id_tests {
    use super::is_board_id;

    /// Crockford base32 is 0-9 and A-Z without I, L, O, U, so 8 and 9 are
    /// ULID digits. The first character is at most 7 (48-bit time).
    #[test]
    fn board_ids_are_crockford_ulids() {
        assert!(is_board_id("01JF3Q2Z8X5V7W9Y0A1B2C3D4E"));
        assert!(is_board_id("7ZZZZZZZZZZZZZZZZZZZZZZZ89"));
        for bad in [
            "8ZZZZZZZZZZZZZZZZZZZZZZZZZ",
            "01JF3Q2Z8X5V7W9Y0A1B2C3D4I",
            "01JF3Q2Z8X5V7W9Y0A1B2C3D4L",
            "01JF3Q2Z8X5V7W9Y0A1B2C3D4O",
            "01JF3Q2Z8X5V7W9Y0A1B2C3D4U",
            "01jf3q2z8x5v7w9y0a1b2c3d4e",
            "01JF3Q2Z8X5V7W9Y0A1B2C3D4",
        ] {
            assert!(!is_board_id(bad), "{bad}");
        }
    }
}
