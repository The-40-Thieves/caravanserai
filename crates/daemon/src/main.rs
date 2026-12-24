//! `caravanserai-daemon`: run the machine daemon, claim a card, list
//! pickups, guard a git push, or forget a board's receipts. Logs go to stderr (`RUST_LOG` sets the
//! filter); stdout carries only results: dispatched deliveries, a receipt,
//! pickups, or what was forgotten.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use caravanserai_daemon::adapter::router_for;

use caravanserai_core::Ticket;
use caravanserai_daemon::api::{ApiError, BoardApi, RmcpBoardApi};
use caravanserai_daemon::config::FederationConfig;
use caravanserai_daemon::config::{Config, Loaded};
use caravanserai_daemon::daemon::{BoardEnd, Daemon, Federated, FederationSlot, StartFederation};
use caravanserai_daemon::federation::client::{EventRouter, FederatedFetcher, IrohBoardApi, Node};
use caravanserai_daemon::federation::home::{HomeService, HostClient};
use caravanserai_daemon::federation::transport::{BindOptions, Federation};
use caravanserai_daemon::federation::{iroh_home, machine_key};
use caravanserai_daemon::guard;
use caravanserai_daemon::home::{HttpFetcher, Refresh, current_home, refresh_home};
use caravanserai_daemon::install_crypto;
use caravanserai_daemon::overlap;
use caravanserai_daemon::pickup::{self, Claim, ClaimError};
use caravanserai_daemon::receipts::check_own;
use caravanserai_daemon::store::Store;
use clap::{Parser, Subcommand};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(
    name = "caravanserai-daemon",
    version,
    about = "The caravanserai machine daemon"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the daemon until Ctrl-C.
    Run {
        #[arg(long)]
        config: PathBuf,
    },
    /// Claim a card for a session and record the pickup. Prints the receipt.
    Claim {
        #[arg(long)]
        config: PathBuf,
        #[arg(long)]
        board: String,
        #[arg(long)]
        agent: String,
        #[arg(long)]
        card: String,
        #[arg(long)]
        generation: i64,
        #[arg(long)]
        session: String,
        #[arg(long)]
        lease_ms: Option<u64>,
    },
    /// The git pre-push hook: refuse the push unless each card a pushed
    /// branch is tied to (`branch.<name>.caravanserai-card`) is still held at
    /// the lease epoch this daemon claimed it at. Reads git's ref lines on
    /// stdin; git's remote name and URL arguments are accepted and ignored.
    PrePush {
        #[arg(long)]
        config: PathBuf,
        /// The agent pushing: the newest claim of each card must be by it.
        /// Without this, the CARAVANSERAI_AGENT variable names it (set in
        /// every process a wake starts), then the git config key
        /// caravanserai.agent.
        #[arg(long)]
        agent: Option<String>,
        /// Refuse pushing a branch that is not tied to a card.
        #[arg(long)]
        require_card: bool,
        /// The lease the check's heartbeat renews to. Defaults to the
        /// board's default, 5 minutes.
        #[arg(long)]
        lease_ms: Option<u64>,
        /// How long to wait for each card in all when the home rate-limits
        /// the check's heartbeat (a push soon after a claim or heartbeat).
        #[arg(long, default_value_t = 60_000)]
        max_wait_ms: u64,
        /// Refuse the push when it changes a file another card this daemon
        /// holds on the same board touched, or when that check cannot run.
        /// Without it the guard only warns.
        #[arg(long)]
        refuse_on_overlap: bool,
        /// git's remote name and URL.
        #[arg(hide = true, num_args = 0..=2)]
        remote: Vec<String>,
    },
    /// List pickups of a card, or of a session, one JSON line each.
    Pickups {
        #[arg(long)]
        config: PathBuf,
        #[arg(long, requires = "card", conflicts_with = "session")]
        board: Option<String>,
        #[arg(long, requires = "board")]
        card: Option<String>,
        #[arg(long, required_unless_present = "board")]
        session: Option<String>,
    },
    /// Forget the receipts seen on one board, so that this machine serves it
    /// again after its home was restored from a backup. Stop the daemon
    /// first.
    ///
    /// A restored board uses `seq`s and `dseq`s again, which stops it here
    /// with a failed `fork`, `prev` or `seq` check. Check with whoever runs
    /// the home that it was restored: such a failure is also what a stolen
    /// board key or a home that rewrites its history looks like, and once the
    /// receipts are forgotten this machine can no longer tell. Deliveries
    /// still in an agent's inbox are handed to it again.
    ForgetReceipts {
        #[arg(long)]
        config: PathBuf,
        #[arg(long)]
        board: String,
        /// Do it. Without this, only say what would be given up.
        #[arg(long)]
        yes: bool,
    },
}

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    install_crypto();
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return fail(format!("cannot start the runtime: {e}")),
    };
    let result = runtime.block_on(async {
        match cli.command {
            Command::Run { config } => run(&config).await,
            Command::Claim {
                config,
                board,
                agent,
                card,
                generation,
                session,
                lease_ms,
            } => {
                let c = Claim {
                    board,
                    agent,
                    card,
                    generation,
                    session,
                    lease_ms,
                    message_id: pickup::message_id(),
                };
                claim(&config, c).await
            }
            Command::PrePush {
                config,
                agent,
                require_card,
                lease_ms,
                max_wait_ms,
                refuse_on_overlap,
                remote: _,
            } => {
                let wait = std::time::Duration::from_millis(max_wait_ms);
                pre_push(
                    &config,
                    agent,
                    require_card,
                    lease_ms,
                    wait,
                    refuse_on_overlap,
                )
                .await
            }
            Command::Pickups {
                config,
                board,
                card,
                session,
            } => pickups(&config, board.zip(card), session).await,
            Command::ForgetReceipts { config, board, yes } => {
                forget_receipts(&config, &board, yes).await
            }
        }
    });
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => fail(e),
    }
}

fn fail(message: String) -> ExitCode {
    eprintln!("caravanserai-daemon: {message}");
    ExitCode::FAILURE
}

fn load(path: &Path) -> Result<(Config, Store), String> {
    let Loaded { config, warnings } = Config::load(path)?;
    for w in warnings {
        tracing::warn!("{w}");
    }
    let mut store = Store::open(&config.state).map_err(|e| e.to_string())?;
    if let Some(log) = &config.event_log {
        store = store.with_events(caravanserai_daemon::events::EventLog::open(log.clone()));
    }
    Ok((config, store))
}

async fn run(path: &Path) -> Result<(), String> {
    let (config, store) = load(path)?;
    let home_only = config.boards.is_empty() && config.federation.host.is_some();
    if config.boards.is_empty() && !home_only {
        return Err("the config has no boards this daemon can serve".into());
    }
    let endpoint = config.endpoint();
    let mut daemon = Daemon::new(store.clone(), endpoint.clone())?;
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        stop_signal().await;
        tracing::info!("shutting down");
        let _ = shutdown_tx.send(true);
    });

    // The iroh endpoint. It starts now when a board's ticket names an iroh
    // home or this machine is a home; otherwise the first board whose
    // current home is an iroh home (a stored home record, or a move
    // followed while running) starts it. Its key_id is what other machines'
    // peer policy names.
    let start: StartFederation = {
        let fc = config.federation.clone();
        let shutdown = shutdown_rx.clone();
        Arc::new(move || {
            let (fc, shutdown) = (fc.clone(), shutdown.clone());
            Box::pin(async move { start_federation(&fc, shutdown).await })
        })
    };
    let slot = if config.federation.needed(&config.boards) {
        FederationSlot::ready(start().await?)
    } else {
        FederationSlot::lazy(start)
    };
    daemon.fetcher = Arc::new(FederatedFetcher {
        inner: daemon.fetcher.clone(),
        federation: slot.clone(),
    });
    daemon.federation = slot.clone();
    daemon.dispatcher = Arc::new(router_for(&config.boards, &endpoint, &slot, &store).await?);

    let ends = if home_only {
        let mut shutdown = shutdown_rx.clone();
        let _ = shutdown.wait_for(|s| *s).await;
        Vec::new()
    } else {
        daemon.run(config.boards, shutdown_rx).await
    };
    // The event pump stops on shutdown; closing the endpoint ends the server.
    if let Some(f) = slot.current() {
        f.federation.close().await;
    } // The WAL keeps every write either way; a blocked fold only leaves a
    // larger WAL file for the next start, so it is a warning, not a failure.
    if let Err(e) = store.call(|s| s.checkpoint()).await {
        tracing::warn!(error = %e, "could not fold the WAL back at shutdown");
    }
    // A board that stopped for any reason but shutdown is a failure, so a
    // service manager sees the daemon fail instead of exit cleanly.
    let failed: Vec<String> = ends
        .iter()
        .filter(|(_, end)| *end != BoardEnd::Shutdown)
        .map(|(board, end)| format!("{board}: {end:?}"))
        .collect();
    if failed.is_empty() {
        Ok(())
    } else {
        Err(format!("boards stopped: {}", failed.join(", ")))
    }
}

/// Bind the machine's iroh endpoint and serve it: frames for boards this
/// machine is home to go to the Bun host, wake events to local agents.
async fn start_federation(
    fc: &FederationConfig,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<Federated, String> {
    let machine = Arc::new(machine_key(&fc.key)?);
    let fed = Federation::bind(machine, BindOptions { relay: fc.relay }).await?;
    tracing::info!(key_id = %fed.key_id(), "the machine's iroh endpoint is up; peers name it by this key_id");
    let host = match &fc.host {
        Some(h) => Some(HostClient::new(&h.origin, h.secret_file.clone())?),
        None => None,
    };
    let service = Arc::new(HomeService::new(host));
    let events = Arc::new(EventRouter::new());
    // The server ends when the endpoint closes, the pump on shutdown.
    let _server = fed.serve(Arc::new(Node {
        home: service.clone(),
        events: events.clone(),
    }));
    tokio::spawn(service.pump_events(fed.clone(), shutdown));
    Ok(Federated {
        federation: fed,
        events,
        poll: std::time::Duration::from_secs(120),
    })
}

/// Wait for Ctrl-C, or on Unix also SIGTERM (what service managers send).
/// If a handler cannot be installed, wait on the other one alone.
async fn stop_signal() {
    let ctrl_c = async {
        if tokio::signal::ctrl_c().await.is_err() {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(unix)]
    let term = async {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        () = ctrl_c => {}
        () = term => {}
    }
}

async fn claim(path: &Path, c: Claim) -> Result<(), String> {
    let (config, store) = load(path)?;
    // An agent not in the config has no key, and `at_home` refuses it.
    let key = config
        .agent(&c.board, &c.agent)
        .map(|(board, _)| board.ticket.key.clone())
        .unwrap_or_default();
    let slot = one_shot_endpoint(&config);
    let outcome = at_home(&config, &store, &slot, &c.board, &c.agent, |api| {
        let (store, c, key) = (store.clone(), c.clone(), key.clone());
        async move { pickup::claim(&store, api.as_ref(), &c, &key).await }
    })
    .await;
    close_endpoint(&slot).await;
    let receipt = outcome?.map_err(|e| match e {
        ClaimError::Api(ApiError::Refused(r)) => {
            serde_json::to_string(&r).unwrap_or_else(|_| r.to_string())
        }
        e => e.to_string(),
    })?;
    println!("{}", receipt.0.text);
    Ok(())
}

/// Run `op` against the board's current home as `agent`, following one
/// move. An iroh home is reached through `slot`, which the caller closes. The outer error is a failure to reach the home at all; the inner
/// result is `op`'s.
async fn at_home<T, F, Fut>(
    config: &Config,
    store: &Store,
    slot: &FederationSlot,
    board_id: &str,
    agent_id: &str,
    mut op: F,
) -> Result<Result<T, ClaimError>, String>
where
    F: FnMut(Arc<dyn BoardApi>) -> Fut,
    Fut: std::future::Future<Output = Result<T, ClaimError>>,
{
    let (board, agent) = config
        .agent(board_id, agent_id)
        .ok_or_else(|| format!("agent {agent_id} on board {board_id} is not in the config"))?;
    let ticket: Ticket = board.ticket.clone();
    let token = agent.token.clone();
    let endpoint = config.endpoint();
    let t = ticket.clone();
    let mut home = store
        .call(move |s| current_home(s, &t))
        .await
        .map_err(|e| e.to_string())?;
    let fetcher = FederatedFetcher {
        inner: Arc::new(HttpFetcher::new(endpoint.clone())?),
        federation: slot.clone(),
    }; // One more try after following a move.
    let mut followed = false;
    loop {
        let api: Arc<dyn BoardApi> = match iroh_home(&home) {
            Some(key) => match slot.get().await {
                Some(f) => Arc::new(IrohBoardApi::new(
                    f.federation,
                    key,
                    &ticket.board,
                    &ticket.key,
                    agent_id,
                )),
                None => break Err(format!("cannot reach the iroh home {home}")),
            },
            None => Arc::new(RmcpBoardApi::new(
                &endpoint,
                &home,
                &ticket.board,
                token.clone(),
            )),
        };
        match op(api).await {
            Err(ClaimError::Api(e)) if e.is_moved() && !followed => {
                followed = true;
                match refresh_home(store, &fetcher, &ticket).await {
                    Ok(Refresh::Changed { to, .. }) => home = to,
                    // Another process here, the running daemon say, stored
                    // the move first.
                    Ok(Refresh::Same(to) | Refresh::Unverified { home: to, .. }) if to != home => {
                        home = to;
                    }
                    Ok(other) => break Err(format!("the board moved, but {other:?}")),
                    Err(e) => break Err(e.to_string()),
                }
            }
            other => break Ok(other),
        }
    }
}

/// This machine's iroh endpoint for one-shot commands. An iroh home is
/// reached through it, bound the first time a call needs one (at the start,
/// or after following a move to one) and shared by every later call until
/// [`close_endpoint`].
fn one_shot_endpoint(config: &Config) -> FederationSlot {
    let fc = config.federation.clone();
    FederationSlot::lazy(Arc::new(move || {
        let fc = fc.clone();
        Box::pin(async move {
            let machine = Arc::new(machine_key(&fc.key)?);
            let fed = Federation::bind(machine, BindOptions { relay: fc.relay }).await?;
            Ok(Federated {
                federation: fed,
                events: Arc::new(EventRouter::new()),
                poll: std::time::Duration::from_secs(120),
            })
        })
    }))
}

/// Close the endpoint, if a call bound it.
async fn close_endpoint(slot: &FederationSlot) {
    if let Some(f) = slot.current() {
        f.federation.close().await;
    }
}

/// The pre-push guard: refuse the push unless every card a pushed branch is
/// tied to is still held, by the agent pushing, at the lease epoch this
/// daemon claimed it at.
async fn pre_push(
    path: &Path,
    agent: Option<String>,
    require_card: bool,
    lease_ms: Option<u64>,
    max_wait: std::time::Duration,
    refuse_on_overlap: bool,
) -> Result<(), String> {
    let mut stdin = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut stdin)
        .map_err(|e| format!("cannot read the refs to push: {e}"))?;
    let updates = guard::parse_updates(&stdin)?;
    let cards = guard::plan(&updates, &guard::GitBindings, require_card)?;
    if cards.is_empty() {
        return Ok(());
    }
    let env = std::env::var_os(guard::AGENT_ENV).map(|a| a.to_string_lossy().into_owned());
    let agent = guard::pusher(agent, env, guard::GitBindings::agent)?;
    let (config, store) = load(path)?;
    let mut refused = Vec::new();
    let mut confirmed = Vec::new();
    // One iroh endpoint for every card in the push, bound only if one of
    // them has an iroh home.
    let slot = one_shot_endpoint(&config);
    for b in &cards {
        let pickup = match guard::held_pickup(&store, b, agent.as_deref()) {
            Ok(p) => p,
            Err(e) => {
                refused.push(e);
                continue;
            }
        };
        let Some((board, _)) = config.agent(&b.board, &pickup.agent) else {
            refused.push(format!(
                "agent {} on board {} is not in the config",
                pickup.agent, b.board
            ));
            continue;
        };
        let key = board.ticket.key.clone();
        // Taken before the heartbeat leaves, so the lease it renews is held
        // at least until `held_until` of this instant.
        let sent = std::time::Instant::now();
        // One allowance for this card, whichever home answers.
        let left = &std::cell::Cell::new(max_wait);
        let outcome = at_home(&config, &store, &slot, &b.board, &pickup.agent, |api| {
            let (key, pickup) = (key.clone(), pickup.clone());
            async move {
                guard::confirm(api.as_ref(), &key, &pickup, lease_ms, left)
                    .await
                    .map_err(ClaimError::Api)
            }
        })
        .await;
        match outcome {
            Ok(Ok(receipt)) => {
                // The receipt joins the ones seen before, and one that
                // contradicts them says nothing about who holds the lease.
                let joined = check_own(&store, &receipt.text, &b.board, &key).await;
                if let Err(e) = joined
                    .map_err(|e| e.to_string())
                    .and_then(|r| r.map_err(|bad| bad.to_string()))
                {
                    refused.push(format!(
                        "cannot trust the lease check for card {} on board {} ({e})",
                        b.card, b.board
                    ));
                    continue;
                }
                store.events().record(
                    &caravanserai_daemon::events::Event::sent(
                        &b.board,
                        &pickup.agent,
                        "card.heartbeat",
                        &receipt,
                    )
                    .in_session(&pickup.session)
                    .to(Some("@board".into())),
                );
                eprintln!(
                    "caravanserai-daemon: card {} on board {} is held at lease epoch {}",
                    b.card, b.board, pickup.lease_epoch
                );
                confirmed.push((b.clone(), guard::held_until(sent, lease_ms)));
            }
            Ok(Err(ClaimError::Api(e))) => refused.push(guard::refusal(b, &e)),
            Ok(Err(e)) => refused.push(e.to_string()),
            Err(e) => refused.push(format!(
                "cannot reach the home of board {} to check card {}, so the push is refused ({e})",
                b.board, b.card
            )),
        }
    }
    close_endpoint(&slot).await;
    if refused.is_empty() {
        refused.extend(overlap_check(&config, &store, &updates, &cards, refuse_on_overlap).await);
    }
    // Checking later cards, or the overlap check, can take longer than an
    // earlier card's lease (a rate-limit wait), so each must still be held
    // now.
    for b in guard::lapsed(&confirmed, std::time::Instant::now()) {
        refused.push(format!(
            "the lease on card {} on board {} may have passed while later cards were checked; push again",
            b.card, b.board
        ));
    }
    if refused.is_empty() {
        Ok(())
    } else {
        Err(format!("push refused: {}", refused.join("; ")))
    }
}

/// Warn when the push changes files another card this daemon holds on the
/// same board also touched (design/0005 section 3). Returns the reasons to
/// refuse, which are only ever given under `--refuse-on-overlap`.
async fn overlap_check(
    config: &Config,
    store: &Store,
    updates: &[guard::Update],
    cards: &[guard::Binding],
    refuse_on_overlap: bool,
) -> Vec<String> {
    let mut refused = Vec::new();
    let mut cannot_check = |why: String| {
        if refuse_on_overlap {
            refused.push(format!(
                "the overlap check could not run, so the push is refused ({why})"
            ));
        } else {
            eprintln!("caravanserai-daemon: the overlap check could not run ({why})");
        }
    };
    let others = match overlap::other_held(store, cards) {
        Ok(o) => o,
        Err(e) => {
            cannot_check(format!("cannot read the pickups: {e}"));
            return refused;
        }
    };
    if others.is_empty() {
        return refused;
    }
    let pushed = match overlap::pushed_files(Path::new("."), updates) {
        Ok(p) => p,
        Err(e) => {
            cannot_check(e);
            return refused;
        }
    };
    let cfg = &config.agent_graph;
    let report = overlap::report(&others, &pushed, |p| async move {
        overlap::card_touches(cfg, &p.board, &p.card).await
    })
    .await;
    for why in report.unchecked {
        cannot_check(why);
    }
    for o in &report.overlaps {
        if refuse_on_overlap {
            refused.push(format!("the push overlaps {}", o.describe()));
        } else {
            eprintln!(
                "caravanserai-daemon: warning: the push overlaps {}",
                o.describe()
            );
        }
    }
    refused
}

async fn pickups(
    path: &Path,
    card: Option<(String, String)>,
    session: Option<String>,
) -> Result<(), String> {
    let (_, store) = load(path)?;
    let list = match (card, session) {
        (Some((board, card)), None) => store.pickups_for_card(&board, &card),
        (None, Some(session)) => store.pickups_for_session(&session),
        _ => return Err("give --board and --card, or --session".into()),
    }
    .map_err(|e| e.to_string())?;
    for p in list {
        println!("{}", serde_json::to_string(&p).map_err(|e| e.to_string())?);
    }
    Ok(())
}

/// Forget one board's receipts, when there are any, nothing else has the
/// store open and the operator said yes to what it costs.
async fn forget_receipts(path: &Path, board: &str, yes: bool) -> Result<(), String> {
    let (_, store) = load(path)?;
    let known = store.receipts_known(board).map_err(|e| e.to_string())?;
    if known == 0 {
        return Err(format!(
            "no receipts of board {board} are remembered here, so there is nothing to forget"
        ));
    }
    // A daemon that serves the board would go on by what it read before.
    if store.is_open_elsewhere().map_err(|e| e.to_string())? {
        return Err("another process has the state file open; stop the daemon first".into());
    }
    eprintln!(
        "caravanserai-daemon: without the receipts it has seen of board {board} ({known}), this \
         machine cannot tell whether the board's key signed two histories up to now. Do this only \
         if whoever runs the board's home confirms that it was restored from a backup. Deliveries \
         still in an agent's inbox are handed to it again, and the pre-push guard refuses each \
         card of the board until it is claimed again."
    );
    if !yes {
        return Err("nothing was forgotten; give --yes to forget them".into());
    }
    let n = store.forget_receipts(board).map_err(|e| e.to_string())?;
    println!("forgot the receipts seen of board {board}: {n}");
    Ok(())
}
