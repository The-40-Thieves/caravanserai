//! The runner: one supervisor per board, one wake subscription per local
//! agent.
//!
//! A board supervisor finds the board's current home and starts one
//! subscription per agent there. A subscription keeps a partyline socket
//! open on the agent's `wake` channel, resumes from the stored cursor, and
//! stores the cursor after each event and after a Reset. Each event or
//! Reset asks for a sync; at most one sync runs at a time per agent, and at
//! most one more waits behind it.
//!
//! How a subscription ends:
//!
//! * 4403: the board may have moved. The supervisor refreshes the home
//!   (section 12.3). A home other than the one being served, found now or
//!   already stored by another command on this machine, restarts every
//!   subscription there, fresh, with no cursor. Otherwise that subscription
//!   retries.
//! * 4401: partyline retries with backoff; the token is read again on every
//!   connect, so a rotated token is picked up.
//! * 4400, 4426: the subscription stops.
//! * A `moved` refusal from a board call also refreshes the home.
//! * A fork (two homes with the same `since`) stops the board.
//!
//! How a board ends decides what happens to the others
//! ([`BoardEnd::is_its_homes_doing`]). A home is trusted for its own board
//! only, so a board its home made unservable stops alone, and the daemon
//! goes on with the rest. A failure in the daemon itself stops every board.
//!
//! A board whose home is `iroh:<key_id>` has no wake socket. Each agent's
//! syncer reads over iroh ([IrohBoardApi]), is woken by the `event` frames
//! its home sends ([EventRouter]), and reads again every `poll` in case an
//! event was lost. The iroh endpoint is brought up the first time a board's
//! current home is an iroh home ([`FederationSlot`]), which may be only
//! after following a move; without a way to start it such a board is not
//! served, and a board that moved there stops alone.

use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use futures::StreamExt;
use partyline_client::partyline::close;
use partyline_client::{
    BaseUrl, ClientConfig, ClientEvent, ConnectOptions, Cursor, Handle, Status, StopReason,
    connect_with,
};
use serde_json::value::RawValue;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinSet;

use crate::Endpoint;
use crate::api::{BoardApi, RmcpBoardApi};
use crate::config::{AgentConfig, BoardConfig};
use crate::federation::client::{EventRouter, IrohBoardApi};
use crate::federation::iroh_home;
use crate::federation::transport::Federation;
use crate::home::{HomeFetcher, HttpFetcher, Refresh, current_home, refresh_home};
use crate::store::Store;
use crate::sync::{Dispatcher, StdoutDispatcher, SyncError, sync};
use crate::wake::{BearerSocket, Wake, read_event};

/// Makes a [`BoardApi`] for one agent on one board at one home.
pub trait ApiFactory: Send + Sync {
    fn api(&self, home: &str, board: &str, agent: &AgentConfig) -> Arc<dyn BoardApi>;
}

/// [`ApiFactory`] for [`RmcpBoardApi`].
#[derive(Debug, Clone, Default)]
pub struct RmcpFactory {
    pub endpoint: Endpoint,
}

impl ApiFactory for RmcpFactory {
    fn api(&self, home: &str, board: &str, agent: &AgentConfig) -> Arc<dyn BoardApi> {
        Arc::new(RmcpBoardApi::new(
            &self.endpoint,
            home,
            board,
            agent.token.clone(),
        ))
    }
}

/// This machine's iroh side, for boards whose home is `iroh:<key_id>`.
#[derive(Debug, Clone)]
pub struct Federated {
    pub federation: Arc<Federation>,
    pub events: Arc<EventRouter>,
    /// How often an agent on an iroh home reads its inbox with no event.
    pub poll: Duration,
}

/// Starts this machine's iroh side.
pub type StartFederation =
    Arc<dyn Fn() -> crate::BoxFut<'static, Result<Federated, String>> + Send + Sync>;

/// This machine's iroh side: up from the start, brought up the first time a
/// board's home is an iroh home, or never. Clones share it.
#[derive(Clone, Default)]
pub struct FederationSlot {
    cell: Arc<tokio::sync::OnceCell<Federated>>,
    start: Option<StartFederation>,
}

impl std::fmt::Debug for FederationSlot {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FederationSlot")
            .field("up", &self.cell.get().is_some())
            .field("lazy", &self.start.is_some())
            .finish()
    }
}

impl FederationSlot {
    /// Already up.
    pub fn ready(federated: Federated) -> Self {
        FederationSlot {
            cell: Arc::new(tokio::sync::OnceCell::new_with(Some(federated))),
            start: None,
        }
    }

    /// Brought up by `start` on first need. A failed start is tried again
    /// on the next need.
    pub fn lazy(start: StartFederation) -> Self {
        FederationSlot {
            cell: Arc::new(tokio::sync::OnceCell::new()),
            start: Some(start),
        }
    }

    /// The iroh side if it is up, without starting it.
    pub fn current(&self) -> Option<Federated> {
        self.cell.get().cloned()
    }

    /// The iroh side, started if this is the first need. `None` when there is
    /// no way to start it or starting failed.
    pub async fn get(&self) -> Option<Federated> {
        if let Some(f) = self.cell.get() {
            return Some(f.clone());
        }
        let start = self.start.as_ref()?;
        match self.cell.get_or_try_init(|| start()).await {
            Ok(f) => Some(f.clone()),
            Err(e) => {
                tracing::error!(error = %e, "cannot bring up the iroh endpoint");
                None
            }
        }
    }
}

/// Everything the runner uses. Clones share it.
#[derive(Clone)]
pub struct Daemon {
    pub store: Store,
    pub fetcher: Arc<dyn HomeFetcher>,
    pub apis: Arc<dyn ApiFactory>,
    pub dispatcher: Arc<dyn Dispatcher>,
    pub endpoint: Endpoint,
    /// partyline timing: backoff, heartbeat and timeouts.
    pub partyline: ClientConfig,
    /// The wait before reopening a socket the server closed normally.
    pub restart_delay: Duration,
    /// The first wait before reading again an inbox that still holds
    /// deliveries (see `syncer`).
    pub follow_up: Duration,
    /// How often a board that stopped alone is logged as an error again,
    /// while the others run.
    pub remind_every: Duration,
    /// Set when this machine reaches iroh homes.
    pub federation: FederationSlot,
}

impl Daemon {
    /// A daemon with the real parts: HTTPS home records, MCP over rmcp, and
    /// the stdout dispatcher.
    pub fn new(store: Store, endpoint: Endpoint) -> Result<Daemon, String> {
        Ok(Daemon {
            store,
            fetcher: Arc::new(HttpFetcher::new(endpoint.clone())?),
            apis: Arc::new(RmcpFactory {
                endpoint: endpoint.clone(),
            }),
            dispatcher: Arc::new(StdoutDispatcher),
            endpoint,
            partyline: ClientConfig::default(),
            restart_delay: Duration::from_secs(5),
            follow_up: Duration::from_secs(30),
            remind_every: Duration::from_secs(60 * 60),
            federation: FederationSlot::default(),
        })
    }

    /// Serve every board until `shutdown` turns true, then stop each
    /// subscription and return how each board ended.
    ///
    /// A board that its own home made unservable
    /// ([`BoardEnd::is_its_homes_doing`]) stops alone: the others run on,
    /// and it is logged as an error at once and every `remind_every`, so it
    /// is not quietly gone. A board that ends for any other reason but
    /// shutdown stops the others too. Either way its end is returned, so the
    /// daemon exits with a failure a service manager sees.
    pub async fn run(
        &self,
        boards: Vec<BoardConfig>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Vec<(String, BoardEnd)> {
        crate::install_crypto();
        let (stop_tx, stop_rx) = watch::channel(false);
        let mut tasks = JoinSet::new();
        for board in boards {
            let id = board.ticket.board.clone();
            let run = self.clone().run_board(board, stop_rx.clone());
            tasks.spawn(async move { (id, run.await) });
        }
        let mut ends: Vec<(String, BoardEnd)> = Vec::new();
        let mut remind_at = tokio::time::Instant::now();
        loop {
            // Before shutdown, only boards that stopped alone have ended.
            let remind = !ends.is_empty() && !*stop_tx.borrow();
            let result = tokio::select! {
                () = stopped(&mut shutdown), if !*stop_tx.borrow() => {
                    let _ = stop_tx.send(true);
                    continue;
                }
                () = tokio::time::sleep_until(remind_at), if remind => {
                    for (board, end) in &ends {
                        tracing::error!(%board, ?end, "a board is still stopped; fix it and restart the daemon to serve it again");
                    }
                    remind_at = tokio::time::Instant::now() + self.remind_every;
                    continue;
                }
                result = tasks.join_next() => match result {
                    Some(result) => result,
                    None => break,
                },
            };
            let end = result.unwrap_or_else(|e| {
                tracing::error!(error = %e, "a board supervisor failed");
                (String::new(), BoardEnd::Failed(e.to_string()))
            });
            if end.1 != BoardEnd::Shutdown && !*stop_tx.borrow() {
                if end.1.is_its_homes_doing() {
                    tracing::error!(board = %end.0, end = ?end.1, running = tasks.len(), "a board stopped; the others keep running");
                    remind_at = tokio::time::Instant::now() + self.remind_every;
                } else {
                    tracing::error!(board = %end.0, end = ?end.1, "a board stopped; stopping the others");
                    let _ = stop_tx.send(true);
                }
            }
            ends.push(end);
        }
        ends
    }

    /// Serve one board until `shutdown` turns true or the board cannot be
    /// served.
    pub async fn run_board(
        self,
        board: BoardConfig,
        mut shutdown: watch::Receiver<bool>,
    ) -> BoardEnd {
        let ticket = board.ticket.clone();
        let id = ticket.board.clone();
        loop {
            if *shutdown.borrow() {
                return BoardEnd::Shutdown;
            }
            let t = ticket.clone();
            let home = match self.store.call(move |s| current_home(s, &t)).await {
                Ok(home) => home,
                Err(e) => {
                    tracing::error!(board = %id, error = %e, "cannot read the board's home");
                    return BoardEnd::Failed(e.to_string());
                }
            };
            // The board's current home, not its ticket hint, decides: a board
            // can have moved to an iroh home since the ticket was written.
            let fed = if home.starts_with("iroh:") {
                match self.federation.get().await {
                    Some(fed) => Some(fed),
                    None => {
                        tracing::error!(board = %id, %home, "the board's home is an iroh home, and this daemon has no iroh endpoint");
                        // A ticket is the operator's own word. Where the
                        // board went after it is its home's.
                        return if ticket.home.starts_with("iroh:") {
                            BoardEnd::Unsupported(home)
                        } else {
                            BoardEnd::OutOfReach(home)
                        };
                    }
                }
            } else {
                None
            };
            tracing::info!(board = %id, %home, agents = board.agents.len(), "serving board");

            let (stop_tx, stop_rx) = watch::channel(false);
            let (signal_tx, mut signals) = mpsc::unbounded_channel();
            let mut agents = JoinSet::new();
            for agent in board.agents.iter().cloned() {
                if let Some(fed) = &fed {
                    agents.spawn(self.clone().run_iroh_agent(
                        fed.clone(),
                        id.clone(),
                        home.clone(),
                        ticket.key.clone(),
                        agent,
                        stop_rx.clone(),
                        signal_tx.clone(),
                    ));
                    continue;
                }
                agents.spawn(self.clone().run_agent(
                    id.clone(),
                    home.clone(),
                    ticket.key.clone(),
                    agent,
                    stop_rx.clone(),
                    signal_tx.clone(),
                ));
            }
            drop(signal_tx);

            let next = loop {
                tokio::select! {
                    () = stopped(&mut shutdown) => break Next::Shutdown,
                    signal = signals.recv() => {
                        let (agent, closed) = match signal {
                            None => break Next::Idle,
                            Some(Signal::BadReceipt { agent, why }) => {
                                tracing::error!(
                                    board = %id, %agent, %home, error = %why,
                                    "a receipt from the board failed a check; stopping the board"
                                );
                                break Next::BadReceipt(why);
                            }
                            Some(Signal::CheckHome { agent, closed }) => (agent, closed),
                        };
                        match refresh_home(&self.store, self.fetcher.as_ref(), &ticket).await {
                            Ok(Refresh::Changed { from, to }) => {
                                tracing::info!(board = %id, %from, %to, "the board moved; following it");
                                break Next::Restart;
                            }
                            // Another command on this machine followed the
                            // move first, so its new home is already stored.
                            Ok(Refresh::Same(to) | Refresh::Unverified { home: to, .. })
                                if to != home =>
                            {
                                tracing::info!(board = %id, from = %home, %to, "the board has moved; following it");
                                break Next::Restart;
                            }
                            Ok(Refresh::Same(home)) if closed => tracing::error!(
                                board = %id, %agent, %home,
                                "the wake socket was closed with 4403 and the board has not moved; retrying with backoff"
                            ),
                            Ok(Refresh::Same(home)) => tracing::warn!(
                                board = %id, %agent, %home,
                                "the board refused a call as moved, but its newest home record still names this home"
                            ),
                            Ok(Refresh::Unverified { home, reason }) => tracing::error!(
                                board = %id, %agent, %home, %reason,
                                "could not check whether the board moved"
                            ),
                            Ok(Refresh::Fork { a, b }) => {
                                tracing::error!(
                                    board = %id, %a, %b,
                                    "two homes hold this board's key with the same since; routing to neither"
                                );
                                break Next::Fork;
                            }
                            Err(e) => tracing::error!(board = %id, error = %e, "cannot refresh the board's home"),
                        }
                    }
                }
            };

            let _ = stop_tx.send(true);
            // Why every wake stream ended for good on the home's side, or
            // `None` when some agent's task ended for another reason.
            let mut closed = Some(String::new());
            while let Some(end) = agents.join_next().await {
                closed = closed.and(end.ok().flatten());
            }
            // A failed receipt check queued behind the signal that ended the
            // loop (a move, say) still stops the board: following the board
            // elsewhere must not forget it.
            let next = match next {
                Next::Restart | Next::Idle => {
                    let mut next = next;
                    while let Ok(signal) = signals.try_recv() {
                        if let Signal::BadReceipt { agent, why } = signal {
                            tracing::error!(
                                board = %id, %agent, error = %why,
                                "a receipt from the board failed a check; stopping the board"
                            );
                            next = Next::BadReceipt(why);
                            break;
                        }
                    }
                    next
                }
                other => other,
            };
            match next {
                Next::Restart => continue,
                Next::Shutdown => return BoardEnd::Shutdown,
                Next::Fork => return BoardEnd::Fork,
                Next::BadReceipt(why) => return BoardEnd::BadReceipt(why),
                Next::Idle => {
                    tracing::error!(board = %id, "every subscription on this board has stopped");
                    return closed.map_or(BoardEnd::Stopped, BoardEnd::Closed);
                }
            }
        }
    }

    /// One agent on a board with an HTTPS home. Returns why its wake stream
    /// ended for good, when that was on the home's side.
    async fn run_agent(
        self,
        board: String,
        home: String,
        board_key: String,
        agent: AgentConfig,
        mut stop: watch::Receiver<bool>,
        signals: mpsc::UnboundedSender<Signal>,
    ) -> Option<String> {
        let api = self.apis.api(&home, &board, &agent);
        let wake = Arc::new(Notify::new());
        let (done_tx, done_rx) = watch::channel(false);
        let mut syncer = tokio::spawn(self.clone().syncer(
            board.clone(),
            board_key,
            agent.id.clone(),
            home.clone(),
            api,
            wake.clone(),
            done_rx,
            signals.clone(),
        ));
        // Sync once when the subscription starts.
        wake.notify_one();

        // 4403 closes in a row. A 4403 can be passing (a board not open yet,
        // a move still under way, a home record that cannot be fetched), so
        // the subscription retries with a growing wait, up to a minute. If
        // the board did move, the supervisor stops this task and restarts
        // the board at its new home.
        let mut forbidden: u32 = 0;
        let subscribed = async {
            loop {
                match self.session(&board, &home, &agent, &wake, &mut stop).await {
                    SessionEnd::Shutdown => break None,
                    SessionEnd::Forbidden => {
                        forbidden = forbidden.saturating_add(1);
                        let wait = self
                            .restart_delay
                            .saturating_mul(1 << (forbidden - 1).min(4))
                            .min(Duration::from_secs(60));
                        tracing::warn!(%board, agent = %agent.id, retry_in = ?wait, "the wake socket was closed with 4403; checking whether the board moved");
                        let _ = signals.send(Signal::CheckHome {
                            agent: agent.id.clone(),
                            closed: true,
                        });
                        tokio::select! {
                            () = tokio::time::sleep(wait) => {}
                            () = stopped(&mut stop) => break None,
                        }
                    }
                    SessionEnd::Fatal(why) => {
                        tracing::error!(%board, agent = %agent.id, %why, "the wake subscription stopped");
                        break Some(why);
                    }
                    SessionEnd::Retry(why) => {
                        forbidden = 0;
                        tracing::warn!(%board, agent = %agent.id, %why, "the wake stream ended; reconnecting");
                        tokio::select! {
                            () = tokio::time::sleep(self.restart_delay) => {}
                            () = stopped(&mut stop) => break None,
                        }
                    }
                }
            }
        };
        let closed = tokio::select! {
            closed = subscribed => closed,
            // The syncer ends only when told to, so ending here is a failure
            // (a panic). Stop the agent loudly rather than follow its wake
            // stream with nobody reading, as for an iroh home.
            ended = &mut syncer => {
                let why = match ended {
                    Err(e) => e.to_string(),
                    Ok(()) => "it returned".into(),
                };
                tracing::error!(%board, agent = %agent.id, %why, "the inbox reader stopped; the agent is no longer served");
                return None;
            }
        };

        let _ = done_tx.send(true);
        if tokio::time::timeout(Duration::from_secs(30), &mut syncer)
            .await
            .is_err()
        {
            syncer.abort();
        }
        closed
    }

    /// One agent on a board whose home is `iroh:<key_id>`: no socket, a
    /// syncer woken by the home's `event` frames and by `poll`. Nothing the
    /// home sends ends it, so it always returns `None`.
    #[allow(clippy::too_many_arguments)] // One task's whole state, set once.
    async fn run_iroh_agent(
        self,
        fed: Federated,
        board: String,
        home: String,
        board_key: String,
        agent: AgentConfig,
        mut stop: watch::Receiver<bool>,
        signals: mpsc::UnboundedSender<Signal>,
    ) -> Option<String> {
        let Some(key) = iroh_home(&home).map(str::to_owned) else {
            tracing::error!(%board, %home, "not an iroh home");
            return None;
        };
        let api: Arc<dyn BoardApi> = Arc::new(IrohBoardApi::new(
            fed.federation.clone(),
            &key,
            &board,
            &board_key,
            &agent.id,
        ));
        let wake = Arc::new(Notify::new());
        fed.events.register(&board, &agent.id, &key, wake.clone());
        let (done_tx, done_rx) = watch::channel(false);
        let mut syncer = tokio::spawn(self.clone().syncer(
            board.clone(),
            board_key.clone(),
            agent.id.clone(),
            home.clone(),
            api,
            wake.clone(),
            done_rx,
            signals,
        ));
        tracing::info!(%board, agent = %agent.id, %home, "reading over iroh");
        // Every read also tells the home this machine reads for the agent,
        // so the home keeps sending its wake events here.
        wake.notify_one();
        loop {
            tokio::select! {
                () = stopped(&mut stop) => break,
                () = tokio::time::sleep(fed.poll) => wake.notify_one(),
                // The syncer ends only when told to, so ending here is a
                // failure (a panic). Stop the agent loudly rather than poll
                // with nobody reading: the board then stops, and the daemon.
                ended = &mut syncer => {
                    fed.events.unregister(&board, &agent.id);
                    let why = match ended {
                        Err(e) => e.to_string(),
                        Ok(()) => "it returned".into(),
                    };
                    tracing::error!(%board, agent = %agent.id, %why, "the inbox reader stopped; the agent is no longer served");
                    return None;
                }
            }
        }
        fed.events.unregister(&board, &agent.id);
        let _ = done_tx.send(true);
        if tokio::time::timeout(Duration::from_secs(30), &mut syncer)
            .await
            .is_err()
        {
            syncer.abort();
        }
        None
    }

    /// Run syncs when asked, one at a time.
    ///
    /// Besides wake events, two things schedule a read on a timer:
    ///
    /// * A page that still holds deliveries. `inbox` reads after the board's
    ///   cursor and `ack` emits no wake event, so once the agent acks, the
    ///   deliveries past a full (or byte-capped) page would otherwise wait
    ///   for an unrelated wake. The wait starts at `follow_up` and doubles,
    ///   up to eight times that, while nothing new turns up.
    /// * A read refused as `moved`. If the supervisor finds the board did
    ///   move, it stops this task; if not, the read is retried with backoff.
    #[allow(clippy::too_many_arguments)] // One task's whole state, set once.
    async fn syncer(
        self,
        board: String,
        board_key: String,
        agent: String,
        home: String,
        api: Arc<dyn BoardApi>,
        wake: Arc<Notify>,
        mut done: watch::Receiver<bool>,
        signals: mpsc::UnboundedSender<Signal>,
    ) {
        let mut failures: u32 = 0;
        let mut idle: u32 = 0;
        let mut retry_at: Option<tokio::time::Instant> = None;
        loop {
            let timer = async {
                match retry_at {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                biased;
                () = stopped(&mut done) => return,
                () = wake.notified() => {}
                () = timer => {}
            }
            retry_at = None;
            match sync(
                &self.store,
                api.as_ref(),
                self.dispatcher.as_ref(),
                &board,
                &board_key,
                &agent,
                &home,
            )
            .await
            {
                Ok(report) => {
                    failures = 0;
                    if report.dispatched > 0 {
                        idle = 0;
                        tracing::info!(%board, %agent, dispatched = report.dispatched, highest = report.highest, "dispatched new deliveries");
                    } else {
                        idle = idle.saturating_add(1);
                        tracing::debug!(%board, %agent, highest = report.highest, "nothing new in the inbox");
                    }
                    if report.pending > 0 {
                        let wait = self.follow_up.saturating_mul(1 << idle.min(3));
                        retry_at = Some(tokio::time::Instant::now() + wait);
                    } else {
                        idle = 0;
                    }
                }
                Err(SyncError::Receipt(bad)) => {
                    // Retrying cannot help: the board signed something it
                    // should not have, or someone else did. Tell the board
                    // supervisor, which stops the board, and read no more.
                    let _ = signals.send(Signal::BadReceipt {
                        agent: agent.clone(),
                        why: bad.to_string(),
                    });
                    let _ = done.wait_for(|d| *d).await;
                    return;
                }
                Err(e) => {
                    failures = failures.saturating_add(1);
                    let wait = Duration::from_secs(1u64 << failures.min(6));
                    if matches!(&e, SyncError::Api(api) if api.is_moved()) {
                        tracing::warn!(%board, %agent, error = %e, retry_in = ?wait, "the board refused the inbox read as moved");
                        let _ = signals.send(Signal::CheckHome {
                            agent: agent.clone(),
                            closed: false,
                        });
                    } else {
                        tracing::warn!(%board, %agent, error = %e, retry_in = ?wait, "sync failed");
                    }
                    retry_at = Some(tokio::time::Instant::now() + wait);
                }
            }
        }
    }

    /// One partyline connection lifetime, through its reconnects, until the
    /// driver stops.
    async fn session(
        &self,
        board: &str,
        home: &str,
        agent: &AgentConfig,
        wake: &Notify,
        stop: &mut watch::Receiver<bool>,
    ) -> SessionEnd {
        let (b, a, h) = (board.to_owned(), agent.id.clone(), home.to_owned());
        // Never fall back to a live start: events since the cursor would be
        // skipped. A store that cannot be read is retried after a wait.
        let since = match self.store.call(move |s| s.cursor(&b, &a, &h)).await {
            Ok(since) => since,
            Err(e) => return SessionEnd::Retry(format!("cannot read the stored cursor: {e}")),
        };
        tracing::debug!(%board, agent = %agent.id, %home, cursor = ?since, "opening the wake stream");
        let options = ConnectOptions {
            since,
            config: self.partyline.clone(),
            ..ConnectOptions::new(BaseUrl::Explicit(self.endpoint.url(home)), agent.id.clone())
        };
        let (handle, mut events, driver) =
            connect_with::<Wake, _>(BearerSocket::new(agent.token.clone()), options);
        // The driver runs in this task, so by the time an event is read here
        // the driver has finished handling the frame that produced it, and
        // `handle.cursor()` is current.
        let mut driver = pin!(driver);
        let mut driver_done = false;
        let mut stopping = false;
        let mut end = None;
        let mut refusals = Refusals::default();
        // The log already says that the token cannot be read.
        let mut unread = false;
        loop {
            tokio::select! {
                biased;
                () = stopped(stop), if !stopping => {
                    stopping = true;
                    handle.stop();
                }
                event = events.next() => match event {
                    None => break,
                    Some(event) => {
                        refusals.observe(&event, board, &agent.id);
                        unread = token_unread(&event, unread, board, agent);
                        if let Some(e) = self.on_event(event, board, home, &agent.id, &handle, wake).await {
                            end = Some(e);
                        }
                    }
                },
                () = &mut driver, if !driver_done => driver_done = true,
            }
        }
        end.unwrap_or(if stopping {
            SessionEnd::Shutdown
        } else {
            SessionEnd::Retry("the driver ended".into())
        })
    }

    async fn on_event(
        &self,
        event: ClientEvent<Box<RawValue>>,
        board: &str,
        home: &str,
        agent: &str,
        handle: &Handle,
        wake: &Notify,
    ) -> Option<SessionEnd> {
        match event {
            ClientEvent::Event { epoch, seq, event } => {
                self.save_cursor(board, agent, home, Cursor::new(epoch, seq))
                    .await;
                match read_event(&event, board, agent) {
                    Some(e) => {
                        tracing::debug!(%board, %agent, dseq = e.dseq, kind = %e.kind, "wake event");
                        wake.notify_one();
                    }
                    None => {
                        tracing::debug!(%board, %agent, seq, "dropped a wake event that is malformed or not for this agent")
                    }
                }
                None
            }
            ClientEvent::Reset => {
                tracing::info!(%board, %agent, "the wake log was reset; reading the inbox");
                if let Some(cursor) = handle.cursor() {
                    self.save_cursor(board, agent, home, cursor).await;
                }
                wake.notify_one();
                None
            }
            ClientEvent::Status(status) => match status {
                Status::Open => {
                    // Read the inbox once the stream is live: a delivery
                    // committed between the last read and the hello is in
                    // neither, as a fresh subscription gets no backlog.
                    tracing::info!(%board, %agent, "wake stream open; reading the inbox");
                    wake.notify_one();
                    None
                }
                Status::Idle | Status::Connecting => None,
                Status::Waiting {
                    retry_in,
                    attempt,
                    last_code,
                } => {
                    tracing::debug!(%board, %agent, ?retry_in, attempt, ?last_code, "wake stream waiting to reconnect");
                    None
                }
                // Logged by [`Refusals`].
                Status::Unauthorized { .. } => None,
                Status::Stopped { reason } => Some(match reason {
                    StopReason::App => SessionEnd::Shutdown,
                    StopReason::Closed(close::FORBIDDEN) => SessionEnd::Forbidden,
                    StopReason::Closed(
                        code @ (close::BAD_REQUEST | close::UNSUPPORTED_VERSION),
                    ) => SessionEnd::Fatal(format!("closed with {code}")),
                    StopReason::Closed(code) => SessionEnd::Retry(format!("closed with {code}")),
                    other => SessionEnd::Fatal(format!("{other:?}")),
                }),
            },
        }
    }

    async fn save_cursor(&self, board: &str, agent: &str, home: &str, cursor: Cursor) {
        let (b, a, h) = (board.to_owned(), agent.to_owned(), home.to_owned());
        if let Err(e) = self
            .store
            .call(move |s| s.set_cursor(&b, &a, &h, cursor))
            .await
        {
            tracing::warn!(%board, %agent, error = %e, "cannot store the wake cursor");
        }
    }
}

/// Whether the agent's token cannot be read, as far as `event` shows, given
/// that `unread` was the answer before it. The first time it logs an error,
/// and `debug` until a token was read again.
///
/// The client reports a connect that failed because of the token as it does
/// any other that failed, and its own log has the reason at `debug` only. An
/// open stream that closes would then leave the agent without wakes, and the
/// log without a word: no event arrives to start an inbox read, which would
/// fail with the same reason. So the token is read here once more.
fn token_unread(
    event: &ClientEvent<Box<RawValue>>,
    unread: bool,
    board: &str,
    agent: &AgentConfig,
) -> bool {
    match event {
        ClientEvent::Status(Status::Waiting {
            retry_in,
            last_code: None,
            ..
        }) => match agent.token.read() {
            Ok(_) => false,
            Err(e) if unread => {
                tracing::debug!(%board, agent = %agent.id, error = %e, ?retry_in, "still cannot read this agent's token");
                true
            }
            Err(e) => {
                tracing::error!(
                    %board, agent = %agent.id, error = %e,
                    "cannot read this agent's token, so its wake stream stays closed; trying again until the token can be read"
                );
                true
            }
        },
        // The home answered, so the connect had a token.
        ClientEvent::Status(
            Status::Open | Status::Unauthorized { .. } | Status::Waiting { .. },
        ) => false,
        _ => unread,
    }
}

/// How many 4401s in a row before the daemon logs an error (F-14).
const REFUSALS_BEFORE_ERROR: u32 = 10;

/// Counts the board's 4401 refusals of one agent's token in a row, and logs
/// them: a warning for each of the first few, one error when the run reaches
/// [`REFUSALS_BEFORE_ERROR`], and `debug` after that. The client keeps
/// retrying at its backoff ceiling, so a token replaced at the issuer is
/// picked up without a restart. A stream that opens, a received event, or a
/// failure that is not a 4401, ends the run: a home closes a working stream
/// with 4401 when its token expires, which is no refusal of the next one.
#[derive(Debug, Default)]
struct Refusals {
    count: u32,
}

/// What [`Refusals::observe`] logged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Logged {
    Nothing,
    Warn,
    Error,
    Debug,
}

impl Refusals {
    fn observe(&mut self, event: &ClientEvent<Box<RawValue>>, board: &str, agent: &str) -> Logged {
        let ClientEvent::Status(status) = event else {
            self.count = 0;
            return Logged::Nothing;
        };
        let (retry_in, attempt) = match status {
            Status::Unauthorized { retry_in, attempt } => (*retry_in, *attempt),
            // Part of every try. Open comes only with the home's hello, once
            // it has taken the token.
            Status::Connecting => return Logged::Nothing,
            _ => {
                self.count = 0;
                return Logged::Nothing;
            }
        };
        self.count = self.count.saturating_add(1);
        match self.count.cmp(&REFUSALS_BEFORE_ERROR) {
            std::cmp::Ordering::Less => {
                tracing::warn!(
                    %board, %agent, ?retry_in, attempt,
                    "the board refused the token (4401); reading it again before the next connect"
                );
                Logged::Warn
            }
            std::cmp::Ordering::Equal => {
                tracing::error!(
                    %board, %agent, refusals = self.count,
                    "the board keeps refusing this agent's token (4401): it may be revoked or expired. Replace the token, or remove the agent from this daemon's config"
                );
                Logged::Error
            }
            std::cmp::Ordering::Greater => {
                tracing::debug!(%board, %agent, ?retry_in, refusals = self.count, "the board refused the token again (4401)");
                Logged::Debug
            }
        }
    }
}

/// Resolves once the flag is true, or once its sender is gone.
pub(crate) async fn stopped(flag: &mut watch::Receiver<bool>) {
    let _ = flag.wait_for(|s| *s).await;
}

/// Why a board supervisor returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoardEnd {
    /// Shutdown was asked for.
    Shutdown,
    /// Two homes claim the board (section 12.3).
    Fork,
    /// The ticket's own home is of a kind this daemon cannot reach.
    Unsupported(String),
    /// The board moved to a home this daemon cannot reach: an iroh home, and
    /// the endpoint did not start.
    OutOfReach(String),
    /// Every agent's wake stream ended for good on the home's side, for this
    /// reason (a 4400 or 4426 close, say).
    Closed(String),
    /// Every subscription stopped, not all of them on the home's side.
    Stopped,
    /// The store failed.
    Failed(String),
    /// A receipt from the board failed a check ([`crate::receipts`]).
    BadReceipt(String),
}

impl BoardEnd {
    /// The board ended on what its own home served or where it sent the
    /// board, not on a request to stop or a failure the other boards share.
    pub fn is_its_homes_doing(&self) -> bool {
        match self {
            BoardEnd::Fork
            | BoardEnd::BadReceipt(_)
            | BoardEnd::Closed(_)
            | BoardEnd::OutOfReach(_) => true,
            BoardEnd::Shutdown
            | BoardEnd::Unsupported(_)
            | BoardEnd::Stopped
            | BoardEnd::Failed(_) => false,
        }
    }
}

enum Signal {
    /// Check whether the board moved. `closed` is true for a 4403 close,
    /// false for a `moved` refusal.
    CheckHome { agent: String, closed: bool },
    /// A receipt failed a check: stop the board.
    BadReceipt { agent: String, why: String },
}

enum Next {
    Restart,
    Shutdown,
    Fork,
    BadReceipt(String),
    Idle,
}

enum SessionEnd {
    Shutdown,
    Forbidden,
    Fatal(String),
    Retry(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused(attempt: u32) -> ClientEvent<Box<RawValue>> {
        ClientEvent::Status(Status::Unauthorized {
            retry_in: Duration::from_secs(30),
            attempt,
        })
    }

    fn observe_run(r: &mut Refusals, n: u32) -> Vec<Logged> {
        (1..=n)
            .flat_map(|i| {
                [
                    r.observe(&ClientEvent::Status(Status::Connecting), "b", "a"),
                    r.observe(&refused(i), "b", "a"),
                ]
            })
            .filter(|l| *l != Logged::Nothing)
            .collect()
    }

    #[test]
    fn a_run_of_refusals_logs_one_error() {
        let mut r = Refusals::default();
        let logged = observe_run(&mut r, 15);
        let errors = logged.iter().filter(|l| **l == Logged::Error).count();
        assert_eq!(errors, 1);
        assert_eq!(logged[..9], [Logged::Warn; 9]);
        assert_eq!(logged[9], Logged::Error);
        assert_eq!(logged[10..], [Logged::Debug; 5]);
    }

    #[test]
    fn a_stream_closed_when_its_token_expires_is_not_a_run_of_refusals() {
        // Each stream opens and works until its token expires (4401); the
        // next one opens with the token read again.
        let mut r = Refusals::default();
        for _ in 0..50 {
            r.observe(&ClientEvent::Status(Status::Connecting), "b", "a");
            r.observe(&ClientEvent::Status(Status::Open), "b", "a");
            assert_eq!(r.observe(&refused(1), "b", "a"), Logged::Warn);
        }
        // Refused from then on, the count starts at the close.
        assert_eq!(observe_run(&mut r, 9).last(), Some(&Logged::Error));
    }

    #[test]
    fn another_failure_or_an_event_ends_the_run() {
        let mut r = Refusals::default();
        observe_run(&mut r, 9);
        r.observe(
            &ClientEvent::Status(Status::Waiting {
                retry_in: Duration::from_secs(1),
                attempt: 10,
                last_code: None,
            }),
            "b",
            "a",
        );
        // The count started over: nine more refusals are warnings only.
        assert!(observe_run(&mut r, 9).iter().all(|l| *l == Logged::Warn));
        r.observe(&ClientEvent::Reset, "b", "a");
        assert_eq!(observe_run(&mut r, 10).last(), Some(&Logged::Error));
    }

    fn waiting(last_code: Option<u16>) -> ClientEvent<Box<RawValue>> {
        ClientEvent::Status(Status::Waiting {
            retry_in: Duration::from_secs(1),
            attempt: 1,
            last_code,
        })
    }

    #[test]
    fn an_unreadable_token_is_new_again_after_an_answer_or_a_good_read() {
        let path = std::env::temp_dir().join(format!("cvs-unread-{}", ulid::Ulid::new()));
        let agent = AgentConfig {
            id: "a".into(),
            token: crate::config::TokenSource::File(path.clone()),
            wake: Default::default(),
        };
        let after = |event, unread| token_unread(&event, unread, "b", &agent);

        // There is no token file. Only a connect that failed without an
        // answer looks for it.
        for unread in [false, true] {
            assert!(after(waiting(None), unread));
            assert_eq!(
                after(ClientEvent::Status(Status::Connecting), unread),
                unread
            );
            // The home answered, so there was a token.
            assert!(!after(ClientEvent::Status(Status::Open), unread));
            assert!(!after(waiting(Some(1006)), unread));
            assert!(!after(refused(1), unread));
        }

        // The file is back, and the connect failed for another reason.
        std::fs::write(&path, "made-up-token").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        for unread in [false, true] {
            assert!(!after(waiting(None), unread));
        }
        std::fs::remove_file(&path).unwrap();
    }
}
