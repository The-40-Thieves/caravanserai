//! The caravanserai machine daemon (THE-1926).
//!
//! One daemon runs per machine. For each board it is configured with, it
//! keeps one outbound WebSocket per local agent to the board's home: the
//! partyline `wake` channel of spec/v1.md section 9.3. A wake event makes
//! the daemon read that agent's inbox over MCP (section 11) and hand the new
//! deliveries to a [`sync::Dispatcher`]. The daemon never acks on an agent's
//! behalf: acking is the woken session's job.
//!
//! The daemon also records which session picked up which card
//! ([`pickup::claim`]). That table is the join key agent-graph reads.
//!
//! Modules:
//!
//! * [`config`]: the TOML config and token sources.
//! * [`store`]: the daemon's own SQLite file.
//! * [`home`]: finding a board's current home (sections 12.2 to 12.4).
//! * [`http`]: HTTP clients that never send a loopback call to a proxy.
//! * [`json`]: reading JSON another party wrote, exactly as it was written.
//! * [`api`]: board calls over MCP, behind the [`api::BoardApi`] trait.
//! * [`wake`]: the partyline channel and a transport that sends a bearer token.
//! * [`sync`]: reading the inbox and dispatching new deliveries.
//! * [`pickup`]: claims and the pickup record.
//! * [`guard`]: the git pre-push fencing guard (THE-1928).
//! * [`overlap`]: the guard's warning when a push changes files another
//!   held card touched, read from agent-graph (THE-2035).
//! * [`adapter`]: how a sync's new deliveries reach each agent: the stdout
//!   line, a command, an ACP session or an A2A message (THE-1927).
//! * [`federation`]: the machine key and frames over iroh, for boards whose
//!   home is `iroh:<key_id>` and for the boards this machine's host serves
//!   (section 12.5, THE-1929).
//! * [`events`]: the JSON-lines event log agent-graph reads (THE-2031).
//! * [`daemon`]: the runner that ties them together.

#![forbid(unsafe_code)]

pub mod adapter;
pub mod api;
pub mod config;
pub mod daemon;
pub mod events;
pub mod federation;
pub mod guard;
pub mod home;
pub mod http;
pub mod json;
pub mod overlap;
pub mod pickup;
pub mod receipts;
pub mod store;
pub mod sync;
pub mod wake;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

/// A boxed, sendable future. The daemon's traits return these so they can
/// be used as trait objects.
pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Install the ring crypto provider for rustls, once per process. Later
/// calls do nothing.
///
/// rustls 0.23.48 deprecated ring's provider because it has no
/// post-quantum key exchange. partyline-client installs the same provider,
/// and ring keeps the build free of a C toolchain for aws-lc.
#[allow(deprecated)]
pub fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Maps a home locator (`https://host/boards/{board}`) to the base URL the
/// daemon actually dials, for both MCP and the wake socket.
///
/// The default is the locator itself. Tests map it to a plain `http://`
/// listener, since a home locator is always `https`.
#[derive(Clone)]
pub struct Endpoint(Arc<dyn Fn(&str) -> String + Send + Sync>);

impl Endpoint {
    /// Dial the home locator as written.
    pub fn direct() -> Self {
        Endpoint(Arc::new(|home| home.to_owned()))
    }

    /// Dial whatever `f` returns for a home locator.
    pub fn new(f: impl Fn(&str) -> String + Send + Sync + 'static) -> Self {
        Endpoint(Arc::new(f))
    }

    /// The base URL for `home`, without a trailing slash.
    pub fn url(&self, home: &str) -> String {
        (self.0)(home).trim_end_matches('/').to_owned()
    }
}

impl Default for Endpoint {
    fn default() -> Self {
        Endpoint::direct()
    }
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Endpoint")
    }
}
