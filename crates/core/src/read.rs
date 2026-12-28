//! Reads: `inbox`, `ack`, `ready`, `get_card`, `list_cards` and `whoami`
//! (spec/v1.md sections 9.2 and 11), and `cards`, the card view behind the
//! outward A2A projection (section 13).

use crate::card::Card;
use crate::envelope::{BOARD, Kind, is_agent_id, is_card_state, is_id};
use crate::json::{as_int, canonical, get, n, obj, parse_stored, s};
use crate::schema::meta;
use crate::write::waiting;
use crate::{Board, EdgeList, Host, HostError, Refusal, Result, Signer, Sql};
use caravanserai_jcs::Value;

/// `inbox` stops once the items' canonical envelopes total this many bytes,
/// `ready` and `cards` once the cards' titles do.
pub const INBOX_BYTES: usize = 1_048_576;

/// The most canonical bytes a `get_card` answer takes. Its title and body
/// came in one envelope, so only prerequisites that `card.link` added can
/// pass it: the list is cut there. The same on every path, and small enough
/// for a federation `answer` frame (section 12.5). A `whoami` answer and a
/// page of `list_cards` keep to it too.
pub const CARD_BYTES: usize = crate::federation::QUERY_INBOX_BYTES;

/// More prerequisites than [`CARD_BYTES`] can hold, so `get_card` reads no
/// more: the shortest is `{"card":"x","on_failure":"block"}` and its comma.
const CARD_PREREQUISITES: i64 = CARD_BYTES as i64 / 34 + 1;

/// The bytes one inbox item's wire form adds to its envelope and receipt.
const ITEM_OVERHEAD: usize = 64;

#[derive(Debug, Clone, PartialEq)]
pub struct InboxItem {
    pub dseq: i64,
    /// Canonical stored envelope.
    pub envelope: String,
    /// Canonical receipt.
    pub receipt: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Inbox {
    pub epoch: String,
    pub cursor: i64,
    pub items: Vec<InboxItem>,
}

impl Inbox {
    /// The wire form. Fails only when a stored envelope or receipt is corrupt.
    pub fn to_value(&self) -> crate::Result<Value> {
        let mut items = Vec::with_capacity(self.items.len());
        for i in &self.items {
            items.push(obj([
                ("dseq", n(i.dseq)),
                ("envelope", Some(parse_stored(&i.envelope)?)),
                ("receipt", Some(parse_stored(&i.receipt)?)),
            ]));
        }
        Ok(obj([
            ("epoch", s(&self.epoch)),
            ("cursor", n(self.cursor)),
            ("items", Some(Value::Array(items))),
        ]))
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Ack {
    pub epoch: String,
    pub cursor: i64,
}

impl Ack {
    pub fn to_value(&self) -> Value {
        obj([("epoch", s(&self.epoch)), ("cursor", n(self.cursor))])
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ReadyCard {
    pub id: String,
    pub generation: i64,
    pub title: String,
    pub owner: String,
}

impl ReadyCard {
    pub(crate) fn to_value(&self) -> Value {
        obj([
            ("id", s(&self.id)),
            ("generation", n(self.generation)),
            ("title", s(&self.title)),
            ("owner", s(&self.owner)),
        ])
    }
}

pub fn ready_value(cards: &[ReadyCard]) -> Value {
    let cards = cards.iter().map(ReadyCard::to_value).collect();
    obj([("cards", Some(Value::Array(cards)))])
}

/// The whole record of one card, as `get_card` returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct FullCard {
    /// The record. A passed lease is already released, as in `ready`.
    pub card: Card,
    /// `(prerequisite, on_failure)`, by card ID as UTF-8 bytes. Of a list
    /// too long for an answer, only the first ones, still too many for it.
    pub prerequisites: Vec<(String, String)>,
}

impl FullCard {
    /// The wire form, at most [`CARD_BYTES`]: `more_prerequisites` is there,
    /// and true, only when the list was cut to fit. Fails only when the
    /// stored body is corrupt.
    pub fn to_value(&self) -> Result<Value> {
        let c = &self.card;
        let value = |prerequisites: Vec<Value>, more: bool| -> Result<Value> {
            Ok(obj([
                ("id", s(&c.id)),
                ("state", s(&c.state)),
                ("generation", n(c.generation)),
                ("lease_epoch", n(c.lease_epoch)),
                ("owner", s(&c.owner)),
                ("reviewer", c.reviewer.as_deref().and_then(s)),
                ("holder", c.holder.as_deref().and_then(s)),
                ("lease_expires_at", c.lease_expires_at.and_then(n)),
                ("awaiting", c.awaiting.as_deref().and_then(s)),
                ("title", s(&c.title)),
                ("body", c.body.as_deref().map(parse_stored).transpose()?),
                ("prerequisites", Some(Value::Array(prerequisites))),
                ("more_prerequisites", more.then_some(Value::Bool(true))),
            ]))
        };
        let edges: Vec<Value> = self
            .prerequisites
            .iter()
            .map(|(p, f)| obj([("card", s(p)), ("on_failure", s(f))]))
            .collect();
        if fit_list(&value(Vec::new(), false)?, &edges) == edges.len() {
            return value(edges, false);
        }
        let fit = fit_list(&value(Vec::new(), true)?, &edges);
        value(edges.into_iter().take(fit).collect(), true)
    }
}

/// How many of the first `items` fit in an answer of [`CARD_BYTES`] canonical
/// bytes. `bare` is the answer with an empty list in their place.
pub(crate) fn fit_list(bare: &Value, items: &[Value]) -> usize {
    let mut bytes = canonical(bare).len();
    items
        .iter()
        .take_while(|item| {
            // Each item with its comma; the first one has none.
            bytes += canonical(item).len() + 1;
            bytes <= CARD_BYTES + 1
        })
        .count()
}

/// The arguments of `list_cards`. Every member is optional.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CardListQuery<'a> {
    /// Only the cards the agent owns (`owner`), reviews (`reviewer`) or holds
    /// (`holder`), or those `ready` would list to it (`ready`).
    pub role: Option<&'a str>,
    /// Only cards in this state (as shown, so a passed lease is `submitted`).
    pub state: Option<&'a str>,
    /// The page cursor: only cards whose ID sorts after this one.
    pub after: Option<&'a str>,
    /// Page size: 1 to 200, default 50.
    pub limit: Option<i64>,
}

impl<'a> CardListQuery<'a> {
    /// The arguments as members of a JSON object. One of the wrong type is
    /// refused: to leave it out would return more cards than were asked for.
    pub fn from_args(args: &'a Value) -> Result<Self> {
        let text = |name: &str, message: &str| match get(args, name) {
            None => Ok(None),
            Some(Value::String(v)) => Ok(Some(v.as_str())),
            Some(_) => Err(bad_request(name, message)),
        };
        Ok(CardListQuery {
            limit: int_arg(args, "limit")?,
            role: text("role", ROLE)?,
            state: text("state", STATE)?,
            after: text("after", AFTER)?,
        })
    }
}

const ROLE: &str = "role must be owner, reviewer, holder or ready";
const STATE: &str = "state must be a card state";
const AFTER: &str = "after is not a card ID";

/// One card of a `list_cards` page. A passed lease is shown as released, as
/// in `get_card`, which has the rest of the card.
#[derive(Debug, Clone, PartialEq)]
pub struct ListedCard {
    pub id: String,
    pub state: String,
    pub generation: i64,
    pub title: String,
    pub owner: String,
    pub reviewer: Option<String>,
    pub holder: Option<String>,
    pub awaiting: Option<String>,
}

impl ListedCard {
    fn to_value(&self) -> Value {
        obj([
            ("id", s(&self.id)),
            ("state", s(&self.state)),
            ("generation", n(self.generation)),
            ("title", s(&self.title)),
            ("owner", s(&self.owner)),
            ("reviewer", self.reviewer.as_deref().and_then(s)),
            ("holder", self.holder.as_deref().and_then(s)),
            ("awaiting", self.awaiting.as_deref().and_then(s)),
        ])
    }
}

/// One page of `list_cards`.
#[derive(Debug, Clone, PartialEq)]
pub struct CardList {
    /// By card ID as UTF-8 bytes.
    pub cards: Vec<ListedCard>,
    /// Whether more cards follow this page.
    pub more: bool,
}

impl CardList {
    /// The wire form. `next` is there only when more cards follow, and is the
    /// ID of the last card of the page.
    pub fn to_value(&self) -> Value {
        let cards = self.cards.iter().map(ListedCard::to_value).collect();
        let last = self.cards.last().filter(|_| self.more);
        list_value(cards, last.map(|c| c.id.as_str()))
    }

    /// Cut the page to [`CARD_BYTES`]. One card always fits: its title came
    /// in one envelope.
    fn fit(mut self) -> Self {
        let cards: Vec<Value> = self.cards.iter().map(ListedCard::to_value).collect();
        if !self.more && fit_list(&list_value(Vec::new(), None), &cards) == cards.len() {
            return self;
        }
        // `next` is one of these IDs: leave room for the longest.
        let next = self.cards.iter().map(|c| c.id.as_str());
        let bare = list_value(Vec::new(), next.max_by_key(|id| id.len()));
        let fit = fit_list(&bare, &cards).max(1);
        self.more |= fit < cards.len();
        self.cards.truncate(fit);
        self
    }
}

fn list_value(cards: Vec<Value>, next: Option<&str>) -> Value {
    obj([
        ("cards", Some(Value::Array(cards))),
        ("next", next.and_then(s)),
    ])
}

/// What the board knows of one agent, as `whoami` returns it.
#[derive(Debug, Clone, PartialEq)]
pub struct Whoami {
    pub agent: String,
    pub board: String,
    /// The agent's inbox cursor, and how many deliveries are after it.
    pub cursor: i64,
    pub waiting: i64,
    /// The agent's edges, each once, by `action` and then `resource` as UTF-8
    /// bytes.
    pub policy: EdgeList,
}

impl Whoami {
    /// The wire form, at most [`CARD_BYTES`]: `complete` is false when the
    /// policy may have more edges, or when the list was cut to fit.
    pub fn to_value(&self) -> Value {
        let value = |edges: Vec<Value>, complete: bool| {
            obj([
                ("agent", s(&self.agent)),
                ("board", s(&self.board)),
                (
                    "inbox",
                    Some(obj([
                        ("cursor", n(self.cursor)),
                        ("waiting", n(self.waiting)),
                    ])),
                ),
                ("edges", Some(Value::Array(edges))),
                ("complete", Some(Value::Bool(complete))),
            ])
        };
        let mut edges: Vec<Value> = self
            .policy
            .edges
            .iter()
            .map(|e| obj([("action", s(&e.action)), ("resource", s(&e.resource))]))
            .collect();
        let complete = self.policy.complete;
        if fit_list(&value(Vec::new(), complete), &edges) == edges.len() {
            return value(edges, complete);
        }
        edges.truncate(fit_list(&value(Vec::new(), false), &edges));
        value(edges, false)
    }
}

/// Whether an edge has the form the policy gives it (see [`crate::Edge`]).
pub(crate) fn is_edge(action: &str, resource: &str) -> bool {
    let action = action.strip_prefix("send:").is_some_and(|a| {
        a == "*" || a == "card.notify" || Kind::parse(a).is_some_and(|k| !k.is_board())
    });
    action && (resource == "*" || resource == BOARD || is_agent_id(resource))
}

/// One card as `cards` shows it to one agent. A passed lease is shown as
/// released, exactly as `card.expire` would leave it (section 6.6), the way
/// `ready` counts it.
#[derive(Debug, Clone, PartialEq)]
pub struct CardView {
    pub id: String,
    pub state: String,
    pub generation: i64,
    pub title: String,
    pub owner: String,
    /// The board seq of the card's latest committed message: when it last
    /// changed, in board order. `cards` lists the most recent first.
    pub updated: i64,
    /// The rest of the record, for the card's parties only. `None` when the
    /// agent sees the card only because it is in the agent's `ready` list.
    pub party: Option<PartyView>,
}

/// What a card's parties (owner, reviewer, holder) see beyond `ready`.
#[derive(Debug, Clone, PartialEq)]
pub struct PartyView {
    pub lease_epoch: i64,
    pub reviewer: Option<String>,
    pub holder: Option<String>,
    pub awaiting: Option<String>,
}

/// Filters for `cards`. Every member is optional.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct CardQuery<'a> {
    /// Only this card.
    pub card: Option<&'a str>,
    /// Only cards in this state (as shown, so a passed lease is `submitted`).
    pub state: Option<&'a str>,
    /// The page cursor: only cards listed after this (`updated`, id) pair,
    /// that is with an older `updated`, or the same `updated` and an id that
    /// sorts after this one as UTF-8 bytes. Give both or neither.
    pub after_updated: Option<i64>,
    pub after: Option<&'a str>,
    /// Page size: 1 to 200, default 50.
    pub limit: Option<i64>,
}

/// One page of `cards`.
#[derive(Debug, Clone, PartialEq)]
pub struct Cards {
    pub cards: Vec<CardView>,
    /// Cards matching the query before paging (`after` and `limit` ignored).
    pub total: i64,
    /// Whether more cards follow this page.
    pub more: bool,
}

impl Cards {
    pub fn to_value(&self) -> Value {
        let cards = self
            .cards
            .iter()
            .map(|c| {
                let party = c.party.as_ref();
                obj([
                    ("id", s(&c.id)),
                    ("state", s(&c.state)),
                    ("generation", n(c.generation)),
                    ("title", s(&c.title)),
                    ("owner", s(&c.owner)),
                    ("updated", n(c.updated)),
                    ("lease_epoch", party.and_then(|p| n(p.lease_epoch))),
                    (
                        "reviewer",
                        party.and_then(|p| p.reviewer.as_deref()).and_then(s),
                    ),
                    (
                        "holder",
                        party.and_then(|p| p.holder.as_deref()).and_then(s),
                    ),
                    (
                        "awaiting",
                        party.and_then(|p| p.awaiting.as_deref()).and_then(s),
                    ),
                ])
            })
            .collect();
        obj([
            ("cards", Some(Value::Array(cards))),
            ("total", n(self.total)),
            ("more", Some(Value::Bool(self.more))),
        ])
    }
}

/// The cards one agent may see, with their shown columns. The board's
/// read tools already decide who sees which card, and this applies exactly
/// those rules, never more:
///
/// * `party`: the agent is the card's owner, reviewer or holder (a holder
///   whose lease has passed no longer holds it). These are the agents the
///   board delivers every change of the card to (section 9.1).
/// * `ready`: the card is in the agent's `ready` list (section 11): ready,
///   the agent has a `card.claim` edge, and does not review it. `ready` shows
///   id, generation, title and owner, so that is all this view shows.
///
/// Binds, in order: now, agent x 3, claim edge (0 or 1), agent.
const VISIBLE: &str = "WITH x AS (SELECT c.*, (c.holder IS NOT NULL AND c.lease_expires_at <= ?) AS passed FROM cards c), \
     v AS (SELECT x.id AS id, \
                  CASE WHEN x.passed THEN 'submitted' ELSE x.state END AS shown_state, \
                  CASE WHEN x.passed THEN x.generation + 1 ELSE x.generation END AS shown_generation, \
                  x.title AS title, x.owner AS owner, x.reviewer AS reviewer, \
                  COALESCE((SELECT MAX(m.seq) FROM messages m WHERE m.card = x.id), 0) AS updated, \
                  CASE WHEN x.passed THEN NULL ELSE x.holder END AS shown_holder, \
                  x.lease_epoch AS lease_epoch, \
                  CASE WHEN x.passed THEN NULL ELSE x.awaiting END AS shown_awaiting, \
                  (x.owner = ? OR x.reviewer IS ? OR (x.holder IS ? AND NOT x.passed)) AS party, \
                  (? AND ((x.state = 'submitted' AND x.holder IS NULL) OR x.passed) \
                     AND (x.reviewer IS NULL OR x.reviewer != ?) \
                     AND NOT EXISTS (SELECT 1 FROM card_edges e JOIN cards p ON p.id = e.prerequisite \
                                     WHERE e.card = x.id AND p.state != 'completed')) AS ready \
           FROM x) ";

/// The filter after VISIBLE. Binds: card x 2, state x 2.
const MATCHING: &str =
    "WHERE (v.party OR v.ready) AND (? IS NULL OR v.id = ?) AND (? IS NULL OR v.shown_state = ?)";

/// The cards of `list_cards`: those `get_card` shows the agent, as it shows
/// them, by ID. One pass over the cards after the cursor, in the order of the
/// primary key, so without a sort. The four roles are each on or off.
///
/// Binds, in order: now, after, state x 2, then for owner, reviewer, holder
/// and ready whether it counts (0 or 1) and the agent, and the row limit.
const LISTED: &str = "WITH x AS (SELECT c.id AS id, c.state AS state, c.generation AS generation, c.title AS title, \
                  c.owner AS owner, c.reviewer AS reviewer, c.holder AS holder, c.awaiting AS awaiting, \
                  (c.holder IS NOT NULL AND c.lease_expires_at <= ?) AS passed \
           FROM cards c WHERE c.id > ?), \
     v AS (SELECT x.id AS id, x.title AS title, x.owner AS owner, x.reviewer AS reviewer, \
                  CASE WHEN x.passed THEN 'submitted' ELSE x.state END AS shown_state, \
                  CASE WHEN x.passed THEN x.generation + 1 ELSE x.generation END AS shown_generation, \
                  CASE WHEN x.passed THEN NULL ELSE x.holder END AS shown_holder, \
                  CASE WHEN x.passed THEN NULL ELSE x.awaiting END AS shown_awaiting, \
                  ((x.state = 'submitted' AND x.holder IS NULL) OR x.passed) AS open \
           FROM x) \
     SELECT v.id, v.shown_state, v.shown_generation, length(CAST(v.title AS BLOB)), \
            v.owner, v.reviewer, v.shown_holder, v.shown_awaiting \
     FROM v \
     WHERE (? IS NULL OR v.shown_state = ?) \
       AND ((? AND v.owner = ?) OR (? AND v.reviewer IS ?) OR (? AND v.shown_holder IS ?) \
         OR (? AND v.open AND (v.reviewer IS NULL OR v.reviewer != ?) \
             AND NOT EXISTS (SELECT 1 FROM card_edges e JOIN cards p ON p.id = e.prerequisite \
                             WHERE e.card = v.id AND p.state != 'completed'))) \
     ORDER BY v.id LIMIT ?";

fn bad_request(path: &str, message: &str) -> crate::Error {
    Refusal::new("bad_request", message)
        .detail("path", path)
        .into()
}

fn check_agent(agent: &str) -> Result<()> {
    if is_agent_id(agent) {
        Ok(())
    } else {
        Err(Refusal::new("unauthenticated", "token subject is not an agent_id").into())
    }
}

/// `limit`: 1 to 200, default 50.
pub fn limit(v: Option<i64>) -> Result<i64> {
    match v {
        None => Ok(50),
        Some(l) if (1..=200).contains(&l) => Ok(l),
        Some(_) => Err(bad_request("limit", "limit must be from 1 to 200")),
    }
}

/// An optional integer argument.
pub(crate) fn int_arg(args: &Value, name: &str) -> Result<Option<i64>> {
    match get(args, name) {
        None => Ok(None),
        Some(v) => as_int(v)
            .map(Some)
            .ok_or_else(|| bad_request(name, &format!("{name} must be an integer"))),
    }
}

fn check_state(state: Option<&str>) -> Result<()> {
    if state.is_none_or(is_card_state) {
        Ok(())
    } else {
        Err(bad_request("state", STATE))
    }
}

/// Whether `role` is a view of the cards that `list_cards` has.
pub fn is_card_role(role: &str) -> bool {
    matches!(role, "owner" | "reviewer" | "holder" | "ready")
}

/// How many of the first rows fit when `over` tells, row by row, whether the
/// page has passed its cap with that row in it. The first row always fits.
fn fitting<'a>(
    rows: impl IntoIterator<Item = &'a Vec<Sql>>,
    mut over: impl FnMut(&'a Vec<Sql>) -> bool,
) -> usize {
    rows.into_iter()
        .enumerate()
        .take_while(|(i, r)| !over(r) || *i == 0)
        .count()
}

/// The byte length a query selected, 0 when it is not an integer.
fn length(v: &Sql) -> usize {
    v.int().unwrap_or_default().max(0) as usize
}

/// A text column as a JSON string.
fn sql_text(v: &Sql) -> Value {
    Value::String(v.text().unwrap_or_default().to_owned())
}

/// The titles of `ids`, in the same order.
fn titles(host: &mut dyn Host, ids: Vec<Value>) -> Result<Vec<String>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let count = ids.len();
    let rows = host.sql(
        "SELECT c.title FROM json_each(?) j JOIN cards c ON c.id = j.value ORDER BY j.key",
        &[canonical(&Value::Array(ids)).into()],
    )?;
    if rows.len() != count {
        return Err(HostError("a listed card has no row".to_owned()).into());
    }
    Ok(rows
        .iter()
        .map(|r| r[0].text().unwrap_or_default().to_owned())
        .collect())
}

fn cursor(host: &mut dyn Host, agent: &str) -> Result<i64> {
    let rows = host.sql(
        "SELECT cursor FROM cursors WHERE agent = ?",
        &[agent.into()],
    )?;
    Ok(rows
        .first()
        .and_then(|r| r.first())
        .and_then(Sql::int)
        .unwrap_or(0))
}

impl<S: Signer> Board<S> {
    /// Deliveries after the agent's stored cursor. Does not move the cursor.
    pub fn inbox(&self, host: &mut dyn Host, agent: &str, limit_: Option<i64>) -> Result<Inbox> {
        self.inbox_within(host, agent, limit_, None)
    }

    /// [`Board::inbox`], stopping early once the items' wire form would
    /// pass `budget` bytes. At least one item is returned when one waits.
    pub(crate) fn inbox_within(
        &self,
        host: &mut dyn Host,
        agent: &str,
        limit_: Option<i64>,
        budget: Option<usize>,
    ) -> Result<Inbox> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(limit_)?;
        let epoch = meta(host, "epoch")?.unwrap_or_default();
        let cursor = cursor(host, agent)?;
        // Sizes first, so only the rows that fit ever leave the store: a
        // full page of large envelopes is many times the cap.
        let sizes = host.sql(
            "SELECT length(CAST(m.envelope AS BLOB)), length(CAST(r.body AS BLOB)) \
             FROM deliveries d \
             JOIN messages m ON m.seq = d.seq JOIN receipts r ON r.seq = d.seq \
             WHERE d.recipient = ? AND d.dseq > ? ORDER BY d.dseq LIMIT ?",
            &[agent.into(), cursor.into(), limit.into()],
        )?;
        let (mut bytes, mut wire) = (0, 0);
        let fit = fitting(&sizes, |r| {
            let (envelope, receipt) = (length(&r[0]), length(&r[1]));
            bytes += envelope;
            // `{"dseq":N,"envelope":E,"receipt":R},` is at most this much
            // more than E and R: dseq has at most 16 digits.
            wire += envelope + receipt + ITEM_OVERHEAD;
            bytes > INBOX_BYTES || budget.is_some_and(|b| wire > b)
        });
        let rows = if fit == 0 {
            Vec::new()
        } else {
            host.sql(
                "SELECT d.dseq, m.envelope, r.body FROM deliveries d \
                 JOIN messages m ON m.seq = d.seq JOIN receipts r ON r.seq = d.seq \
                 WHERE d.recipient = ? AND d.dseq > ? ORDER BY d.dseq LIMIT ?",
                &[agent.into(), cursor.into(), (fit as i64).into()],
            )?
        };
        let text = |v: &Sql| v.text().unwrap_or_default().to_owned();
        let items = rows
            .iter()
            .map(|r| InboxItem {
                dseq: r[0].int().unwrap_or_default(),
                envelope: text(&r[1]),
                receipt: text(&r[2]),
            })
            .collect();
        Ok(Inbox {
            epoch,
            cursor,
            items,
        })
    }

    /// Move the agent's cursor to `through`. Writes no envelope or receipt.
    pub fn ack(&self, host: &mut dyn Host, agent: &str, epoch: &str, through: i64) -> Result<Ack> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let current = meta(host, "epoch")?.unwrap_or_default();
        if epoch != current {
            return Err(Refusal::new(
                "stale_epoch",
                "the delivery store was rebuilt; resync from the inbox",
            )
            .detail("current", current.as_str())
            .into());
        }
        let cursor = cursor(host, agent)?;
        let rows = host.sql(
            "SELECT COALESCE(MAX(dseq), 0) FROM deliveries WHERE recipient = ?",
            &[agent.into()],
        )?;
        let max = rows
            .first()
            .and_then(|r| r.first())
            .and_then(Sql::int)
            .unwrap_or(0);
        if through < cursor || through > max {
            return Err(bad_request(
                "through",
                "through must be from the current cursor to the highest delivered dseq",
            ));
        }
        // The check above and this write are one statement's worth of
        // guarantee: the upsert only moves the cursor forward, so an ack that
        // raced past this one can never be undone by it.
        let moved = host.sql(
            "INSERT INTO cursors (agent, cursor) VALUES (?, ?) \
             ON CONFLICT (agent) DO UPDATE SET cursor = excluded.cursor \
             WHERE excluded.cursor >= cursors.cursor RETURNING cursor",
            &[agent.into(), through.into()],
        )?;
        if moved.is_empty() {
            // Passed the check above, so another ack moved the cursor past
            // `through` in between. Same code (section 10 has no race code),
            // but say what happened: the agent's reads are already ahead.
            return Err(bad_request(
                "through",
                "another ack already moved the cursor past through; read the inbox again",
            ));
        }
        Ok(Ack {
            epoch: current,
            cursor: through,
        })
    }

    /// The cards `agent` may see (see [`VISIBLE`]), most recently updated
    /// first (then by card ID as UTF-8 bytes), one page at a time. A lease
    /// that passed without a `card.expire` does not count as an update. Read-only: a passed lease is shown as
    /// released but not expired. A page ends early, with `more` set, once its
    /// titles pass [`INBOX_BYTES`]; it always holds at least one card.
    pub fn cards(&self, host: &mut dyn Host, agent: &str, query: CardQuery<'_>) -> Result<Cards> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(query.limit)?;
        if query.after.is_some() != query.after_updated.is_some() {
            return Err(bad_request("after", "after and after_updated go together"));
        }
        check_state(query.state)?;
        let now = host.now();
        let claim = i64::from(host.edge(agent, BOARD, "card.claim"));
        let mut params: Vec<Sql> = vec![
            now.into(),
            agent.into(),
            agent.into(),
            agent.into(),
            claim.into(),
            agent.into(),
            query.card.into(),
            query.card.into(),
            query.state.into(),
            query.state.into(),
        ];
        let total = host
            .sql(
                &format!("{VISIBLE}SELECT COUNT(*) FROM v {MATCHING}"),
                &params,
            )?
            .first()
            .and_then(|r| r.first())
            .and_then(Sql::int)
            .unwrap_or(0);
        params.push(query.after_updated.map_or(Sql::Null, Sql::Int));
        params.push(query.after_updated.map_or(Sql::Null, Sql::Int));
        params.push(query.after_updated.map_or(Sql::Null, Sql::Int));
        params.push(query.after.into());
        params.push((limit + 1).into());
        let mut rows = host.sql(
            &format!(
                "{VISIBLE}SELECT v.id, v.shown_state, v.shown_generation, length(CAST(v.title AS BLOB)), v.owner, v.party, \
                 v.lease_epoch, v.reviewer, v.shown_holder, v.shown_awaiting, v.updated FROM v {MATCHING} \
                 AND (? IS NULL OR v.updated < ? OR (v.updated = ? AND v.id > ?)) \
                 ORDER BY v.updated DESC, v.id LIMIT ?"
            ),
            &params,
        )?;
        let mut bytes = 0;
        let fit = fitting(rows.iter().take(limit as usize), |r| {
            bytes += length(&r[3]);
            bytes > INBOX_BYTES
        });
        let more = rows.len() > fit;
        rows.truncate(fit);
        let titles = titles(host, rows.iter().map(|r| sql_text(&r[0])).collect())?;
        let text = |v: &Sql| v.text().map(str::to_owned);
        let cards = rows
            .iter()
            .zip(titles)
            .map(|(r, title)| CardView {
                id: text(&r[0]).unwrap_or_default(),
                state: text(&r[1]).unwrap_or_default(),
                generation: r[2].int().unwrap_or_default(),
                title,
                owner: text(&r[4]).unwrap_or_default(),
                updated: r[10].int().unwrap_or_default(),
                party: (r[5].int() == Some(1)).then(|| PartyView {
                    lease_epoch: r[6].int().unwrap_or_default(),
                    reviewer: text(&r[7]),
                    holder: text(&r[8]),
                    awaiting: text(&r[9]),
                }),
            })
            .collect();
        Ok(Cards { cards, total, more })
    }

    /// The whole record of card `id`, for its parties (owner, reviewer and
    /// holder) and for an agent that `ready` lists it to: whoever may claim
    /// the card now could see all of it as its holder, so it may look first.
    /// Like `ready`, this does not ask the approval gate.
    /// A passed lease is shown as released, as `ready` counts it, but not
    /// expired: this only reads. A card the agent may not see is
    /// `unknown_card`, exactly like one that does not exist.
    pub fn get_card(&self, host: &mut dyn Host, agent: &str, id: &str) -> Result<FullCard> {
        self.not_moved(host)?;
        check_agent(agent)?;
        if !is_id(id) {
            return Err(bad_request("card_id", "card_id is not a card ID"));
        }
        let unknown = || Refusal::new("unknown_card", format!("no card {id}")).detail("card", id);
        let mut card = Card::load(host, id)?.ok_or_else(unknown)?;
        if card.lease_passed(host.now()) {
            // As `card.expire` would leave it (section 6.6).
            card.state = "submitted".to_owned();
            card.generation += 1;
            card.awaiting = None;
            card.clear_lease();
        }
        let party = |a: &Option<String>| a.as_deref() == Some(agent);
        let seen = card.owner == agent
            || party(&card.reviewer)
            || party(&card.holder)
            || (card.state == "submitted"
                && card.holder.is_none()
                && host.edge(agent, BOARD, "card.claim")
                && Card::prerequisites_done(host, id)?);
        if !seen {
            return Err(unknown().into());
        }
        Ok(FullCard {
            prerequisites: Card::first_prerequisites(host, id, CARD_PREREQUISITES)?,
            card,
        })
    }

    /// The cards [`Board::get_card`] would show `agent`, by card ID as UTF-8
    /// bytes, one page at a time (see [`LISTED`]). A passed lease is shown as
    /// released but not expired: this only reads. An ID never changes, so a
    /// walk skips and repeats no card that matches all along. A page ends
    /// early once it would pass [`CARD_BYTES`]; it always holds at least one
    /// card. Whether `after` names a card is not told.
    pub fn list_cards(
        &self,
        host: &mut dyn Host,
        agent: &str,
        query: CardListQuery<'_>,
    ) -> Result<CardList> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(query.limit)?;
        if !query.role.is_none_or(is_card_role) {
            return Err(bad_request("role", ROLE));
        }
        check_state(query.state)?;
        if !query.after.is_none_or(is_id) {
            return Err(bad_request("after", AFTER));
        }
        let on = |role: &str| query.role.is_none_or(|r| r == role);
        let ready = on("ready") && host.edge(agent, BOARD, "card.claim");
        if query.role == Some("ready") && !ready {
            return Ok(CardList {
                cards: Vec::new(),
                more: false,
            });
        }
        let mut params: Vec<Sql> = vec![
            host.now().into(),
            query.after.unwrap_or_default().into(),
            query.state.into(),
            query.state.into(),
        ];
        for on in [on("owner"), on("reviewer"), on("holder"), ready] {
            params.extend([i64::from(on).into(), agent.into()]);
        }
        params.push((limit + 1).into());
        let mut rows = host.sql(LISTED, &params)?;
        let mut bytes = 0;
        let fit = fitting(rows.iter().take(limit as usize), |r| {
            bytes += length(&r[3]);
            bytes > CARD_BYTES
        });
        let more = rows.len() > fit;
        rows.truncate(fit);
        let titles = titles(host, rows.iter().map(|r| sql_text(&r[0])).collect())?;
        let text = |v: &Sql| v.text().map(str::to_owned);
        let cards = rows
            .iter()
            .zip(titles)
            .map(|(r, title)| ListedCard {
                id: text(&r[0]).unwrap_or_default(),
                state: text(&r[1]).unwrap_or_default(),
                generation: r[2].int().unwrap_or_default(),
                title,
                owner: text(&r[4]).unwrap_or_default(),
                reviewer: text(&r[5]),
                holder: text(&r[6]),
                awaiting: text(&r[7]),
            })
            .collect();
        Ok(CardList { cards, more }.fit())
    }

    /// What the board knows of `agent`: its place in its inbox and its own
    /// policy edges. Writes nothing. An edge that has not the form of one is
    /// a broken policy, so the call fails: a wrong list is worse than none.
    pub fn whoami(&self, host: &mut dyn Host, agent: &str) -> Result<Whoami> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let cursor = cursor(host, agent)?;
        let waiting = waiting(host, agent)?;
        let mut policy = host.edges(agent)?;
        if !policy.edges.iter().all(|e| is_edge(&e.action, &e.resource)) {
            return Err(HostError("host sent a malformed edge list".to_owned()).into());
        }
        policy.edges.sort_unstable();
        policy.edges.dedup();
        Ok(Whoami {
            agent: agent.to_owned(),
            board: self.id.clone(),
            cursor,
            waiting,
            policy,
        })
    }

    /// Ready cards the agent may claim and does not review, by card ID as
    /// UTF-8 bytes. Passed leases count as released. The list ends early once
    /// its titles pass [`INBOX_BYTES`]; it always holds at least one card.
    pub fn ready(
        &self,
        host: &mut dyn Host,
        agent: &str,
        limit_: Option<i64>,
    ) -> Result<Vec<ReadyCard>> {
        self.not_moved(host)?;
        check_agent(agent)?;
        let limit = limit(limit_)?;
        if !host.edge(agent, BOARD, "card.claim") {
            return Ok(Vec::new());
        }
        let now = host.now();
        let mut rows = host.sql(
            "SELECT c.id, \
                    CASE WHEN c.holder IS NULL THEN c.generation ELSE c.generation + 1 END, \
                    length(CAST(c.title AS BLOB)), c.owner FROM cards c \
             WHERE ((c.state = 'submitted' AND c.holder IS NULL) \
                    OR (c.holder IS NOT NULL AND c.lease_expires_at <= ?)) \
               AND (c.reviewer IS NULL OR c.reviewer != ?) \
               AND NOT EXISTS (SELECT 1 FROM card_edges e JOIN cards p ON p.id = e.prerequisite \
                               WHERE e.card = c.id AND p.state != 'completed') \
             ORDER BY c.id LIMIT ?",
            &[now.into(), agent.into(), limit.into()],
        )?;
        let mut bytes = 0;
        rows.truncate(fitting(&rows, |r| {
            bytes += length(&r[2]);
            bytes > INBOX_BYTES
        }));
        let titles = titles(host, rows.iter().map(|r| sql_text(&r[0])).collect())?;
        Ok(rows
            .into_iter()
            .zip(titles)
            .map(|(r, title)| ReadyCard {
                id: r[0].text().unwrap_or_default().to_owned(),
                generation: r[1].int().unwrap_or_default(),
                title,
                owner: r[3].text().unwrap_or_default().to_owned(),
            })
            .collect())
    }
}
