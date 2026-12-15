//! `caravanserai-daemon`: run the machine daemon, claim a card, or list
//! pickups. Logs go to stderr (`RUST_LOG` sets the filter); stdout carries
//! only results: dispatched deliveries, a receipt, or pickups.

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use caravanserai_daemon::adapter::router_for;

use caravanserai_core::Ticket;
use caravanserai_daemon::api::{ApiError, RmcpBoardApi};
use caravanserai_daemon::config::{Config, Loaded};
use caravanserai_daemon::daemon::{BoardEnd, Daemon};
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
    if config.boards.is_empty() {
        return Err("the config has no boards this daemon can serve".into());
    }
    let endpoint = config.endpoint();
    let mut daemon = Daemon::new(store.clone(), endpoint.clone())?;
    daemon.dispatcher = Arc::new(router_for(&config.boards, &endpoint).await?);
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        stop_signal().await;
        tracing::info!("shutting down");
        let _ = shutdown_tx.send(true);
    });
    let ends = daemon.run(config.boards, shutdown_rx).await;
    // The WAL keeps every write either way; a blocked fold only leaves a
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
    // One more try after following a move.
    let mut followed = false;
    loop {
        let api = RmcpBoardApi::new(&endpoint, &home, &ticket.board, token.clone());
        match pickup::claim(&store, &api, &c).await {
            Ok((receipt, _)) => {
                println!("{}", receipt.text);
                return Ok(());
            }
            Err(ClaimError::Api(e)) if e.is_moved() && !followed => {
                followed = true;
                let fetcher = HttpFetcher::new(endpoint.clone())?;
                match refresh_home(&store, &fetcher, &ticket)
                    .await
                    .map_err(|e| e.to_string())?
                {
                    Refresh::Changed { to, .. } => home = to,
                    other => return Err(format!("the board moved, but {other:?}")),
                }
            }
            Err(ClaimError::Api(ApiError::Refused(r))) => {
                return Err(serde_json::to_string(&r).unwrap_or_else(|_| r.to_string()));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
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
