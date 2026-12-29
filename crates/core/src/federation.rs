//! Federation frames (spec/v1.md section 12.5): the signed envelopes that
//! carry board traffic between machines, and the home's side of a `forward`
//! or `query`.
//!
//! Nothing here does I/O. The split of section 12.5's receiver checks:
//!
//! * [`check_frame`] runs checks 1, 3, 4 and 5, the first half of 7
//!   (`board` equals the forwarded envelope's board) and 9. They need only
//!   the frame bytes, the receiver's own key and its clock.
//! * [`check_received`] runs those and check 2 (`from` is the connection's
//!   endpoint ID). The transport then runs check 6 with a [`Seen`] table, and
//!   check 8 on a reply with [`check_reply`].
//! * The second half of check 7 (the receiver is or was the board's home)
//!   is the host's: it knows which boards it holds.
//!
//! The home runs a `forward` with [`Board::forward`] and a `query` that
//! names an agent with [`Board::query`]. Both ask peer policy
//! ([`Host::peer`]) first.

use std::collections::{BTreeMap, HashMap, HashSet};

use crate::envelope::{is_agent_id, is_board_id, is_card_state, is_id, is_key_id};
use crate::error::CODES;
use crate::json::{as_int, canonical, get, get_str, obj, s};
use crate::read::int_arg;
use crate::receipt::{RECEIPT_DOMAIN, b64url, b64url_decode, verify_sig};
use crate::write::WakeEvent;
use crate::{Board, Host, Refusal, Result, Signer, read};
use caravanserai_jcs::{self as jcs, Value};
use ed25519_dalek::{Signer as _, SigningKey};

/// Domain prefix for frame signatures (section 12.5).
pub const FEDERATION_DOMAIN: &[u8] = b"caravanserai/1 federation\n";

/// The federation limit (section 3.1): a frame's canonical bytes.
pub const MAX_FRAME_BYTES: usize = 393_216;

/// Check 5: a frame's `id` time must be within this of the receiver's clock.
pub const FRAME_SKEW_MS: i64 = 300_000;

/// Check 6: how long a receiver remembers `(from, id)`.
pub const SEEN_MS: i64 = 600_000;

/// An `inbox` answered over a `query` stops once its items' wire form passes
/// this, which leaves room in the `answer` frame for everything around them
/// (section 12.5). One item always fits: a stored envelope is at most
/// 262,144 bytes and its receipt is far below the rest.
pub const QUERY_INBOX_BYTES: usize = MAX_FRAME_BYTES - 16_384;

/// The nesting limit for a frame (section 3.1): 32, plus the five levels an
/// `answer` adds around an inbox item's envelope (frame, `body`, `result`,
/// `items`, item). Every value a frame carries keeps its own limit of 32, so
/// any envelope the board accepted can cross in a frame.
pub const FRAME_DEPTH: usize = jcs::MAX_DEPTH + 5;

/// The `type` of a frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameType {
    /// A write for the home.
    Forward,
    /// The home's receipt or error for a forward.
    Result,
    /// A tool call that is not an envelope: `inbox`, `ack`, `ready`,
    /// `get_card`, `list_cards`, `whoami`, `home`, or a tool that a later version adds.
    Query,
    /// The reply to a query.
    Answer,
    /// A wake event (section 9.3).
    Event,
}

impl FrameType {
    pub fn as_str(self) -> &'static str {
        match self {
            FrameType::Forward => "forward",
            FrameType::Result => "result",
            FrameType::Query => "query",
            FrameType::Answer => "answer",
            FrameType::Event => "event",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "forward" => FrameType::Forward,
            "result" => FrameType::Result,
            "query" => FrameType::Query,
            "answer" => FrameType::Answer,
            "event" => FrameType::Event,
            _ => return None,
        })
    }
}

/// A query's tool, of those this version has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryTool {
    Inbox,
    Ack,
    Ready,
    GetCard,
    ListCards,
    Whoami,
    Home,
}

impl QueryTool {
    pub fn as_str(self) -> &'static str {
        match self {
            QueryTool::Inbox => "inbox",
            QueryTool::Ack => "ack",
            QueryTool::Ready => "ready",
            QueryTool::GetCard => "get_card",
            QueryTool::ListCards => "list_cards",
            QueryTool::Whoami => "whoami",
            QueryTool::Home => "home",
        }
    }

    /// The tool a name stands for, if any.
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "inbox" => QueryTool::Inbox,
            "ack" => QueryTool::Ack,
            "ready" => QueryTool::Ready,
            "get_card" => QueryTool::GetCard,
            "list_cards" => QueryTool::ListCards,
            "whoami" => QueryTool::Whoami,
            "home" => QueryTool::Home,
            _ => return None,
        })
    }
}

/// The tools of this version that write an envelope. They cross as a
/// `forward`, never as a `query`.
const FORWARDED_TOOLS: [&str; 5] = ["send", "claim", "heartbeat", "transition", "link"];

/// The longest name a tool has.
const MAX_TOOL_NAME: usize = 64;

/// Whether `name` can be a tool that a later version adds: a query for it is
/// answered, not dropped (section 12.5 check 1).
fn is_later_tool(name: &str) -> bool {
    (1..=MAX_TOOL_NAME).contains(&name.len())
        && name
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_'))
        && QueryTool::parse(name).is_none()
        && !FORWARDED_TOOLS.contains(&name)
}

/// A frame that passed [`check_frame`].
#[derive(Debug, Clone, PartialEq)]
pub struct Frame {
    pub kind: FrameType,
    pub from: String,
    pub to: String,
    pub board: String,
    pub id: String,
    pub body: Value,
}

impl Frame {
    /// `body.agent`, for a `forward` or a `query` that names one.
    pub fn agent(&self) -> Option<&str> {
        get_str(&self.body, "agent")
    }

    /// `body.re`, for a `result` or an `answer`.
    pub fn re(&self) -> Option<&str> {
        get_str(&self.body, "re")
    }

    /// `body.envelope`, for a `forward`.
    pub fn envelope(&self) -> Option<&Value> {
        get(&self.body, "envelope")
    }

    /// `body.tool`, for a `query` for a tool this version has.
    pub fn tool(&self) -> Option<QueryTool> {
        self.tool_name().and_then(QueryTool::parse)
    }

    /// `body.tool` as it came, for a `query`: maybe a later version's.
    pub fn tool_name(&self) -> Option<&str> {
        get_str(&self.body, "tool")
    }

    /// `body.args`, for a `query` that names an agent.
    pub fn args(&self) -> Option<&Value> {
        get(&self.body, "args")
    }

    /// The reply: `Ok` with `receipt` (a `result`) or `result` (an
    /// `answer`), `Err` with `error`.
    pub fn reply(&self) -> Option<std::result::Result<&Value, &Value>> {
        if let Some(e) = get(&self.body, "error") {
            return Some(Err(e));
        }
        get(&self.body, "receipt")
            .or_else(|| get(&self.body, "result"))
            .map(Ok)
    }
}

/// Why a frame is dropped: the section 12.5 check that failed, and a reason
/// for the receiver's log. A dropped frame gets no reply.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dropped {
    pub check: u8,
    pub reason: String,
}

impl Dropped {
    fn new(check: u8, reason: impl Into<String>) -> Self {
        Dropped {
            check,
            reason: reason.into(),
        }
    }
}

impl std::fmt::Display for Dropped {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "check {}: {}", self.check, self.reason)
    }
}

impl std::error::Error for Dropped {}

/// A machine key (section 12.5): the daemon's own Ed25519 key, whose
/// `key_id` is the machine's iroh endpoint ID. It MUST NOT be a board key.
pub struct MachineKey {
    key: SigningKey,
    key_id: String,
}

impl MachineKey {
    /// From a 32-byte secret seed.
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let key = SigningKey::from_bytes(seed);
        let key_id = format!("ed25519:{}", b64url(&key.verifying_key().to_bytes()));
        MachineKey { key, key_id }
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// Sign a frame built by [`frame`]: returns its canonical bytes with
    /// `sig` added.
    pub fn sign(&self, unsigned: Value) -> String {
        let message = signed_message(&unsigned);
        let sig = b64url(&self.key.sign(&message).to_bytes());
        let Value::Object(mut members) = unsigned else {
            unreachable!("frame builds an object")
        };
        members.push(("sig".to_owned(), Value::String(sig)));
        canonical(&Value::Object(members))
    }
}

impl std::fmt::Debug for MachineKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MachineKey")
            .field("key_id", &self.key_id)
            .finish_non_exhaustive()
    }
}

fn signed_message(unsigned: &Value) -> Vec<u8> {
    let mut message = FEDERATION_DOMAIN.to_vec();
    message.extend_from_slice(canonical(unsigned).as_bytes());
    message
}

/// An unsigned frame. Sign it with [`MachineKey::sign`]. `id` is a ULID the
/// sender has not used before.
pub fn frame(kind: FrameType, from: &str, to: &str, board: &str, id: &str, body: Value) -> Value {
    obj([
        ("v", Some(Value::Number(1.0))),
        ("type", s(kind.as_str())),
        ("from", s(from)),
        ("to", s(to)),
        ("board", s(board)),
        ("id", s(id)),
        ("body", Some(body)),
    ])
}

/// A `forward` body: `agent`'s stored envelope.
pub fn forward_body(agent: &str, envelope: Value) -> Value {
    obj([("agent", s(agent)), ("envelope", Some(envelope))])
}

/// A `result` body: the receipt (parsed), or the refusal.
pub fn result_body(re: &str, outcome: std::result::Result<Value, &Refusal>) -> Value {
    reply_body(re, "receipt", outcome)
}

/// A `query` body for a tool that names an agent.
pub fn query_body(agent: &str, tool: QueryTool, args: Value) -> Value {
    obj([
        ("agent", s(agent)),
        ("tool", s(tool.as_str())),
        ("args", Some(args)),
    ])
}

/// A `query` body asking for the board's newest home record.
pub fn home_query_body() -> Value {
    obj([("tool", s(QueryTool::Home.as_str()))])
}

/// An `answer` body: what the tool returned (or a home record), or the
/// refusal.
pub fn answer_body(re: &str, outcome: std::result::Result<Value, &Refusal>) -> Value {
    reply_body(re, "result", outcome)
}

fn reply_body(re: &str, ok: &str, outcome: std::result::Result<Value, &Refusal>) -> Value {
    match outcome {
        Ok(v) => obj([("re", s(re)), (ok, Some(v))]),
        Err(r) => obj([("re", s(re)), ("error", Some(r.to_value()))]),
    }
}

/// The time part of a ULID, in milliseconds since the Unix epoch. `None` if
/// `id` is not a ULID.
pub fn ulid_ms(id: &str) -> Option<i64> {
    if !is_board_id(id) {
        return None;
    }
    let mut ms: i64 = 0;
    for b in id.bytes().take(10) {
        let d = match b {
            b'0'..=b'9' => b - b'0',
            b'A'..=b'H' => b - b'A' + 10,
            b'J'..=b'K' => b - b'J' + 18,
            b'M'..=b'N' => b - b'M' + 20,
            b'P'..=b'T' => b - b'P' + 22,
            b'V'..=b'Z' => b - b'V' + 27,
            _ => return None,
        };
        ms = ms * 32 + d as i64;
    }
    Some(ms)
}

const FRAME_MEMBERS: [&str; 8] = ["board", "body", "from", "id", "sig", "to", "type", "v"];

fn names(v: &Value) -> Option<Vec<&str>> {
    let Value::Object(m) = v else { return None };
    let mut names: Vec<&str> = m.iter().map(|(k, _)| k.as_str()).collect();
    names.sort_unstable();
    Some(names)
}

fn shape(msg: impl Into<String>) -> Dropped {
    Dropped::new(1, msg)
}

/// A refusal as carried in a `result` or `answer`: `error`, `message`, and
/// an optional `details` object. `error` is a section 10 code: a new one
/// needs a new `v` (section 15), so no version 1 frame carries another.
fn is_error(v: &Value) -> bool {
    let Some(names) = names(v) else { return false };
    let known = names == ["error", "message"] || names == ["details", "error", "message"];
    known
        && get_str(v, "error").is_some_and(|code| CODES.iter().any(|(c, _)| *c == code))
        && get_str(v, "message").is_some()
        && get(v, "details").is_none_or(|d| matches!(d, Value::Object(_)))
}

fn check_body(kind: FrameType, body: &Value) -> std::result::Result<(), Dropped> {
    let names = names(body).ok_or_else(|| shape("body is not an object"))?;
    let reply = |ok: &str| -> std::result::Result<(), Dropped> {
        if get_str(body, "re").is_none_or(|re| !is_board_id(re)) {
            return Err(shape("re is not a ULID"));
        }
        if names == ["re", ok] {
            return Ok(());
        }
        if names == ["error", "re"] && get(body, "error").is_some_and(is_error) {
            return Ok(());
        }
        Err(shape(format!(
            "a reply carries re and one of {ok} or error"
        )))
    };
    match kind {
        FrameType::Forward => {
            if names != ["agent", "envelope"] {
                return Err(shape("a forward body is agent and envelope"));
            }
            if !get_str(body, "agent").is_some_and(is_agent_id) {
                return Err(shape("agent is not an agent_id"));
            }
            if !matches!(get(body, "envelope"), Some(Value::Object(_))) {
                return Err(shape("envelope is not an object"));
            }
            Ok(())
        }
        FrameType::Result => {
            reply("receipt")?;
            if get(body, "receipt").is_some_and(|r| !matches!(r, Value::Object(_))) {
                return Err(shape("receipt is not an object"));
            }
            Ok(())
        }
        FrameType::Answer => reply("result"),
        FrameType::Query => {
            let name = get_str(body, "tool").unwrap_or_default();
            let tool = QueryTool::parse(name);
            if tool.is_none() && !is_later_tool(name) {
                return Err(shape("tool is not the name of a tool that reads"));
            }
            if tool == Some(QueryTool::Home) {
                return if names == ["tool"] {
                    Ok(())
                } else {
                    Err(shape("a home query carries only tool"))
                };
            }
            if names != ["agent", "args", "tool"] {
                return Err(shape("a query body is agent, tool and args"));
            }
            if !get_str(body, "agent").is_some_and(is_agent_id) {
                return Err(shape("agent is not an agent_id"));
            }
            let Some(Value::Object(args)) = get(body, "args") else {
                return Err(shape("args is not an object"));
            };
            // No tool takes a nested argument. The home answers the rest.
            if args
                .iter()
                .any(|(_, v)| matches!(v, Value::Object(_) | Value::Array(_)))
            {
                return Err(shape("args is nested"));
            }
            Ok(())
        }
        FrameType::Event => WakeEvent::from_value(body)
            .map(|_| ())
            .ok_or_else(|| shape("body is not a wake event")),
    }
}

/// Section 12.5 checks 1, 3, 4, 5, the board half of 7, and 9, on a frame's
/// raw bytes. `me` is the receiver's machine `key_id`, `now` its clock.
pub fn check_frame(bytes: &[u8], me: &str, now: i64) -> std::result::Result<Frame, Dropped> {
    // 1. size, plain JSON, shape. The limit is on canonical bytes; raw
    // bytes over twice the limit are refused before parsing anything.
    if bytes.len() > 2 * MAX_FRAME_BYTES {
        return Err(shape("larger than the federation limit"));
    }
    let v = jcs::parse_plain_within(bytes, FRAME_DEPTH)
        .map_err(|e| shape(format!("not plain JSON: {e}")))?;
    if canonical(&v).len() > MAX_FRAME_BYTES {
        return Err(shape("larger than the federation limit"));
    }
    if names(&v).as_deref() != Some(&FRAME_MEMBERS[..]) {
        return Err(shape("members"));
    }
    if get(&v, "v").and_then(as_int) != Some(1) {
        return Err(shape("v is not 1"));
    }
    let kind = get_str(&v, "type")
        .and_then(FrameType::parse)
        .ok_or_else(|| shape("type"))?;
    let field = |name: &str, ok: fn(&str) -> bool| -> std::result::Result<String, Dropped> {
        get_str(&v, name)
            .filter(|x| ok(x))
            .map(str::to_owned)
            .ok_or_else(|| shape(name.to_owned()))
    };
    let from = field("from", is_key_id)?;
    let to = field("to", is_key_id)?;
    let board = field("board", is_board_id)?;
    let id = field("id", is_board_id)?;
    let body = get(&v, "body").cloned().unwrap_or(Value::Null);
    check_body(kind, &body)?;
    let sig = get_str(&v, "sig")
        .filter(|s| b64url_decode(s).is_some_and(|b| b.len() == 64))
        .ok_or_else(|| shape("sig"))?;

    // 3. addressed to me.
    if to != me {
        return Err(Dropped::new(3, "to is not this machine"));
    }

    // 4. signed by `from`.
    let unsigned = match &v {
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect()),
        _ => unreachable!("checked above"),
    };
    if !verify_sig(&from, &signed_message(&unsigned), sig) {
        return Err(Dropped::new(4, "sig does not verify against from"));
    }

    // 5. fresh.
    check_time(&id, now)?;

    // 7. (first half) a forward is for the board it names.
    if kind == FrameType::Forward
        && get(&body, "envelope").and_then(|e| get_str(e, "board")) != Some(board.as_str())
    {
        return Err(Dropped::new(7, "board is not the envelope's board"));
    }

    // 9. an event is for the board it names.
    if kind == FrameType::Event && get_str(&body, "board") != Some(board.as_str()) {
        return Err(Dropped::new(9, "board is not the event's board"));
    }

    Ok(Frame {
        kind,
        from,
        to,
        board,
        id,
        body,
    })
}

/// Check 5: the ULID time of `id` is within [`FRAME_SKEW_MS`] of `now`.
pub fn check_time(id: &str, now: i64) -> std::result::Result<(), Dropped> {
    let at = ulid_ms(id).ok_or_else(|| Dropped::new(5, "id is not a ULID"))?;
    if (at - now).abs() > FRAME_SKEW_MS {
        return Err(Dropped::new(
            5,
            "id is not within 300 seconds of this clock",
        ));
    }
    Ok(())
}

/// [`check_frame`], then check 2: `connection`, the endpoint ID of the
/// connection the frame came over, is the machine that signed it. The
/// receiver still has to run check 6 ([`Seen`]) and, on a reply, check 8
/// ([`check_reply`]).
pub fn check_received(
    bytes: &[u8],
    me: &str,
    connection: &str,
    now: i64,
) -> std::result::Result<Frame, Dropped> {
    let frame = check_frame(bytes, me, now)?;
    if frame.from != connection {
        return Err(Dropped::new(2, "from is not the connection's endpoint"));
    }
    Ok(frame)
}

/// The most ids [`Seen`] keeps for one peer (threat model section 6): 200
/// frames per second for all of [`SEEN_MS`], a burst of 200, and 200 frames
/// that were still being read when the window began. A peer within its frame
/// rate never reaches it.
pub const MAX_SEEN_PER_PEER: usize = 120_400;

/// The most ids [`Seen`] keeps for all the machines the receiver does not
/// know, together: 20 frames per second for all of [`SEEN_MS`], a burst of
/// 40, and 32 frames that were still being read when the window began.
pub const MAX_SEEN_UNKNOWN: usize = 12_072;

/// How far behind the newest time it was given [`Seen`] may be asked before
/// it takes the clock to have been set back. Threads that read the clock and
/// then wait for the table differ by less.
const CLOCK_STEP_MS: i64 = 1_000;

/// Whose room an id takes in [`Seen`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Room {
    /// The peer's own.
    Peer,
    /// The one part all unknown machines share.
    Unknown,
    /// None: a reply to this machine's own request.
    Reply,
}

/// Check 6: the `(from, id)` pairs a receiver has accepted in the last
/// [`SEEN_MS`]. A frame whose id is older than that already fails check 5.
///
/// A peer has at most [`MAX_SEEN_PER_PEER`] ids here. Past that its new
/// frames are dropped until old ids leave the window. No id leaves early:
/// its frame could then be replayed.
///
/// Machines the receiver does not know share [`MAX_SEEN_UNKNOWN`] ids, so
/// many new keys take no more memory than one: see [`Seen::insert_unknown`].
/// Replies to this machine's own requests are remembered too, but do not
/// count towards a cap: see [`Seen::insert_reply`].
///
/// The times are the same clock's as check 5's. When it is set back, check 5
/// takes the ids from before again once the clock gets there, so they stay
/// until it has passed them. They no longer count towards a cap: else a full
/// table would refuse every new id until then.
#[derive(Debug, Default)]
pub struct Seen {
    set: HashSet<(String, String)>,
    /// `(epoch, room, from, id)` by the time it came and a number, so what
    /// leaves the window first is first, whatever the clock did.
    order: BTreeMap<(i64, u64), (u64, Room, String, String)>,
    next: u64,
    /// Ids held in each peer's own room. A peer with none has no entry.
    held: HashMap<String, usize>,
    /// Ids held for unknown machines.
    unknown: usize,
    /// How often the clock was set back. `held` and `unknown` count only the
    /// ids that came since the last time.
    epoch: u64,
    /// The newest time in this epoch.
    latest: i64,
}

impl Seen {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record `(from, id)` at `now`. `false` if it was already seen in the
    /// window, or if `from` holds [`MAX_SEEN_PER_PEER`] ids: drop the frame.
    pub fn insert(&mut self, from: &str, id: &str, now: i64) -> bool {
        self.expire(now);
        if self.held.get(from).is_some_and(|n| *n >= MAX_SEEN_PER_PEER) {
            return false;
        }
        if !self.record(from, id, now, Room::Peer) {
            return false;
        }
        *self.held.entry(from.to_owned()).or_default() += 1;
        true
    }

    /// [`Seen::insert`] for the reply to a request this machine sent. There
    /// is one per request, so this machine's own sending bounds them, not
    /// the peer. They take no room from the peer's frames, and a peer whose
    /// table is full can still answer.
    pub fn insert_reply(&mut self, from: &str, id: &str, now: i64) -> bool {
        self.expire(now);
        self.record(from, id, now, Room::Reply)
    }

    /// [`Seen::insert`] for a machine the receiver does not know. `false`
    /// also when such machines together hold [`MAX_SEEN_UNKNOWN`] ids.
    pub fn insert_unknown(&mut self, from: &str, id: &str, now: i64) -> bool {
        self.expire(now);
        let full = self.unknown >= MAX_SEEN_UNKNOWN
            || self.held.get(from).is_some_and(|n| *n >= MAX_SEEN_PER_PEER);
        if full || !self.record(from, id, now, Room::Unknown) {
            return false;
        }
        self.unknown += 1;
        true
    }

    fn record(&mut self, from: &str, id: &str, now: i64, room: Room) -> bool {
        if !self.set.insert((from.to_owned(), id.to_owned())) {
            return false;
        }
        self.order.insert(
            (now, self.next),
            (self.epoch, room, from.to_owned(), id.to_owned()),
        );
        self.next += 1;
        true
    }

    /// Forget the ids that left the window. [`Seen::insert`] does this as
    /// frames arrive; a receiver also calls it on a timer, so a flood's ids
    /// do not stay in memory once the frames stop.
    pub fn expire(&mut self, now: i64) {
        if now + CLOCK_STEP_MS < self.latest {
            self.epoch += 1;
            self.held.clear();
            self.unknown = 0;
            self.latest = now;
        }
        self.latest = self.latest.max(now);
        while let Some(first) = self.order.first_entry() {
            // Kept through exactly SEEN_MS: an id dated FRAME_SKEW_MS ahead
            // still passes check 5 at that moment.
            if now - first.key().0 <= SEEN_MS {
                break;
            }
            let (epoch, room, f, i) = first.remove();
            match room {
                _ if epoch != self.epoch => {}
                Room::Peer => {
                    if let Some(n) = self.held.get_mut(&f) {
                        *n -= 1;
                        if *n == 0 {
                            self.held.remove(&f);
                        }
                    }
                }
                Room::Unknown => self.unknown -= 1,
                Room::Reply => {}
            }
            self.set.remove(&(f, i));
        }
        if self.set.capacity() > 4 * self.set.len().max(64) {
            self.set.shrink_to_fit();
            self.held.shrink_to_fit();
        }
    }

    pub fn len(&self) -> usize {
        self.set.len()
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty()
    }
}

/// Check one receipt against the board key: members `v`, `board` and `key`,
/// and a strict signature (section 8.5 checks 1, 2 and 6 for one receipt).
pub fn verify_receipt(
    receipt: &Value,
    board_key: &str,
    board: &str,
) -> std::result::Result<(), String> {
    if get_str(receipt, "key") != Some(board_key) {
        return Err("key is not the board key".into());
    }
    if get(receipt, "v").and_then(as_int) != Some(1) {
        return Err("v is not 1".into());
    }
    if get_str(receipt, "board") != Some(board) {
        return Err("board".into());
    }
    let Value::Object(m) = receipt else {
        return Err("not an object".into());
    };
    let body = Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect());
    let mut message = RECEIPT_DOMAIN.to_vec();
    message.extend_from_slice(canonical(&body).as_bytes());
    let sig = get_str(receipt, "sig").ok_or("no sig")?;
    if !verify_sig(board_key, &message, sig) {
        return Err("bad signature".into());
    }
    Ok(())
}

/// Exactly these members, in name order.
fn has_members(v: &Value, members: &[&str]) -> bool {
    names(v).as_deref() == Some(members)
}

fn at_least(v: &Value, name: &str, least: i64) -> bool {
    get(v, name).and_then(as_int).is_some_and(|i| i >= least)
}

/// Whether `result` is what `tool` returns (section 11). An inbox item's
/// envelope and receipt are only checked to be objects here: whoever reads
/// them runs the receipt checks (section 8.5).
fn is_output(tool: QueryTool, result: &Value) -> bool {
    let epoch = || get_str(result, "epoch").is_some_and(is_board_id);
    let every = |name: &str, ok: fn(&Value) -> bool| match get(result, name) {
        Some(Value::Array(items)) => items.iter().all(ok),
        _ => false,
    };
    match tool {
        QueryTool::Inbox => {
            has_members(result, &["cursor", "epoch", "items"])
                && epoch()
                && at_least(result, "cursor", 0)
                && every("items", |i| {
                    let object = |name| matches!(get(i, name), Some(Value::Object(_)));
                    has_members(i, &["dseq", "envelope", "receipt"])
                        && at_least(i, "dseq", 1)
                        && object("envelope")
                        && object("receipt")
                })
        }
        QueryTool::Ack => {
            has_members(result, &["cursor", "epoch"]) && epoch() && at_least(result, "cursor", 0)
        }
        QueryTool::Ready => {
            has_members(result, &["cards"])
                && every("cards", |c| {
                    has_members(c, &["generation", "id", "owner", "title"])
                        && get_str(c, "id").is_some_and(is_id)
                        && at_least(c, "generation", 1)
                        && get_str(c, "title").is_some()
                        && get_str(c, "owner").is_some_and(is_agent_id)
                })
        }
        QueryTool::GetCard => is_card(result),
        QueryTool::ListCards => {
            let Value::Object(members) = result else {
                return false;
            };
            members.iter().all(|(name, member)| match name.as_str() {
                "cards" => true,
                "next" => matches!(member, Value::String(id) if is_id(id)),
                _ => false,
            }) && every("cards", |c| {
                has_card_members(
                    c,
                    &["id", "state", "generation", "title", "owner"],
                    &["reviewer", "holder", "awaiting"],
                )
            })
        }
        QueryTool::Whoami => {
            has_members(result, &["agent", "board", "complete", "edges", "inbox"])
                && get_str(result, "agent").is_some_and(is_agent_id)
                && get_str(result, "board").is_some_and(is_board_id)
                && matches!(get(result, "complete"), Some(Value::Bool(_)))
                && every("edges", |e| {
                    has_members(e, &["action", "resource"])
                        && matches!(
                            (get_str(e, "action"), get_str(e, "resource")),
                            (Some(action), Some(resource)) if read::is_edge(action, resource)
                        )
                })
                && get(result, "inbox").is_some_and(|i| {
                    has_members(i, &["cursor", "waiting"])
                        && at_least(i, "cursor", 0)
                        && at_least(i, "waiting", 0)
                })
        }
        QueryTool::Home => false,
    }
}

/// Whether `v` is a whole card, as `get_card` returns one.
fn is_card(v: &Value) -> bool {
    has_card_members(
        v,
        &[
            "id",
            "state",
            "generation",
            "lease_epoch",
            "owner",
            "title",
            "prerequisites",
        ],
        &[
            "reviewer",
            "holder",
            "lease_expires_at",
            "awaiting",
            "body",
            "more_prerequisites",
        ],
    )
}

/// Whether `v` is a card with all of `required`, some of `optional` and no
/// other member, each with a value it may have.
fn has_card_members(v: &Value, required: &[&str], optional: &[&str]) -> bool {
    let Value::Object(members) = v else {
        return false;
    };
    required.iter().all(|name| get(v, name).is_some())
        && members.iter().all(|(name, member)| {
            if !required.contains(&name.as_str()) && !optional.contains(&name.as_str()) {
                return false;
            }
            let text = match member {
                Value::String(s) => Some(s.as_str()),
                _ => None,
            };
            match name.as_str() {
                "id" => text.is_some_and(is_id),
                "state" => text.is_some_and(is_card_state),
                "generation" => at_least(v, name, 1),
                "lease_epoch" | "lease_expires_at" => at_least(v, name, 0),
                "owner" | "reviewer" | "holder" => text.is_some_and(is_agent_id),
                "awaiting" => matches!(text, Some("input" | "review")),
                "title" => text.is_some(),
                "body" => matches!(member, Value::Object(_)),
                "prerequisites" => match member {
                    Value::Array(items) => items.iter().all(|p| {
                        has_members(p, &["card", "on_failure"])
                            && get_str(p, "card").is_some_and(is_id)
                            && matches!(get_str(p, "on_failure"), Some("block" | "cancel"))
                    }),
                    _ => false,
                },
                "more_prerequisites" => matches!(member, Value::Bool(true)),
                _ => false,
            }
        })
}

/// A `forward` or `query` that this machine sent, and whose reply it still
/// waits for (check 8).
#[derive(Debug, Clone, Copy)]
pub struct Request<'a> {
    pub kind: FrameType,
    /// The machine it was sent to.
    pub to: &'a str,
    pub board: &'a str,
    pub id: &'a str,
    /// The tool a query is for, if this version has it.
    pub tool: Option<QueryTool>,
}

/// Check 8: `frame` is the reply to `request`, and what it holds passes
/// [`verify_reply`].
pub fn check_reply(
    frame: &Frame,
    request: &Request<'_>,
    board_key: &str,
) -> std::result::Result<(), Dropped> {
    let answers = matches!(
        (request.kind, frame.kind),
        (FrameType::Forward, FrameType::Result) | (FrameType::Query, FrameType::Answer)
    );
    if !answers
        || frame.from != request.to
        || frame.re() != Some(request.id)
        || frame.board != request.board
    {
        return Err(Dropped::new(8, "not the reply to this request"));
    }
    verify_reply(frame, board_key, request.tool)
}

/// The rest of check 8, for a `result` or `answer` that [`check_reply`] has
/// matched to a request this machine sent to `frame.from`. `asked` is the query's
/// tool, `None` for a forward. A receipt must verify against the board key,
/// and so must a home record answered to a `home` query. Any other answer
/// must be what the tool asked returns. An error reply needs no signature.
pub fn verify_reply(
    frame: &Frame,
    board_key: &str,
    asked: Option<QueryTool>,
) -> std::result::Result<(), Dropped> {
    let check = |r: std::result::Result<(), String>| r.map_err(|e| Dropped::new(8, e));
    match (frame.kind, frame.reply(), asked) {
        (_, Some(Err(_)), _) => Ok(()),
        (FrameType::Result, Some(Ok(receipt)), None) => {
            check(verify_receipt(receipt, board_key, &frame.board))
        }
        (FrameType::Answer, Some(Ok(record)), Some(QueryTool::Home)) => check(
            crate::verify_home_record(&canonical(record), board_key, &frame.board).map(|_| ()),
        ),
        (FrameType::Answer, Some(Ok(result)), Some(tool)) => {
            if is_output(tool, result) {
                Ok(())
            } else {
                Err(Dropped::new(
                    8,
                    format!("result is not what {} returns", tool.as_str()),
                ))
            }
        }
        _ => Err(Dropped::new(8, "not the reply to this request")),
    }
}

/// Peer policy (section 12.5): may machine `machine` speak for `agent`?
/// `unauthenticated` when not.
pub(crate) fn check_peer(host: &mut dyn Host, machine: &str, agent: &str) -> Result<()> {
    if !is_key_id(machine) || !is_agent_id(agent) || !host.peer(machine, agent) {
        return Err(Refusal::new(
            "unauthenticated",
            "peer policy does not let this machine speak for this agent",
        )
        .into());
    }
    Ok(())
}

fn bad_request(path: &str, message: &str) -> crate::Error {
    Refusal::new("bad_request", message)
        .detail("path", path)
        .into()
}

fn only(args: &Value, allowed: &[&str]) -> Result<()> {
    let Value::Object(m) = args else {
        return Err(bad_request("args", "args must be an object"));
    };
    match m.iter().find(|(k, _)| !allowed.contains(&k.as_str())) {
        Some((k, _)) => Err(bad_request(k, "unknown argument")),
        None => Ok(()),
    }
}

impl<S: Signer> Board<S> {
    /// Run a `query` that names an agent (section 12.5): `inbox`, `ack`,
    /// `ready`, `get_card`, `list_cards` or `whoami` for `agent`, asked by
    /// machine `machine`. Peer policy runs first, so only a machine it allows
    /// learns that this version does not have `tool`. Returns what the tool
    /// returns (section 11), the `result` of the `answer`. An `inbox` stops early so the `answer` frame stays
    /// within the federation limit, and still returns one item when one
    /// waits. `ack` writes, so run it inside one host transaction.
    pub fn query(
        &self,
        host: &mut dyn Host,
        machine: &str,
        agent: &str,
        tool: &str,
        args: &Value,
    ) -> Result<Value> {
        self.not_moved(host)?;
        check_peer(host, machine, agent)?;
        let tool = QueryTool::parse(tool)
            .ok_or_else(|| bad_request("tool", "this home has no such tool to read with"))?;
        match tool {
            QueryTool::Inbox => {
                only(args, &["limit"])?;
                let limit = int_arg(args, "limit")?;
                self.inbox_within(host, agent, limit, Some(QUERY_INBOX_BYTES))?
                    .to_value()
            }
            QueryTool::Ready => {
                only(args, &["limit"])?;
                let limit = int_arg(args, "limit")?;
                let mut cards = self.ready(host, agent, limit)?;
                // Titles are free text up to the envelope limit, so keep the
                // answer within the frame as inbox does, measured on each
                // card's canonical bytes (escapes included). One card always
                // fits.
                let values: Vec<Value> = cards.iter().map(read::ReadyCard::to_value).collect();
                let fit = read::fit_list(&read::ready_value(&[]), &values);
                cards.truncate(fit.max(1));
                Ok(read::ready_value(&cards))
            }
            QueryTool::GetCard => {
                only(args, &["card_id"])?;
                let id = get_str(args, "card_id")
                    .ok_or_else(|| bad_request("card_id", "card_id must be a string"))?;
                self.get_card(host, agent, id)?.to_value()
            }
            QueryTool::ListCards => {
                only(args, &["role", "state", "after", "limit"])?;
                let query = read::CardListQuery::from_args(args)?;
                Ok(self.list_cards(host, agent, query)?.to_value())
            }
            QueryTool::Whoami => {
                only(args, &[])?;
                Ok(self.whoami(host, agent)?.to_value())
            }
            QueryTool::Ack => {
                only(args, &["epoch", "through"])?;
                let epoch = get_str(args, "epoch")
                    .ok_or_else(|| bad_request("epoch", "epoch must be a string"))?;
                let through = int_arg(args, "through")?
                    .filter(|t| *t >= 0)
                    .ok_or_else(|| {
                        bad_request("through", "through must be a non-negative integer")
                    })?;
                Ok(self.ack(host, agent, epoch, through)?.to_value())
            }
            QueryTool::Home => Err(bad_request(
                "tool",
                "a home query names no agent; the host answers it with its home record",
            )),
        }
    }
}
