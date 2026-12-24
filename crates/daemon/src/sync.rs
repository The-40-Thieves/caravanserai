//! Reading an agent's inbox and handing new deliveries on.
//!
//! A wake event only says "look at the inbox" (section 9.3). [`sync`] calls
//! `inbox`, keeps the deliveries above the highest `dseq` already handed
//! on, passes them to a [`Dispatcher`], and stores the new highest `dseq`.
//!
//! The daemon never calls `ack`. Acking is the woken session's job
//! (THE-1927). `inbox` has no start parameter: it always reads after the
//! board's stored cursor (section 9.2). So while more than [`INBOX_LIMIT`]
//! deliveries are unacked, the daemon sees only the first ones, and the
//! rest reach the dispatcher once the agent acks. A sync that hits that
//! limit logs a warning, so it is never silent, and [`SyncReport::pending`]
//! tells the caller to read again later, as an ack emits no wake event.
//!
//! A session may ack a delivery before the daemon has read it. So a page a
//! session reads through the MCP proxy is looked at for ended leases too, with
//! the same code as here.
//!
//! The page and every receipt on it are checked first ([`crate::receipts`]).
//! A page that fails a check is not dispatched, and the sync fails with
//! [`SyncError::Receipt`], which stops the board.

use std::io::Write as _;

use caravanserai_core::is_board_id;
use serde::Serialize;

use crate::BoxFut;
use crate::api::{ApiError, BoardApi, InboxItem};
use crate::events::Event;
use crate::receipts::Bad;
use crate::store::{Pickup, Store, StoreError};

/// Whose deliveries a dispatch carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Recipient<'a> {
    pub board: &'a str,
    pub agent: &'a str,
    /// The delivery epoch the items belong to.
    pub epoch: &'a str,
    /// The board's home the inbox was read from.
    pub home: &'a str,
}

/// Why a dispatch failed, and how far it got first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchError {
    /// The highest `dseq` handed on before the failure, if any. The sync
    /// stores it, so those items are not handed on again.
    pub through: Option<i64>,
    pub message: String,
}

impl From<String> for DispatchError {
    fn from(message: String) -> Self {
        DispatchError {
            through: None,
            message,
        }
    }
}

/// Where new deliveries go.
pub trait Dispatcher: Send + Sync {
    /// Hand on deliveries in `dseq` order. An error leaves the stored `dseq`
    /// at [`DispatchError::through`], so the items after it come again on
    /// the next sync.
    fn deliver<'a>(
        &'a self,
        to: Recipient<'a>,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>>;

    /// Whether deliveries handed on for this agent may still wait for their
    /// wake to start when [`Dispatcher::deliver`] returns. Then the
    /// dispatcher records each start with [`Store::set_started`], and a
    /// daemon that starts again hands the waiting ones on again. Otherwise
    /// handing on is all there is, and the sync records it.
    fn queues(&self, to: Recipient<'_>) -> bool {
        let _ = to;
        false
    }

    /// Stop the agent's run on `card`, if one is going, because the lease of
    /// the claim at `seq` moved on (F-09), unless the run holds a newer one.
    /// Returns whether a run was stopped. Dispatchers that start no runs stop
    /// nothing.
    fn stop(&self, to: Recipient<'_>, card: &str, seq: i64) -> bool {
        let _ = (to, card, seq);
        false
    }
}

/// The default dispatcher: one JSON line per delivery on stdout, and
/// nothing else. Logs go to stderr.
#[derive(Debug, Clone, Copy, Default)]
pub struct StdoutDispatcher;

/// One line written by [`StdoutDispatcher`].
#[derive(Debug, Serialize)]
pub struct DispatchLine<'a> {
    pub board: &'a str,
    pub agent: &'a str,
    pub epoch: &'a str,
    pub dseq: i64,
    pub kind: Option<&'a str>,
    pub card: Option<&'a str>,
    pub message_id: Option<&'a str>,
}

impl<'a> DispatchLine<'a> {
    pub fn new(board: &'a str, agent: &'a str, epoch: &'a str, item: &'a InboxItem) -> Self {
        DispatchLine {
            board,
            agent,
            epoch,
            dseq: item.dseq,
            kind: item.kind(),
            card: item.card(),
            message_id: item.message_id(),
        }
    }
}

impl Dispatcher for StdoutDispatcher {
    fn deliver<'a>(
        &'a self,
        to: Recipient<'a>,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        Box::pin(async move {
            // One line at a time, so a failure reports the lines already
            // written and the next sync does not write them again.
            let mut out = std::io::stdout().lock();
            let mut through = None;
            for item in items {
                let fail = |message: String| DispatchError { through, message };
                let mut line =
                    serde_json::to_string(&DispatchLine::new(to.board, to.agent, to.epoch, item))
                        .map_err(|e| fail(e.to_string()))?;
                line.push('\n');
                out.write_all(line.as_bytes())
                    .and_then(|()| out.flush())
                    .map_err(|e| fail(format!("stdout: {e}")))?;
                through = Some(item.dseq);
            }
            Ok(())
        })
    }
}

/// What one sync did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncReport {
    pub epoch: String,
    /// How many deliveries went to the dispatcher.
    pub dispatched: usize,
    /// The highest `dseq` handed on so far in this epoch.
    pub highest: i64,
    /// The delivery epoch differed from the stored one, so local state was
    /// treated as stale.
    pub new_epoch: bool,
    /// How many deliveries the page held, new or not. While it is above
    /// zero the board may hold more past the page, so read again later.
    pub pending: usize,
    /// The page held [`INBOX_LIMIT`] items, so deliveries past it are hidden
    /// until the agent acks.
    pub full: bool,
}

/// Why a sync failed.
#[derive(Debug, Clone, PartialEq)]
pub enum SyncError {
    Api(ApiError),
    Store(StoreError),
    Dispatch(String),
    /// The page's delivery epoch is not a ULID (spec 9.2). Nothing on the page
    /// is stored or dispatched, and the epoch's text is not logged.
    BadEpoch,
    /// The page or a receipt on it failed a check. Nothing on the page is
    /// dispatched; the board cannot be trusted any more.
    Receipt(Bad),
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncError::Api(e) => write!(f, "inbox: {e}"),
            SyncError::Store(e) => e.fmt(f),
            SyncError::Dispatch(e) => write!(f, "dispatch: {e}"),
            SyncError::BadEpoch => {
                f.write_str("inbox: the home's delivery epoch is not a ULID; skipped the page")
            }
            SyncError::Receipt(bad) => bad.fmt(f),
        }
    }
}

impl std::error::Error for SyncError {}

impl From<StoreError> for SyncError {
    fn from(e: StoreError) -> Self {
        SyncError::Store(e)
    }
}

/// The most deliveries one `inbox` call returns: the schema's maximum.
pub const INBOX_LIMIT: u32 = 200;

/// Read `agent`'s inbox on `board`, through the board's home `home`, check
/// its receipts against `board_key` (the ticket's), and dispatch what is
/// new.
pub async fn sync(
    store: &Store,
    api: &dyn BoardApi,
    dispatcher: &dyn Dispatcher,
    board: &str,
    board_key: &str,
    agent: &str,
    home: &str,
) -> Result<SyncReport, SyncError> {
    let noted = crate::receipts::noted(store, board, agent).await?;
    let page = api.inbox(Some(INBOX_LIMIT)).await.map_err(SyncError::Api)?;
    // The epoch reaches the wake prompt, so it must be a ULID and nothing
    // else: a home is trusted for its board, but not to put free text in
    // front of the agent.
    if !is_board_id(&page.epoch) {
        return Err(SyncError::BadEpoch);
    }
    // This also makes sure the items are in `dseq` order, which the rest
    // relies on.
    let seen = crate::receipts::read_page(&page.items, board, board_key, agent)
        .map_err(SyncError::Receipt)?;
    let (b, a, e) = (board.to_owned(), agent.to_owned(), page.epoch.clone());
    store
        .call(move |s| s.check_receipts_from(&b, &a, &e, noted.as_ref(), &seen))
        .await?
        .map_err(SyncError::Receipt)?;
    let pending = page.items.len();
    let full = pending >= INBOX_LIMIT as usize;
    let (b, a) = (board.to_owned(), agent.to_owned());
    let stored = store.call(move |s| s.dispatched(&b, &a)).await?;
    let (mut highest, new_epoch) = match &stored {
        Some(d) if d.epoch == page.epoch => (d.dseq, false),
        Some(d) => {
            tracing::warn!(
                board,
                agent,
                old = %d.epoch,
                new = %page.epoch,
                "the delivery epoch changed: local state is stale, resyncing from the inbox"
            );
            (0, true)
        }
        None => (0, true),
    };
    let fresh: Vec<InboxItem> = page
        .items
        .into_iter()
        .filter(|i| i.dseq > highest)
        .collect();
    let dispatched = fresh.len();
    if full {
        tracing::warn!(
            board,
            agent,
            limit = INBOX_LIMIT,
            dispatched,
            "the inbox page is full of unacked deliveries; newer ones reach the dispatcher only after the agent acks"
        );
    }
    let to = Recipient {
        board,
        agent,
        epoch: &page.epoch,
        home,
    };
    // Before the new deliveries go on: stop the run on any card they show
    // this agent has lost, so the stale run ends before the agent is woken
    // with the news (F-09). A store error here ends the sync before the
    // cursor moves: going on would hand on the delivery that proves the
    // lease is gone, and no later sync would see it again to stop the run.
    stop_lost_runs(store, board, agent, &fresh, &|lost| {
        dispatcher.stop(to, &lost.card, lost.seq)
    })
    .await?;
    let base = highest;
    let mut failed = None;
    if let Some(last) = fresh.last() {
        match dispatcher.deliver(to, &fresh).await {
            Ok(()) => highest = last.dseq,
            Err(e) => {
                // Keep what was handed on before the failure.
                if let Some(t) = e.through.filter(|t| *t > highest && *t <= last.dseq) {
                    highest = t;
                }
                failed = Some(e.message);
            }
        }
    }
    // Logged before the cursor is stored: a crash between the two logs a
    // delivery twice (the same board, agent, epoch and dseq) rather than
    // never. A delivery handed on again after a failed store is logged
    // again, as it is dispatched again.
    let events = store.events();
    if events.is_on() {
        for i in fresh.iter().filter(|i| i.dseq > base && i.dseq <= highest) {
            events.record(&Event::delivered(board, agent, &page.epoch, i));
        }
    }
    // Store what was handed on. A new epoch is stored even with nothing new,
    // unless the dispatch failed before handing anything on: then nothing
    // changes, and the next sync starts over.
    if highest > base || (new_epoch && failed.is_none()) {
        let (b, a, e) = (board.to_owned(), agent.to_owned(), page.epoch.clone());
        let queues = dispatcher.queues(to);
        let stored = store
            .call(move |s| {
                if !queues {
                    s.set_started(&b, &a, &e, highest)?;
                }
                s.set_dispatched(&b, &a, &e, highest)
            })
            .await;
        if let Err(e) = stored {
            // The store error is returned; a dispatch failure in the same
            // sync is logged so it is not lost behind it.
            if let Some(message) = &failed {
                tracing::error!(%board, %agent, error = %message, "a dispatch also failed in this sync");
            }
            return Err(e.into());
        }
    }
    if let Some(message) = failed {
        return Err(SyncError::Dispatch(message));
    }
    Ok(SyncReport {
        epoch: page.epoch,
        dispatched,
        highest,
        new_epoch,
        pending,
        full,
    })
}

/// Release the agent's pickups whose leases `items` show are gone
/// ([`Store::end_leases`]), and stop its runs on those cards with `stop`,
/// which is given the lost pickup and says whether a run was stopped.
///
/// Only the agent's newest pickup of a card says anything about a run. The
/// board does not deliver to an agent that it gave a card up itself, so a
/// pickup from before that stays open. Once the agent has claimed the card
/// again, that lease is over, and it is released without stopping a run.
///
/// The sync and the pages a session reads through the MCP proxy may bring the
/// same delivery, at the same time too: only the one that releases a pickup
/// logs that and stops the run.
pub(crate) async fn stop_lost_runs(
    store: &Store,
    board: &str,
    agent: &str,
    items: &[InboxItem],
    stop: &(dyn Fn(&Pickup) -> bool + Sync),
) -> Result<(), StoreError> {
    let about_cards: Vec<InboxItem> = items
        .iter()
        .filter(|i| i.card().is_some())
        .cloned()
        .collect();
    if about_cards.is_empty() {
        return Ok(());
    }
    let (b, a) = (board.to_owned(), agent.to_owned());
    let ended = store
        .call(move |s| s.end_leases(&b, &a, &about_cards))
        .await?;
    // First every stop, so that no run goes on longer than it must.
    let ended: Vec<_> = ended
        .into_iter()
        .map(|e| {
            let stopped = e.shown_by.is_some() && stop(&e.pickup);
            (e, stopped)
        })
        .collect();
    for (e, stopped) in ended {
        let p = &e.pickup;
        store.events().record(&Event::released(p, e.at, &e.why));
        let Some(dseq) = e.shown_by else {
            tracing::info!(
                board,
                agent,
                card = %p.card,
                lease_epoch = p.lease_epoch,
                reason = %e.why,
                "released a pickup left open from an earlier claim"
            );
            continue;
        };
        tracing::warn!(
            board,
            agent,
            card = %p.card,
            lease_epoch = p.lease_epoch,
            dseq,
            reason = %e.why,
            stopped,
            "the agent's lease on the card moved on; released the pickup{}",
            if stopped { " and stopped its run" } else { "" }
        );
    }
    Ok(())
}
