//! The daemon's TOML config.
//!
//! ```toml
//! state = "state/daemon.sqlite"
//!
//! [[boards]]
//! ticket = "caravanserai:1/01JF3Q2Z8X5V7W9Y0A1B2C3D4E?key=ed25519:...&home=https://..."
//!
//! [[boards.agents]]
//! id = "codex@cave"
//! token_file = "tokens/codex"
//!
//! [[boards.agents]]
//! id = "claude-code@cave"
//! token_env = "CLAUDE_BOARD_TOKEN"
//! ```
//!
//! Tokens are never written in the config. Each agent names exactly one of
//! `token_file` or `token_env`, and the daemon reads the token again on every
//! connect and every new MCP client, so a rotated token file is picked up.
//! On Unix a token file that the daemon's user owns must be private to it.
//! Relative paths are relative to the config file's directory.
//!
//! A home on this machine served without TLS (a Bun host on a loopback
//! port, say) still has an `https` home locator in its ticket. Give the
//! board `dial = "http://127.0.0.1:8787"`: an origin only, on a loopback
//! host (`127.0.0.1`, `[::1]` or `localhost`), so a token never crosses the
//! network in plain text. When the daemon dials a home whose authority is
//! the ticket home's, it uses `dial`'s origin instead of `https://<authority>`
//! and keeps the path. Homes elsewhere (after a move) are dialed as written.
//!
//! ```toml
//! [[boards]]
//! ticket = "caravanserai:1/...&home=https://a.example/boards/..."
//! dial = "http://127.0.0.1:8787"
//! ```
//!
//! A board whose home is another machine (`home=iroh:<key_id>`) is reached
//! over iroh, with this machine's key. Its agents give no token: the home's
//! peer policy names this machine instead. They are woken on stdout or over
//! ACP, whose sessions the daemon serves the board's MCP tools itself. A
//! command, A2A or webhook wake needs an HTTPS home. The machine key is
//! made on first run and never leaves the machine; the daemon logs its
//! `key_id` at start, for the home's peer policy. A machine that is a home for other machines names its Bun host's
//! loopback federation endpoint and the secret file that host keeps:
//!
//! ```toml
//! [federation]
//! key = "machine.key"                       # default: beside `state`
//! host = "http://127.0.0.1:7466"            # this machine is a home
//! host_secret_file = "federation.secret"
//! relay = true                              # iroh relays; default true
//! ```
//!
//! The event log agent-graph reads ([`crate::events`]) is off unless the
//! config has an `[event_log]` section. Every key is optional:
//!
//! ```toml
//! [event_log]
//! path = "events.jsonl"      # default: beside `state`
//! max_bytes = 10485760       # rotate past this size; default 10 MiB
//! keep = 5                   # rotated files kept; default 5
//! ```
//!
//! The pre-push guard asks agent-graph which files other claimed cards
//! touched ([`crate::overlap`]). Both keys are optional:
//!
//! ```toml
//! [agent_graph]
//! bin = "agent-graph"        # default: found on PATH
//! timeout_ms = 5000          # per card; default 5 seconds
//! ```

use std::path::{Path, PathBuf};

use caravanserai_core::{Ticket, is_agent_id};

use crate::Endpoint;
use crate::events::{DEFAULT_KEEP, DEFAULT_MAX_BYTES, EventLogConfig};
use serde::Deserialize;

/// A parsed config.
#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    /// The daemon's SQLite file.
    pub state: PathBuf,
    /// The boards to serve: every board in the file.
    pub boards: Vec<BoardConfig>,
    /// The machine key and this machine's role as a home (THE-1929).
    pub federation: FederationConfig,
    /// The event log, when the config has an `[event_log]` section.
    pub event_log: Option<EventLogConfig>,
    /// How the pre-push guard reaches agent-graph.
    pub agent_graph: AgentGraphConfig,
}

/// The agent-graph command the pre-push guard runs to find overlapping work.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentGraphConfig {
    /// The program: a name looked up on PATH, or a path.
    pub bin: String,
    /// How long one `card-touches` call may take.
    pub timeout: std::time::Duration,
}

/// The default `[agent_graph] timeout_ms`.
pub const DEFAULT_AGENT_GRAPH_TIMEOUT_MS: u64 = 5_000;

impl Default for AgentGraphConfig {
    fn default() -> Self {
        Self {
            bin: "agent-graph".into(),
            timeout: std::time::Duration::from_millis(DEFAULT_AGENT_GRAPH_TIMEOUT_MS),
        }
    }
}

/// Federation over iroh (spec/v1.md section 12.5).
#[derive(Debug, Clone, PartialEq)]
pub struct FederationConfig {
    /// The machine key file: made on first run, never replaced. Default
    /// `machine.key` next to the state file.
    pub key: PathBuf,
    /// This machine's Bun host, when it is a home for other machines: its
    /// loopback federation endpoint and the secret file both read.
    pub host: Option<HostEndpoint>,
    /// Use iroh's public relays and address lookup. Default true.
    pub relay: bool,
}

/// The Bun host's loopback federation endpoint.
#[derive(Debug, Clone, PartialEq)]
pub struct HostEndpoint {
    /// A loopback origin, such as `http://127.0.0.1:7466`.
    pub origin: String,
    /// The file `federationSecret()` keeps.
    pub secret_file: PathBuf,
}

impl FederationConfig {
    /// Whether the daemon starts its iroh endpoint at once: a board's ticket
    /// names an iroh home, or this machine is a home. A board that reaches an
    /// iroh home only later (a stored record, a move) starts it then.
    pub fn needed(&self, boards: &[BoardConfig]) -> bool {
        self.host.is_some() || boards.iter().any(|b| b.ticket.home.starts_with("iroh:"))
    }
}

/// One board.
#[derive(Debug, Clone, PartialEq)]
pub struct BoardConfig {
    pub ticket: Ticket,
    pub agents: Vec<AgentConfig>,
    /// A loopback origin to dial instead of the ticket home's authority.
    pub dial: Option<String>,
}

impl BoardConfig {
    /// The board ID.
    pub fn board(&self) -> &str {
        &self.ticket.board
    }
}

/// One local agent on a board.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentConfig {
    pub id: String,
    pub token: TokenSource,
    /// How the daemon wakes the agent. The default prints a line on stdout.
    pub wake: WakeConfig,
}

/// How the daemon reaches an agent when it has new deliveries (THE-1927).
#[derive(Debug, Clone, PartialEq, Default)]
pub enum WakeConfig {
    /// One JSON line per delivery on stdout.
    #[default]
    Stdout,
    /// Run a program with the wake prompt on stdin.
    Command(CommandWake),
    /// Spawn an ACP agent with the board's MCP server, one session per card.
    Acp(AcpWake),
    /// Send the wake prompt as an A2A `SendMessage`.
    A2a(A2aWake),
    /// Post the wake prompt to a URL as JSON.
    Webhook(WebhookWake),
}

/// `adapter = "command"`.
#[derive(Debug, Clone, PartialEq)]
pub struct CommandWake {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    /// Kill the program if it runs longer than this.
    pub timeout: Option<std::time::Duration>,
}

/// `adapter = "acp"`.
#[derive(Debug, Clone, PartialEq)]
pub struct AcpWake {
    pub program: String,
    pub args: Vec<String>,
    /// The session's working directory. Absolute.
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    /// How the daemon answers the agent's permission requests.
    pub permission: Permission,
    /// The wait for `initialize`, `session/new` and the MCP connection.
    pub connect_timeout: std::time::Duration,
    /// How long an idle session is kept for the next wake on its card.
    pub idle_timeout: std::time::Duration,
    /// The longest one prompt turn may run. When it passes, the session is
    /// ended with the processes the agent started. None (the default): no
    /// limit.
    pub turn_timeout: Option<std::time::Duration>,
    /// Refuse a session whose agent does not connect to the board's MCP
    /// server within `connect_timeout`.
    pub mcp_check: bool,
}

/// The answer to an ACP `session/request_permission`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Permission {
    /// Pick the agent's `reject_once` option.
    #[default]
    Reject,
    /// Pick the agent's `allow_once` option.
    Allow,
}

/// `adapter = "a2a"`. Its `Debug` output shows only the endpoint's origin,
/// because the URL's path or query may carry a secret.
#[derive(Clone, PartialEq)]
pub struct A2aWake {
    /// The agent's A2A JSON-RPC endpoint. On `http://` loopback nothing
    /// proves who listens there, so whoever holds the port gets the token.
    pub url: String,
    /// A bearer token for the endpoint.
    pub token: Option<TokenSource>,
    pub timeout: std::time::Duration,
}

impl std::fmt::Debug for A2aWake {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("A2aWake")
            .field("url", &crate::adapter::a2a::redacted_origin(&self.url))
            .field("token", &self.token)
            .field("timeout", &self.timeout)
            .finish()
    }
}

/// `adapter = "webhook"`. Its `Debug` output shows only the URL's origin,
/// because the URL's path or query may carry a secret.
#[derive(Clone, PartialEq)]
pub struct WebhookWake {
    /// The URL each wake is posted to. On `http://` loopback nothing proves
    /// who listens there, so whoever holds the port gets the token.
    pub url: String,
    /// A bearer token for the URL.
    pub token: Option<TokenSource>,
    pub timeout: std::time::Duration,
}

impl std::fmt::Debug for WebhookWake {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebhookWake")
            .field("url", &crate::adapter::webhook::redacted_origin(&self.url))
            .field("token", &self.token)
            .field("timeout", &self.timeout)
            .finish()
    }
}

/// The environment variables the daemon sets itself on every wake.
pub const WAKE_ENV: [&str; 5] = [
    "CARAVANSERAI_BOARD",
    "CARAVANSERAI_AGENT",
    "CARAVANSERAI_CARD",
    "CARAVANSERAI_EPOCH",
    "CARAVANSERAI_DSEQ",
];

/// The prefix kept for the daemon's own variables: a config `env` table may
/// not name one under it.
pub const ENV_PREFIX: &str = "CARAVANSERAI_";

/// `name` as the system compares variable names: Windows ignores case.
fn env_key(name: &str) -> String {
    if cfg!(windows) {
        name.to_uppercase()
    } else {
        name.to_owned()
    }
}

/// Where an agent's token comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenSource {
    /// A file holding the token. Surrounding whitespace is ignored. On Unix
    /// one that the daemon's user owns must be private to it.
    File(PathBuf),
    /// An environment variable holding the token.
    Env(String),
    /// No token: the agent's board has an iroh home, where peer policy for
    /// this machine takes the place of a token (spec/v1.md section 12.5).
    None,
}

/// A token. Its `Debug` output never shows the value.
#[derive(Clone, PartialEq, Eq)]
pub struct Token(String);

impl Token {
    /// The token value. Never log it.
    pub fn secret(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(redacted)")
    }
}

impl TokenSource {
    /// Read the token now. The error names the source, never the value.
    pub fn read(&self) -> Result<Token, String> {
        let raw = match self {
            TokenSource::File(path) => read_token_file(path)?,
            TokenSource::Env(name) => std::env::var(name)
                .map_err(|_| format!("{} is not set or not UTF-8", self.describe()))?,
            TokenSource::None => {
                return Err("this agent's board has an iroh home, where it has no token".into());
            }
        };
        let token = raw.trim();
        if token.is_empty() {
            return Err(format!("{} is empty", self.describe()));
        }
        if token.chars().any(|c| c.is_control() || c == ' ') {
            return Err(format!("{} holds more than one token", self.describe()));
        }
        Ok(Token(token.to_owned()))
    }

    /// A description for logs: the file or variable name. A name not written
    /// the usual way is left out: it may be a token given as `token_env` by
    /// mistake.
    pub fn describe(&self) -> String {
        match self {
            TokenSource::File(path) => format!("token file {}", path.display()),
            TokenSource::Env(name) if is_usual_env_name(name) => {
                format!("environment variable {name}")
            }
            TokenSource::Env(_) => {
                "the environment variable token_env names (not shown, in case it is a token)".into()
            }
            TokenSource::None => "no token (an iroh home)".into(),
        }
    }
}

/// Read the token file at `path`. On Unix one that the daemon's user owns
/// and other users can open is refused. One of root or another user is used,
/// with one warning when every user can open it: a secret mounted into a
/// container looks like that, and this user often cannot change its mode.
fn read_token_file(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let unread = |e: std::io::Error| format!("cannot read token file {}: {e}", path.display());
    let mut file = std::fs::File::open(path).map_err(unread)?;
    // Read first: a directory must be reported as one, not as a file open to others.
    let mut text = String::new();
    file.read_to_string(&mut text).map_err(unread)?;
    // The open file, so that the file checked is the file read.
    #[cfg(unix)]
    check_access(path, &file.metadata().map_err(unread)?)?;
    Ok(text)
}

/// Refuse the token file at `path`, or warn about it, by who can open it. On
/// Windows the directory's ACL decides.
#[cfg(unix)]
fn check_access(path: &Path, meta: &std::fs::Metadata) -> Result<(), String> {
    use std::collections::BTreeSet;
    use std::os::unix::fs::MetadataExt;
    use std::sync::Mutex;
    /// The files already warned about. One is read on every connect, and for
    /// an ACP session on every request.
    static WARNED: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

    let mode = meta.mode() & 0o777;
    match token_file_access(mode, meta.uid(), nix::unistd::geteuid().as_raw()) {
        Access::Private => Ok(()),
        Access::Refused => Err(format!(
            "token file {p} is open to other users (mode {mode:o}), so make it private (on a read-only mount, use a private copy instead): chmod 600 '{quoted}'",
            p = path.display(),
            // For a POSIX shell.
            quoted = path.display().to_string().replace('\'', r"'\''")
        )),
        Access::OpenToAll => {
            let mut warned = WARNED.lock().unwrap_or_else(|e| e.into_inner());
            if warned.insert(path.to_owned()) {
                tracing::warn!(
                    file = %path.display(), mode = %format!("{mode:o}"),
                    "every user of this machine can open this token file. It is used because it belongs to root or to another user, as a secret mounted into a container does. On a machine that others use, make it private with chmod 600, or give the daemon's user its own copy with mode 600, and replace the token"
                );
            }
            Ok(())
        }
    }
}

/// What to do with a token file.
#[cfg(unix)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Access {
    /// Use it: only those its owner chose can open it.
    Private,
    /// Its owner is the daemon's user, who can close it to others.
    Refused,
    /// Use it with a warning.
    OpenToAll,
}

/// `owner` is the file's user ID and `me` the daemon's effective one.
///
/// Root's files are never refused, not even to a daemon that runs as root: in
/// a container it owns its read-only secret mount and cannot change it. And
/// group access to a file of someone else is how they let the daemon in.
#[cfg(unix)]
fn token_file_access(mode: u32, owner: u32, me: u32) -> Access {
    if mode & 0o077 == 0 {
        Access::Private
    } else if owner == me && owner != 0 {
        Access::Refused
    } else if mode & 0o007 != 0 {
        Access::OpenToAll
    } else {
        Access::Private
    }
}

/// A config and any warnings from reading it.
#[derive(Debug, Clone, PartialEq)]
pub struct Loaded {
    pub config: Config,
    /// One line per warning, for the log. None today: since iroh homes are
    /// served, no board is skipped.
    pub warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    state: String,
    #[serde(default)]
    boards: Vec<RawBoard>,
    federation: Option<RawFederation>,
    event_log: Option<RawEventLog>,
    agent_graph: Option<RawAgentGraph>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAgentGraph {
    bin: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawEventLog {
    path: Option<String>,
    max_bytes: Option<u64>,
    keep: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawFederation {
    key: Option<String>,
    host: Option<String>,
    host_secret_file: Option<String>,
    relay: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawBoard {
    ticket: String,
    dial: Option<String>,
    #[serde(default)]
    agents: Vec<RawAgent>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAgent {
    id: String,
    token_file: Option<String>,
    token_env: Option<String>,
    /// Only here to refuse it with a clear message.
    token: Option<toml::Value>,
    wake: Option<RawWake>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawWake {
    adapter: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    env: Option<std::collections::BTreeMap<String, String>>,
    timeout_s: Option<u64>,
    permission: Option<String>,
    connect_timeout_s: Option<u64>,
    idle_timeout_s: Option<u64>,
    turn_timeout_s: Option<u64>,
    mcp_check: Option<bool>,
    url: Option<String>,
    token_file: Option<String>,
    token_env: Option<String>,
    token: Option<toml::Value>,
}

impl RawWake {
    /// The keys given, by name, for refusing ones an adapter does not take.
    fn given(&self) -> Vec<&'static str> {
        let all = [
            ("command", self.command.is_some()),
            ("args", self.args.is_some()),
            ("cwd", self.cwd.is_some()),
            ("env", self.env.is_some()),
            ("timeout_s", self.timeout_s.is_some()),
            ("permission", self.permission.is_some()),
            ("connect_timeout_s", self.connect_timeout_s.is_some()),
            ("idle_timeout_s", self.idle_timeout_s.is_some()),
            ("turn_timeout_s", self.turn_timeout_s.is_some()),
            ("mcp_check", self.mcp_check.is_some()),
            ("url", self.url.is_some()),
            ("token_file", self.token_file.is_some()),
            ("token_env", self.token_env.is_some()),
        ];
        all.into_iter()
            .filter(|(_, g)| *g)
            .map(|(k, _)| k)
            .collect()
    }
}

fn parse_wake(raw: RawWake, base: &Path, at: &str) -> Result<WakeConfig, String> {
    use std::time::Duration;
    if raw.token.is_some() {
        return Err(format!(
            "{at}: tokens are never written in the config; use token_file or token_env"
        ));
    }
    let allowed: &[&str] = match raw.adapter.as_str() {
        "stdout" => &[],
        "command" => &["command", "args", "cwd", "env", "timeout_s"],
        "acp" => &[
            "command",
            "args",
            "cwd",
            "env",
            "permission",
            "connect_timeout_s",
            "idle_timeout_s",
            "turn_timeout_s",
            "mcp_check",
        ],
        "a2a" | "webhook" => &["url", "token_file", "token_env", "timeout_s"],
        _ => {
            return Err(format!(
                "{at}.adapter: this is not an adapter (stdout, command, acp, a2a or webhook)"
            ));
        }
    };
    if let Some(key) = raw.given().into_iter().find(|k| !allowed.contains(k)) {
        return Err(format!(
            "{at}.{key}: the {} adapter does not take {key}",
            raw.adapter
        ));
    }
    let seconds = |v: Option<u64>, key: &str, default: u64| -> Result<Duration, String> {
        match v.unwrap_or(default) {
            0 => Err(format!("{at}.{key}: must be at least 1")),
            s => Ok(Duration::from_secs(s)),
        }
    };
    let env = |env: Option<std::collections::BTreeMap<String, String>>| -> Result<Vec<(String, String)>, String> {
        let env = env.unwrap_or_default();
        for name in env.keys() {
            // Not repeated: it may be a whole `NAME=value`.
            if !is_env_name(name) {
                let why = if name.is_empty() {
                    "it is empty"
                } else if name.contains('=') {
                    "it has a = in it"
                } else {
                    "it has a NUL in it"
                };
                return Err(format!("{at}.env: a key is not a variable name: {why}"));
            }
            if env_key(name).starts_with(ENV_PREFIX) {
                // Not repeated: more than a name may follow the prefix.
                return Err(format!(
                    "{at}.env: a key is set by the daemon: names starting with {ENV_PREFIX} are kept for it"
                ));
            }
        }
        Ok(env.into_iter().collect())
    };
    let program = |command: Option<String>| -> Result<String, String> {
        let c = command.map(|c| c.trim().to_owned()).unwrap_or_default();
        if c.is_empty() {
            return Err(format!(
                "{at}.command: the {} adapter needs a command",
                raw.adapter
            ));
        }
        // A relative path with a separator is relative to the config file;
        // a bare name is looked up on PATH.
        if c.contains(['/', '\\']) {
            Ok(resolve(base, &c).to_string_lossy().into_owned())
        } else {
            Ok(c)
        }
    };
    match raw.adapter.as_str() {
        "stdout" => Ok(WakeConfig::Stdout),
        "command" => Ok(WakeConfig::Command(CommandWake {
            program: program(raw.command)?,
            args: raw.args.unwrap_or_default(),
            cwd: raw.cwd.map(|c| resolve(base, c.trim())),
            env: env(raw.env)?,
            timeout: match raw.timeout_s {
                None => None,
                Some(s) => Some(seconds(Some(s), "timeout_s", s)?),
            },
        })),
        "acp" => {
            let cwd = raw
                .cwd
                .map(|c| resolve(base, c.trim()))
                .ok_or_else(|| format!("{at}.cwd: the acp adapter needs a working directory"))?;
            let cwd = std::path::absolute(&cwd)
                .map_err(|e| format!("{at}.cwd: {}: {e}", cwd.display()))?;
            let permission = match raw.permission.as_deref() {
                None | Some("reject") => Permission::Reject,
                Some("allow") => Permission::Allow,
                Some(_) => {
                    return Err(format!("{at}.permission: this is not reject or allow"));
                }
            };
            Ok(WakeConfig::Acp(AcpWake {
                program: program(raw.command)?,
                args: raw.args.unwrap_or_default(),
                cwd,
                env: env(raw.env)?,
                permission,
                connect_timeout: seconds(raw.connect_timeout_s, "connect_timeout_s", 60)?,
                idle_timeout: seconds(raw.idle_timeout_s, "idle_timeout_s", 600)?,
                turn_timeout: match raw.turn_timeout_s {
                    None => None,
                    Some(s) => Some(seconds(Some(s), "turn_timeout_s", s)?),
                },
                mcp_check: raw.mcp_check.unwrap_or(true),
            }))
        }
        _ => {
            let url = raw.url.map(|u| u.trim().to_owned()).unwrap_or_default();
            let token = match (raw.token_file, raw.token_env) {
                (None, None) => None,
                (Some(f), None) if !f.trim().is_empty() => {
                    Some(TokenSource::File(resolve(base, f.trim())))
                }
                (None, Some(n)) if !n.trim().is_empty() => {
                    token_env_name(n.trim()).map_err(|e| format!("{at}.token_env: {e}"))?;
                    Some(TokenSource::Env(n.trim().to_owned()))
                }
                (Some(_), Some(_)) => {
                    return Err(format!(
                        "{at}: give at most one of token_file or token_env, not both"
                    ));
                }
                _ => return Err(format!("{at}: token_file or token_env is empty")),
            };
            a2a_url(&url).map_err(|e| format!("{at}.url: {e}"))?;
            let timeout = seconds(raw.timeout_s, "timeout_s", 30)?;
            if raw.adapter == "webhook" {
                return Ok(WakeConfig::Webhook(WebhookWake {
                    url,
                    token,
                    timeout,
                }));
            }
            Ok(WakeConfig::A2a(A2aWake {
                url,
                token,
                timeout,
            }))
        }
    }
}

/// Why a TOML error happened, without any value from the config. What was
/// expected comes last in a message and never quotes the config.
fn toml_reason(message: &str) -> String {
    // "unknown field `the key`, expected one of ...". The key may be the
    // secret, and the line and column already lead to it.
    if let Some(rest) = message.strip_prefix("unknown field `")
        && let Some((_, expected)) = rest.rsplit_once("`, expected ")
    {
        return format!("unknown field, expected {expected}");
    }
    // `invalid type: string "the value", expected a map`.
    if (message.starts_with("invalid type: ") || message.starts_with("invalid value: "))
        && let Some((found, expected)) = message.rsplit_once(", expected ")
        && let Some((kind, _)) = found.split_once(['"', '`'])
    {
        return format!("{}, expected {expected}", kind.trim_end());
    }
    message.to_owned()
}

/// A TOML error as one line: the place and the reason. The error's own text
/// quotes the line it is about, and serde's reason quotes a value of the
/// wrong type. Either may hold a secret, and these errors reach logs and
/// terminals.
fn toml_error(text: &str, error: &toml::de::Error) -> String {
    let reason = toml_reason(error.message());
    let Some(span) = error.span() else {
        return format!("config: {reason}");
    };
    let before = &text.as_bytes()[..span.start.min(text.len())];
    let line_start = before
        .iter()
        .rposition(|b| *b == b'\n')
        .map_or(0, |i| i + 1);
    let line = before.iter().filter(|b| **b == b'\n').count() + 1;
    let column = String::from_utf8_lossy(&before[line_start..])
        .chars()
        .count()
        + 1;
    format!("config: line {line}, column {column}: {reason}")
}

/// True for a variable name written the usual way: capitals, digits and
/// underscores, not starting with a digit.
fn is_usual_env_name(name: &str) -> bool {
    !name.starts_with(|c: char| c.is_ascii_digit())
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// True when `name` can name an environment variable.
fn is_env_name(name: &str) -> bool {
    !name.is_empty() && !name.contains(['=', '\0'])
}

/// Check a `token_env` name. It may not be one the daemon sets for a wake:
/// the token variables are removed from every process it starts, which would
/// remove that wake variable too.
fn token_env_name(name: &str) -> Result<(), String> {
    if !is_env_name(name) {
        // Not repeated: it may be the token itself.
        return Err(
            "this is not a variable name; give the name of the variable that holds the token"
                .into(),
        );
    }
    // Named as the daemon writes it, not as the config does.
    if let Some(reserved) = WAKE_ENV.iter().find(|w| **w == env_key(name)) {
        return Err(format!("{reserved} is set by the daemon for each wake"));
    }
    Ok(())
}

/// Check an A2A endpoint or a webhook URL: `https` anywhere, or `http` on a
/// loopback host only, so a token never crosses the network in plain text.
pub fn a2a_url(url: &str) -> Result<(), String> {
    // No message here repeats the URL: it may carry a secret, and these
    // errors reach logs and terminals.
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("not a URL: {e}"))?;
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err("the URL has no host".into());
    }
    // A secret in the URL would sit in the config and in every request log.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("the URL must not carry credentials; use token_file or token_env".into());
    }
    // The parsed scheme and host are lowercase, so HTTP:// is http://.
    match parsed.scheme() {
        "https" => return Ok(()),
        "http" => {}
        _ => return Err("must start with https:// (or http:// on a loopback host)".into()),
    }
    let host = parsed.host_str().unwrap_or_default();
    let authority = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    dial_origin(&format!("http://{authority}"))
        .map(|_| ())
        .map_err(|e| format!("an http:// endpoint must be on a loopback host: {e}"))
}

impl Config {
    /// Read and parse a config file.
    pub fn load(path: &Path) -> Result<Loaded, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read config {}: {e}", path.display()))?;
        // Absolute, so a program named by a relative path is the same one
        // whatever directory the process that runs it starts in.
        let path = std::path::absolute(path)
            .map_err(|e| format!("cannot find config {}: {e}", path.display()))?;
        let base = path.parent().unwrap_or(Path::new("."));
        Config::parse(&text, base)
    }

    /// Parse config text. Relative paths are resolved against `base`.
    pub fn parse(text: &str, base: &Path) -> Result<Loaded, String> {
        let raw: RawConfig = toml::from_str(text).map_err(|e| toml_error(text, &e))?;
        if raw.state.trim().is_empty() {
            return Err("config: state must name a file".into());
        }
        let mut boards: Vec<BoardConfig> = Vec::new();
        let warnings = Vec::new();
        for (i, b) in raw.boards.into_iter().enumerate() {
            let at = format!("boards[{i}]");
            let ticket = Ticket::parse(b.ticket.trim()).map_err(|e| format!("{at}.ticket: {e}"))?;
            if boards.iter().any(|x| x.ticket.board == ticket.board) {
                return Err(format!("{at}: board {} is listed twice", ticket.board));
            }
            // An iroh home: agents have no token there (peer policy for this
            // machine stands in), and the board needs no dial.
            let iroh = ticket.home.starts_with("iroh:");
            if iroh && crate::federation::iroh_home(&ticket.home).is_none() {
                return Err(format!(
                    "{at}.ticket: the home is not an iroh:<key_id> home"
                ));
            }
            let mut agents: Vec<AgentConfig> = Vec::new();
            for (j, a) in b.agents.into_iter().enumerate() {
                let at = format!("{at}.agents[{j}]");
                if a.token.is_some() {
                    return Err(format!(
                        "{at}: tokens are never written in the config; use token_file or token_env"
                    ));
                }
                if !is_agent_id(&a.id) {
                    return Err(format!("{at}.id: this is not an agent id"));
                }
                if agents.iter().any(|x| x.id == a.id) {
                    return Err(format!("{at}: agent {} is listed twice", a.id));
                }
                let token = match (a.token_file, a.token_env) {
                    (None, None) if iroh => TokenSource::None,
                    (Some(_), _) | (_, Some(_)) if iroh => {
                        return Err(format!(
                            "{at}: an iroh home takes no token; peer policy at the home names this machine"
                        ));
                    }
                    (Some(file), None) if !file.trim().is_empty() => {
                        TokenSource::File(resolve(base, file.trim()))
                    }
                    (None, Some(name)) if !name.trim().is_empty() => {
                        token_env_name(name.trim()).map_err(|e| format!("{at}.token_env: {e}"))?;
                        TokenSource::Env(name.trim().to_owned())
                    }
                    (Some(_), Some(_)) => {
                        return Err(format!(
                            "{at}: give exactly one of token_file or token_env, not both"
                        ));
                    }
                    _ => {
                        return Err(format!("{at}: give exactly one of token_file or token_env"));
                    }
                };
                let wake = match a.wake {
                    None => WakeConfig::Stdout,
                    Some(w) => parse_wake(w, base, &format!("{at}.wake"))?,
                };
                // An ACP session reaches an iroh home through the daemon, which
                // answers its MCP requests itself. A program a command wake
                // starts could use the same proxy, but that is not built. An
                // A2A or webhook wake goes to a program the daemon did not
                // start, which has no way to reach the board, so neither is
                // planned (design/0006-v1-scope.md).
                let refused = match &wake {
                    WakeConfig::Stdout | WakeConfig::Acp(_) => None,
                    WakeConfig::Command(_) => {
                        Some("a command wake is not built yet for an iroh home")
                    }
                    WakeConfig::A2a(_) | WakeConfig::Webhook(_) => Some(
                        "an a2a or webhook wake is not planned for an iroh home, which the woken agent could not reach",
                    ),
                };
                if let Some(why) = refused.filter(|_| iroh) {
                    return Err(format!("{at}.wake: {why}; use stdout or acp"));
                }
                agents.push(AgentConfig {
                    id: a.id,
                    token,
                    wake,
                });
            }
            if agents.is_empty() {
                return Err(format!("{at}: board {} has no agents", ticket.board));
            }
            if iroh && b.dial.is_some() {
                return Err(format!(
                    "{at}.dial: an iroh home is reached over iroh, not dialed"
                ));
            }
            let dial = match b.dial {
                None => None,
                Some(d) => Some(dial_origin(&d).map_err(|e| format!("{at}.dial: {e}"))?),
            };
            // The endpoint maps an authority for every board, so boards on
            // one authority must agree on dial, or a direct board's calls
            // (and its token) would go to another board's dial origin.
            let authority = https_authority(&ticket.home).unwrap_or_default();
            let clash = boards
                .iter()
                .any(|x| https_authority(&x.ticket.home) == Some(authority) && x.dial != dial);
            if clash {
                return Err(format!(
                    "{at}.dial: another board on {authority} sets a different dial (or none)"
                ));
            }
            boards.push(BoardConfig {
                ticket,
                agents,
                dial,
            });
        }
        let state = resolve(base, raw.state.trim());
        let federation = parse_federation(raw.federation, base, &state)?;
        let event_log = raw
            .event_log
            .map(|e| parse_event_log(e, base, &state))
            .transpose()?;
        let agent_graph = raw
            .agent_graph
            .map(|a| parse_agent_graph(a, base))
            .transpose()?
            .unwrap_or_default();
        Ok(Loaded {
            config: Config {
                state,
                boards,
                federation,
                event_log,
                agent_graph,
            },
            warnings,
        })
    }

    /// The board and agent named, if configured.
    pub fn agent(&self, board: &str, agent: &str) -> Option<(&BoardConfig, &AgentConfig)> {
        let b = self.boards.iter().find(|b| b.ticket.board == board)?;
        let a = b.agents.iter().find(|a| a.id == agent)?;
        Some((b, a))
    }
}

impl Config {
    /// The [`Endpoint`] for this config: each board's `dial` replaces
    /// `https://<authority>` for homes at its ticket home's authority.
    pub fn endpoint(&self) -> Endpoint {
        let dials: Vec<(String, String)> = self
            .boards
            .iter()
            .filter_map(|b| {
                let dial = b.dial.clone()?;
                Some((https_authority(&b.ticket.home)?.to_owned(), dial))
            })
            .collect();
        dial_endpoint(dials)
    }
}

/// An [`Endpoint`] that dials `origin` for every `https` home whose
/// authority is listed, keeping the path. Other homes are dialed as written.
pub fn dial_endpoint(dials: Vec<(String, String)>) -> Endpoint {
    if dials.is_empty() {
        return Endpoint::direct();
    }
    Endpoint::new(move |home| {
        if let Some(rest) = home.strip_prefix("https://") {
            let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            if let Some((_, origin)) = dials.iter().find(|(a, _)| a == authority) {
                return format!("{origin}{path}");
            }
        }
        home.to_owned()
    })
}

/// The authority of an `https://` URL.
fn https_authority(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    Some(&rest[..rest.find('/').unwrap_or(rest.len())])
}

/// Check a `dial` value: `http` or `https`, a loopback host, an optional
/// port, nothing else. Returns it without a trailing slash.
pub fn dial_origin(text: &str) -> Result<String, String> {
    let origin = text.strip_suffix('/').unwrap_or(text);
    let authority = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .ok_or("must start with http:// or https://")?;
    if authority.contains(['/', '?', '#', '@']) {
        return Err("must be an origin only: scheme, host and optional port".into());
    }
    let (host, port) = match authority.strip_prefix('[') {
        Some(v6) => {
            let (host, after) = v6.split_once(']').ok_or("an IPv6 host needs a closing ]")?;
            let port = match after {
                "" => None,
                p => Some(p.strip_prefix(':').ok_or("bad port")?),
            };
            (host, port)
        }
        None => match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        },
    };
    if let Some(digits) = port {
        let ok = !digits.is_empty()
            && digits.bytes().all(|b| b.is_ascii_digit())
            && digits
                .parse::<u32>()
                .is_ok_and(|p| (1..=65535).contains(&p));
        if !ok {
            return Err("the port must be a number from 1 to 65535".into());
        }
    }
    if !matches!(host, "127.0.0.1" | "::1" | "localhost") {
        return Err("this is not a loopback host (127.0.0.1, [::1] or localhost); a token must not cross the network in plain text".into());
    }
    Ok(origin.to_owned())
}

fn parse_federation(
    raw: Option<RawFederation>,
    base: &Path,
    state: &Path,
) -> Result<FederationConfig, String> {
    let raw = raw.unwrap_or(RawFederation {
        key: None,
        host: None,
        host_secret_file: None,
        relay: None,
    });
    let key = match raw.key {
        Some(k) if k.trim().is_empty() => return Err("federation.key: must name a file".into()),
        Some(k) => resolve(base, k.trim()),
        None => state.with_file_name("machine.key"),
    };
    let host = match (raw.host, raw.host_secret_file) {
        (None, None) => None,
        (Some(h), Some(s)) if !s.trim().is_empty() => Some(HostEndpoint {
            // Loopback only: the secret never crosses the network.
            origin: dial_origin(&h).map_err(|e| format!("federation.host: {e}"))?,
            secret_file: resolve(base, s.trim()),
        }),
        (Some(_), _) => return Err("federation.host: give host_secret_file too".into()),
        (None, Some(_)) => return Err("federation.host_secret_file: give host too".into()),
    };
    Ok(FederationConfig {
        key,
        host,
        relay: raw.relay.unwrap_or(true),
    })
}

fn parse_event_log(raw: RawEventLog, base: &Path, state: &Path) -> Result<EventLogConfig, String> {
    let path = match raw.path {
        Some(p) if p.trim().is_empty() => return Err("event_log.path: must name a file".into()),
        Some(p) => resolve(base, p.trim()),
        None => state.with_file_name("events.jsonl"),
    };
    let max_bytes = raw.max_bytes.unwrap_or(DEFAULT_MAX_BYTES);
    if max_bytes == 0 {
        return Err("event_log.max_bytes: must be above 0".into());
    }
    Ok(EventLogConfig {
        path,
        max_bytes,
        keep: raw.keep.unwrap_or(DEFAULT_KEEP),
    })
}

fn parse_agent_graph(raw: RawAgentGraph, base: &Path) -> Result<AgentGraphConfig, String> {
    let defaults = AgentGraphConfig::default();
    let bin = match raw.bin {
        Some(b) if b.trim().is_empty() => return Err("agent_graph.bin: must name a program".into()),
        // A bare name is looked up on PATH; anything with a separator is a
        // path, relative to the config file like every other path here.
        Some(b) if b.contains(['/', '\\']) => {
            resolve(base, b.trim()).to_string_lossy().into_owned()
        }
        Some(b) => b.trim().to_owned(),
        None => defaults.bin,
    };
    let timeout = match raw.timeout_ms {
        Some(0) => return Err("agent_graph.timeout_ms: must be above 0".into()),
        Some(ms) => std::time::Duration::from_millis(ms),
        None => defaults.timeout,
    };
    Ok(AgentGraphConfig { bin, timeout })
}

fn resolve(base: &Path, path: &str) -> PathBuf {
    let p = Path::new(path);
    if p.is_absolute() {
        p.to_owned()
    } else {
        base.join(p)
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn a_token_file_is_judged_by_its_mode_and_owner() {
        const ME: u32 = 1000;
        const OTHER: u32 = 1001;
        const ROOT: u32 = 0;
        for (mode, owner, me, access) in [
            (0o600, ME, ME, Access::Private),
            (0o400, ME, ME, Access::Private),
            (0o644, ME, ME, Access::Refused),
            (0o640, ME, ME, Access::Refused),
            (0o604, ME, ME, Access::Refused),
            (0o620, ME, ME, Access::Refused),
            // A container's secret given to the daemon's own user.
            (0o444, ME, ME, Access::Refused),
            (0o440, ME, ME, Access::Refused),
            // systemd credentials, and Kubernetes secrets with an fsGroup.
            (0o440, ROOT, ME, Access::Private),
            (0o640, ROOT, ME, Access::Private),
            (0o640, OTHER, ME, Access::Private),
            // The default secret of Docker and of Kubernetes.
            (0o444, ROOT, ME, Access::OpenToAll),
            (0o644, ROOT, ME, Access::OpenToAll),
            (0o644, OTHER, ME, Access::OpenToAll),
            (0o600, ROOT, ROOT, Access::Private),
            (0o440, ROOT, ROOT, Access::Private),
            (0o644, ROOT, ROOT, Access::OpenToAll),
            (0o644, OTHER, ROOT, Access::OpenToAll),
        ] {
            assert_eq!(
                token_file_access(mode, owner, me),
                access,
                "mode {mode:o}, owner {owner}, daemon {me}"
            );
        }
    }
}
