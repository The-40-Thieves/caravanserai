//! `caravanserai-daemon`: run the machine daemon, claim a card, or list
//! pickups. Logs go to stderr (`RUST_LOG` sets the filter); stdout carries
//! only results: dispatched deliveries, a receipt, or pickups.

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
use caravanserai_daemon::home::{HttpFetcher, Refresh, current_home, refresh_home};
use caravanserai_daemon::install_crypto;
use caravanserai_daemon::pickup::{self, Claim, ClaimError};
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
                };
                claim(&config, c).await
            }
            Command::Pickups {
                config,
                board,
                card,
                session,
            } => pickups(&config, board.zip(card), session).await,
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
    let store = Store::open(&config.state).map_err(|e| e.to_string())?;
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
    daemon.dispatcher = Arc::new(router_for(&config.boards, &endpoint, &slot).await?);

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
    let (board, agent) = config.agent(&c.board, &c.agent).ok_or_else(|| {
        format!(
            "agent {} on board {} is not in the config",
            c.agent, c.board
        )
    })?;
    let ticket: Ticket = board.ticket.clone();
    let token = agent.token.clone();
    let endpoint = config.endpoint();
    let t = ticket.clone();
    let mut home = store
        .call(move |s| current_home(s, &t))
        .await
        .map_err(|e| e.to_string())?;
    // An iroh home is reached through this machine's own endpoint, bound for
    // this one call the first time the home is an iroh home: at the start, or
    // after following a move to one.
    let slot = {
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
    };
    let fetcher = FederatedFetcher {
        inner: Arc::new(HttpFetcher::new(endpoint.clone())?),
        federation: slot.clone(),
    }; // One more try after following a move.
    let mut followed = false;
    let result = loop {
        let api: Arc<dyn BoardApi> = match iroh_home(&home) {
            Some(key) => match slot.get().await {
                Some(f) => Arc::new(IrohBoardApi::new(
                    f.federation,
                    key,
                    &ticket.board,
                    &ticket.key,
                    &c.agent,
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
        match pickup::claim(&store, api.as_ref(), &c).await {
            Ok((receipt, _)) => {
                println!("{}", receipt.text);
                break Ok(());
            }
            Err(ClaimError::Api(e)) if e.is_moved() && !followed => {
                followed = true;
                match refresh_home(&store, &fetcher, &ticket).await {
                    Ok(Refresh::Changed { to, .. }) => home = to,
                    Ok(other) => break Err(format!("the board moved, but {other:?}")),
                    Err(e) => break Err(e.to_string()),
                }
            }
            Err(ClaimError::Api(ApiError::Refused(r))) => {
                break Err(serde_json::to_string(&r).unwrap_or_else(|_| r.to_string()));
            }
            Err(e) => break Err(e.to_string()),
        }
    };
    if let Some(f) = slot.current() {
        f.federation.close().await;
    }
    result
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
