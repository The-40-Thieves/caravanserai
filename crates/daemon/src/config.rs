//! The daemon's TOML config.
//!
//! ```toml
//! state = "daemon.sqlite"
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

use std::path::{Path, PathBuf};

use caravanserai_core::{Ticket, is_agent_id};

use crate::Endpoint;
use serde::Deserialize;

/// A parsed config.
#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    /// The daemon's SQLite file.
    pub state: PathBuf,
    /// The boards to serve. Boards the daemon cannot serve yet are left out
    /// and named in [`Loaded::warnings`].
    pub boards: Vec<BoardConfig>,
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
}

/// Where an agent's token comes from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TokenSource {
    /// A file holding the token. Surrounding whitespace is ignored.
    File(PathBuf),
    /// An environment variable holding the token.
    Env(String),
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
            TokenSource::File(path) => std::fs::read_to_string(path)
                .map_err(|e| format!("cannot read token file {}: {e}", path.display()))?,
            TokenSource::Env(name) => std::env::var(name)
                .map_err(|_| format!("environment variable {name} is not set or not UTF-8"))?,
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

    /// A description for logs: the file or variable name.
    pub fn describe(&self) -> String {
        match self {
            TokenSource::File(path) => format!("token file {}", path.display()),
            TokenSource::Env(name) => format!("environment variable {name}"),
        }
    }
}

/// A config and what was skipped while reading it.
#[derive(Debug, Clone, PartialEq)]
pub struct Loaded {
    pub config: Config,
    /// One line per skipped board.
    pub warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConfig {
    state: String,
    #[serde(default)]
    boards: Vec<RawBoard>,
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
}

impl Config {
    /// Read and parse a config file.
    pub fn load(path: &Path) -> Result<Loaded, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read config {}: {e}", path.display()))?;
        let base = path.parent().unwrap_or(Path::new("."));
        Config::parse(&text, base)
    }

    /// Parse config text. Relative paths are resolved against `base`.
    pub fn parse(text: &str, base: &Path) -> Result<Loaded, String> {
        let raw: RawConfig = toml::from_str(text).map_err(|e| format!("config: {e}"))?;
        if raw.state.trim().is_empty() {
            return Err("config: state must name a file".into());
        }
        let mut boards: Vec<BoardConfig> = Vec::new();
        let mut warnings = Vec::new();
        for (i, b) in raw.boards.into_iter().enumerate() {
            let at = format!("boards[{i}]");
            let ticket = Ticket::parse(b.ticket.trim()).map_err(|e| format!("{at}.ticket: {e}"))?;
            if boards.iter().any(|x| x.ticket.board == ticket.board) {
                return Err(format!("{at}: board {} is listed twice", ticket.board));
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
                    return Err(format!("{at}.id: {:?} is not an agent id", a.id));
                }
                if agents.iter().any(|x| x.id == a.id) {
                    return Err(format!("{at}: agent {} is listed twice", a.id));
                }
                let token = match (a.token_file, a.token_env) {
                    (Some(file), None) if !file.trim().is_empty() => {
                        TokenSource::File(resolve(base, file.trim()))
                    }
                    (None, Some(name)) if !name.trim().is_empty() => {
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
                agents.push(AgentConfig { id: a.id, token });
            }
            if agents.is_empty() {
                return Err(format!("{at}: board {} has no agents", ticket.board));
            }
            if ticket.home.starts_with("iroh:") {
                // Federation is THE-1929.
                warnings.push(format!(
                    "skipping board {}: its home {} is an iroh home, which this daemon does not reach yet",
                    ticket.board, ticket.home
                ));
                continue;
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
        Ok(Loaded {
            config: Config {
                state: resolve(base, raw.state.trim()),
                boards,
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
        return Err(format!(
            "{host:?} is not a loopback host (127.0.0.1, [::1] or localhost); a token must not cross the network in plain text"
        ));
    }
    Ok(origin.to_owned())
}

fn resolve(base: &Path, path: &str) -> PathBuf {
    let p = Path::new(path);
    if p.is_absolute() {
        p.to_owned()
    } else {
        base.join(p)
    }
}
