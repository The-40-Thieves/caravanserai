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

use std::io::Write as _;

use serde::Serialize;

use crate::BoxFut;
use crate::api::{ApiError, BoardApi, InboxItem};
use crate::store::{Store, StoreError};

/// Where new deliveries go.
pub trait Dispatcher: Send + Sync {
    /// Hand on deliveries for `agent`, in `dseq` order. An error leaves the
    /// stored `dseq` unchanged, so the same items come again on the next sync.
    fn deliver<'a>(
        &'a self,
        board: &'a str,
        agent: &'a str,
        epoch: &'a str,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), String>>;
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
        board: &'a str,
        agent: &'a str,
        epoch: &'a str,
        items: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), String>> {
        Box::pin(async move {
            let mut text = String::new();
            for item in items {
                let line = serde_json::to_string(&DispatchLine::new(board, agent, epoch, item))
                    .map_err(|e| e.to_string())?;
                text.push_str(&line);
                text.push('\n');
            }
            let mut out = std::io::stdout().lock();
            out.write_all(text.as_bytes())
                .and_then(|()| out.flush())
                .map_err(|e| format!("stdout: {e}"))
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
}

impl std::fmt::Display for SyncError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SyncError::Api(e) => write!(f, "inbox: {e}"),
            SyncError::Store(e) => e.fmt(f),
            SyncError::Dispatch(e) => write!(f, "dispatch: {e}"),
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

/// Read `agent`'s inbox on `board` and dispatch what is new.
pub async fn sync(
    store: &Store,
    api: &dyn BoardApi,
    dispatcher: &dyn Dispatcher,
    board: &str,
    agent: &str,
) -> Result<SyncReport, SyncError> {
    let page = api.inbox(Some(INBOX_LIMIT)).await.map_err(SyncError::Api)?;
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
    let mut fresh: Vec<InboxItem> = page
        .items
        .into_iter()
        .filter(|i| i.dseq > highest)
        .collect();
    fresh.sort_by_key(|i| i.dseq);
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
    if let Some(last) = fresh.last() {
        dispatcher
            .deliver(board, agent, &page.epoch, &fresh)
            .await
            .map_err(SyncError::Dispatch)?;
        highest = last.dseq;
    }
    if dispatched > 0 || new_epoch {
        let (b, a, e) = (board.to_owned(), agent.to_owned(), page.epoch.clone());
        store
            .call(move |s| s.set_dispatched(&b, &a, &e, highest))
            .await?;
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
