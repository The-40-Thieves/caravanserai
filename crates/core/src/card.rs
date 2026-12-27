//! Card records, readiness and the transition table (spec/v1.md section 6).

use crate::envelope::TERMINAL;
use crate::{Host, Result, Sql};
use std::collections::{HashMap, VecDeque};

#[derive(Debug, Clone, PartialEq)]
pub struct Card {
    pub id: String,
    pub state: String,
    pub generation: i64,
    pub owner: String,
    pub reviewer: Option<String>,
    pub holder: Option<String>,
    pub lease_epoch: i64,
    pub lease_expires_at: Option<i64>,
    pub awaiting: Option<String>,
    pub title: String,
    pub body: Option<String>,
}

const COLUMNS: &str = "id, state, generation, owner, reviewer, holder, lease_epoch, lease_expires_at, awaiting, title, body";

fn opt(v: &Sql) -> Option<String> {
    v.text().map(str::to_owned)
}

impl Card {
    pub fn is_terminal(&self) -> bool {
        TERMINAL.contains(&self.state.as_str())
    }

    /// A lease has passed when the card has a holder and `now` is at or after
    /// `lease_expires_at` (section 6.1).
    pub fn lease_passed(&self, now: i64) -> bool {
        self.holder.is_some() && self.lease_expires_at.is_some_and(|t| now >= t)
    }

    pub fn clear_lease(&mut self) {
        self.holder = None;
        self.lease_expires_at = None;
    }

    pub fn load(host: &mut dyn Host, id: &str) -> Result<Option<Card>> {
        let rows = host.sql(
            &format!("SELECT {COLUMNS} FROM cards WHERE id = ?"),
            &[id.into()],
        )?;
        Ok(rows.into_iter().next().map(|r| Card {
            id: opt(&r[0]).unwrap_or_default(),
            state: opt(&r[1]).unwrap_or_default(),
            generation: r[2].int().unwrap_or_default(),
            owner: opt(&r[3]).unwrap_or_default(),
            reviewer: opt(&r[4]),
            holder: opt(&r[5]),
            lease_epoch: r[6].int().unwrap_or_default(),
            lease_expires_at: r[7].int(),
            awaiting: opt(&r[8]),
            title: opt(&r[9]).unwrap_or_default(),
            body: opt(&r[10]),
        }))
    }

    fn params(&self) -> Vec<Sql> {
        vec![
            self.id.as_str().into(),
            self.state.as_str().into(),
            self.generation.into(),
            self.owner.as_str().into(),
            self.reviewer.as_deref().into(),
            self.holder.as_deref().into(),
            self.lease_epoch.into(),
            self.lease_expires_at.into(),
            self.awaiting.as_deref().into(),
            self.title.as_str().into(),
            self.body.as_deref().into(),
        ]
    }

    pub fn insert(&self, host: &mut dyn Host) -> Result<()> {
        host.sql(
            &format!("INSERT INTO cards ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"),
            &self.params(),
        )?;
        Ok(())
    }

    /// Write the card back, but only over the row it was loaded from.
    /// `before` is the card as loaded; the update matches its generation,
    /// lease epoch and lease expiry, so even a heartbeat (which keeps the
    /// generation) cannot overwrite a row that moved in between. A moved row
    /// is a host failure, never a silent lost update.
    pub fn save(&self, host: &mut dyn Host, before: &Card) -> Result<()> {
        let mut p = self.params();
        let id = p.remove(0);
        p.push(id);
        p.push(before.generation.into());
        p.push(before.lease_epoch.into());
        p.push(before.lease_expires_at.map_or(Sql::Null, Sql::Int));
        let rows = host.sql(
            "UPDATE cards SET state = ?, generation = ?, owner = ?, reviewer = ?, holder = ?, lease_epoch = ?, \
             lease_expires_at = ?, awaiting = ?, title = ?, body = ? \
             WHERE id = ? AND generation = ? AND lease_epoch = ? AND lease_expires_at IS ? RETURNING id",
            &p,
        )?;
        if rows.is_empty() {
            return Err(crate::HostError(format!(
                "card {} changed underneath this write (expected generation {})",
                self.id, before.generation
            ))
            .into());
        }
        Ok(())
    }

    /// `(prerequisite, on_failure)` pairs, sorted by prerequisite.
    pub fn prerequisites(host: &mut dyn Host, id: &str) -> Result<Vec<(String, String)>> {
        // A negative LIMIT is none, and a number every host can carry exactly.
        Card::first_prerequisites(host, id, -1)
    }

    /// The first `limit` of [`Card::prerequisites`].
    pub fn first_prerequisites(
        host: &mut dyn Host,
        id: &str,
        limit: i64,
    ) -> Result<Vec<(String, String)>> {
        let rows = host.sql(
            "SELECT prerequisite, on_failure FROM card_edges WHERE card = ? ORDER BY prerequisite LIMIT ?",
            &[id.into(), limit.into()],
        )?;
        Ok(rows
            .into_iter()
            .map(|r| {
                (
                    opt(&r[0]).unwrap_or_default(),
                    opt(&r[1]).unwrap_or_default(),
                )
            })
            .collect())
    }

    /// Whether every prerequisite of `id` is `completed`.
    pub fn prerequisites_done(host: &mut dyn Host, id: &str) -> Result<bool> {
        let rows = host.sql(
            "SELECT 1 FROM card_edges e JOIN cards c ON c.id = e.prerequisite \
             WHERE e.card = ? AND c.state != 'completed' LIMIT 1",
            &[id.into()],
        )?;
        Ok(rows.is_empty())
    }

    /// Prerequisites of `id` that are not `completed`, with their states.
    pub fn unfinished_prerequisites(
        host: &mut dyn Host,
        id: &str,
    ) -> Result<Vec<(String, String)>> {
        let rows = host.sql(
            "SELECT e.prerequisite, c.state FROM card_edges e JOIN cards c ON c.id = e.prerequisite \
             WHERE e.card = ? AND c.state != 'completed' ORDER BY e.prerequisite",
            &[id.into()],
        )?;
        Ok(rows
            .into_iter()
            .map(|r| {
                (
                    opt(&r[0]).unwrap_or_default(),
                    opt(&r[1]).unwrap_or_default(),
                )
            })
            .collect())
    }

    /// Cards that have `id` as a `cancel` prerequisite, sorted by card ID as
    /// UTF-8 bytes (SQLite's BINARY collation).
    pub fn cancel_dependents(host: &mut dyn Host, id: &str) -> Result<Vec<String>> {
        let rows = host.sql(
            "SELECT card FROM card_edges WHERE prerequisite = ? AND on_failure = 'cancel' ORDER BY card",
            &[id.into()],
        )?;
        Ok(rows.into_iter().filter_map(|r| opt(&r[0])).collect())
    }
}

/// If making `card` depend on `prerequisite` closes a cycle, the path
/// `[card, prerequisite, ..., card]` (shortest, ties broken by card ID).
pub fn find_cycle(
    host: &mut dyn Host,
    card: &str,
    prerequisite: &str,
) -> Result<Option<Vec<String>>> {
    if card == prerequisite {
        return Ok(Some(vec![card.to_owned(), card.to_owned()]));
    }
    let mut parent: HashMap<String, String> = HashMap::new();
    let mut queue = VecDeque::from([prerequisite.to_owned()]);
    parent.insert(prerequisite.to_owned(), String::new());
    while let Some(at) = queue.pop_front() {
        for (next, _) in Card::prerequisites(host, &at)? {
            if parent.contains_key(&next) {
                continue;
            }
            parent.insert(next.clone(), at.clone());
            if next == card {
                let mut path = vec![card.to_owned()];
                let mut cur = at;
                loop {
                    path.push(cur.clone());
                    let p = parent.get(&cur).cloned().unwrap_or_default();
                    if p.is_empty() {
                        break;
                    }
                    cur = p;
                }
                path.push(card.to_owned());
                // path is [card, at, ..., prerequisite, card]; reverse the middle.
                let last = path.len() - 1;
                path[1..last].reverse();
                return Ok(Some(path));
            }
            queue.push_back(next);
        }
    }
    Ok(None)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Holder,
    Reviewer,
    Owner,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Holder => "holder",
            Role::Reviewer => "reviewer",
            Role::Owner => "owner",
        }
    }
}

/// One row of the transition table (section 6.5).
#[derive(Debug, Clone, Copy)]
pub struct Row {
    pub role: Role,
    /// Clears holder and lease expiry.
    pub clears_lease: bool,
    pub needs_reviewer: Option<bool>,
}

/// The row for `(from, awaiting) -> (to, to_awaiting)`, if the table has one.
pub fn transition_row(
    from: &str,
    awaiting: Option<&str>,
    to: &str,
    to_awaiting: Option<&str>,
) -> Option<Row> {
    let row = |role, clears_lease, needs_reviewer| {
        Some(Row {
            role,
            clears_lease,
            needs_reviewer,
        })
    };
    match (from, awaiting, to, to_awaiting) {
        (_, _, "canceled", _) if !TERMINAL.contains(&from) => row(Role::Owner, true, None),
        ("submitted", _, "rejected", _) => row(Role::Owner, true, None),
        ("working", _, "submitted", _) => row(Role::Holder, true, None),
        ("working", _, "input-required", Some("input")) => row(Role::Holder, false, None),
        ("working", _, "input-required", Some("review")) => row(Role::Holder, true, Some(true)),
        ("input-required", Some("input"), "working", _) => row(Role::Holder, false, None),
        ("input-required", Some("review"), "submitted", _) => row(Role::Reviewer, true, None),
        ("input-required", Some("review"), "completed", _) => row(Role::Reviewer, true, None),
        ("working", _, "completed", _) => row(Role::Holder, true, Some(false)),
        ("working", _, "failed", _) => row(Role::Holder, true, None),
        _ => None,
    }
}
