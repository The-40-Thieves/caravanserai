//! `adapter = "acp"`: spawn an Agent Client Protocol agent and prompt it.
//!
//! The daemon is the ACP client. It speaks protocol version 1: JSON-RPC 2.0
//! over the agent's stdin and stdout, one message per line. Agents that
//! speak it include `claude-agent-acp`, `codex-acp` and `agy acp`.
//!
//! For the first wake on a card the adapter:
//!
//! 1. starts the agent with the `CARAVANSERAI_*` variables set,
//! 2. sends `initialize`, and refuses an agent that cannot take an HTTP MCP
//!    server (`agentCapabilities.mcpCapabilities.http`),
//! 3. registers the session with the loopback [`McpProxy`] and sends
//!    `session/new` with the board as an HTTP MCP server named
//!    [`MCP_SERVER_NAME`],
//! 4. with `mcp_check` on (the default), waits until the board accepted the
//!    session's MCP `initialize` through the proxy. An agent can start a
//!    session without a server it was given (claude-agent-acp 0.111+ does,
//!    and says so only in a notice), so the daemon checks for itself. A
//!    session that never connects is ended and the wake fails,
//! 5. sends the wake prompt with `session/prompt`.
//!
//! On a board whose home is reached over iroh, step 3 registers a local
//! route instead: the daemon answers the session's MCP requests itself and
//! carries each tool call to the home over its own federation link (see
//! [`crate::federation::mcp`]). The agent sees the same eleven tools either way.
//!
//! Later wakes on the card go to the same session as new prompts, one turn
//! at a time ([`super::Slots`]). A session idle for `idle_timeout` is ended,
//! as is one whose board home changed.
//!
//! The daemon offers no file system or terminal to the agent, and answers
//! permission requests by policy: `reject_once` by default, or `allow_once`
//! with `permission = "allow"`. It never picks an `*_always` option, so it
//! never leaves a lasting rule behind.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{oneshot, watch};

use super::group::ProcessGroup;
use super::proxy::{ClaimLog, McpProxy, Registration};
use super::{
    AGENT_TEXT, Adapter, MCP_SERVER_NAME, Run, StopRun, Wake, log_lines, log_text, set_env,
};
use crate::config::{AcpWake, Permission, TokenSource};
use crate::daemon::FederationSlot;
use crate::federation::client::IrohBoardApi;
use crate::federation::mcp::IrohMcp;
use crate::{BoxFut, Endpoint};

/// The ACP protocol version the daemon speaks.
pub const PROTOCOL_VERSION: i64 = 1;

/// The longest ACP message the daemon reads from an agent's stdout (F-16).
/// Larger than the log cap, because one message can carry a whole diff or
/// tool result. A longer message is dropped; if it was the answer to a
/// request, `turn_timeout_s` is what ends the wait.
pub const ACP_LINE_MAX: usize = 16 * 1024 * 1024;

type Reader = Box<dyn AsyncRead + Send + Unpin>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

/// A started agent: its stdout, its stdin and, for a real process, the
/// child with its process group (ended, with what it started, when dropped).
pub struct Spawned {
    pub reader: Reader,
    pub writer: Writer,
    pub child: Option<ProcessGroup>,
}

/// Starts an agent for a wake. The default runs the configured program.
pub type Spawner = Arc<dyn Fn(&AcpWake, &Wake) -> Result<Spawned, String> + Send + Sync>;

/// Run the configured program, its stderr into the log. The variables in
/// `scrub` (the ones holding board tokens) are left out of its environment.
pub fn process_spawner(scrub: Vec<String>) -> Spawner {
    Arc::new(move |cfg: &AcpWake, wake: &Wake| {
        let mut cmd = Command::new(&cfg.program);
        cmd.args(&cfg.args).current_dir(&cfg.cwd);
        set_env(&mut cmd, &cfg.env, wake, &scrub);
        // Its own process group, so ending the session ends what the agent
        // started too (F-16), the same way as the command adapter.
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // On Windows the ProcessGroup ends the program with its tree.
            .kill_on_drop(cfg!(not(windows)))
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", cfg.program))?;
        if let Some(err) = child.stderr.take() {
            log_lines(err, wake.agent.clone(), wake.card.clone(), "stderr");
        }
        let reader = child.stdout.take().ok_or("the agent has no stdout")?;
        let writer = child.stdin.take().ok_or("the agent has no stdin")?;
        Ok(Spawned {
            reader: Box::new(reader),
            writer: Box::new(writer),
            child: Some(ProcessGroup::new(child)),
        })
    })
}

/// A JSON-RPC error from the agent, or the end of its output.
#[derive(Debug, Clone, PartialEq)]
pub struct RpcError {
    pub code: i64,
    /// In the daemon's words: this ends up in errors the default log shows,
    /// so the agent's own message is only logged at `debug`.
    pub message: String,
}

impl std::fmt::Display for RpcError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, RpcError>>>>>;

/// One ACP connection, as the client.
pub struct AcpConn {
    writer: tokio::sync::Mutex<Writer>,
    pending: Pending,
    next: AtomicU64,
    closed: watch::Receiver<bool>,
    /// Turns true when the agent reports that the board's MCP server did
    /// not start.
    refused: watch::Receiver<bool>,
}

/// Context the reader task logs with and answers by.
#[derive(Clone)]
struct ReaderCtx {
    agent: String,
    card: Option<String>,
    permission: Permission,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AcpConn {
    fn start(spawned_reader: Reader, writer: Writer, ctx: ReaderCtx) -> Arc<AcpConn> {
        let pending: Pending = Arc::default();
        let (closed_tx, closed) = watch::channel(false);
        let (refused_tx, refused) = watch::channel(false);
        let conn = Arc::new(AcpConn {
            writer: tokio::sync::Mutex::new(writer),
            pending: pending.clone(),
            next: AtomicU64::new(1),
            closed,
            refused,
        });
        let weak = Arc::downgrade(&conn);
        tokio::spawn(async move {
            // A line that is not UTF-8 is read with its bad bytes replaced
            // (and then skipped as not JSON) rather than ending the session.
            let mut reader = BufReader::new(spawned_reader);
            let mut buf = Vec::new();
            while let Some(line) = super::next_line_lossy(&mut reader, &mut buf, ACP_LINE_MAX).await
            {
                if line.cut {
                    tracing::warn!(agent = %ctx.agent, max = ACP_LINE_MAX, "acp: skipped a message longer than the limit");
                    continue;
                }
                let Ok(msg) = crate::json::from_str(&line.text) else {
                    tracing::debug!(agent = %ctx.agent, "acp: a line that is not JSON");
                    continue;
                };
                let method = msg.get("method").and_then(Value::as_str);
                let id = msg.get("id").cloned();
                match (method, id) {
                    (None, Some(id)) => {
                        let Some(n) = id.as_u64() else { continue };
                        let Some(tx) = lock(&pending).remove(&n) else {
                            continue;
                        };
                        let result = match msg.get("error") {
                            Some(e) => {
                                let code = e.get("code").and_then(Value::as_i64).unwrap_or(0);
                                let text = e.get("message").and_then(Value::as_str).unwrap_or("");
                                tracing::debug!(target: AGENT_TEXT, agent = %ctx.agent, card = ctx.card.as_deref().unwrap_or("none"), code, text = ?log_text(text), "acp: the agent answered with an error");
                                Err(RpcError {
                                    code,
                                    message: "the agent answered with an error".into(),
                                })
                            }
                            None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = tx.send(result);
                    }
                    (Some(method), Some(id)) => {
                        let answer = answer_request(&ctx, method, msg.get("params"));
                        let reply = match answer {
                            Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
                            Err((code, message)) => json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "error": { "code": code, "message": message },
                            }),
                        };
                        let Some(conn) = weak.upgrade() else { break };
                        // Written in its own task: if the agent's stdin is
                        // full, the reader keeps draining its stdout, so the
                        // two cannot block each other. A failed write means
                        // the agent is gone, which the reader sees as EOF.
                        tokio::spawn(async move {
                            let _ = conn.send_line(&reply).await;
                        });
                    }
                    (Some(method), None) => {
                        if on_notification(&ctx, method, msg.get("params")) {
                            refused_tx.send_replace(true);
                        }
                    }
                    (None, None) => {}
                }
            }
            // Closed is set under the pending lock, so `request` either sees
            // it or registers before the drain below answers every entry.
            let mut waiting = lock(&pending);
            closed_tx.send_replace(true);
            for (_, tx) in waiting.drain() {
                let _ = tx.send(Err(RpcError {
                    code: 0,
                    message: "the agent closed its output".into(),
                }));
            }
        });
        conn
    }

    async fn send_line(&self, msg: &Value) -> Result<(), String> {
        let mut line = serde_json::to_string(msg).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut w = self.writer.lock().await;
        w.write_all(line.as_bytes())
            .await
            .map_err(|e| format!("cannot write to the agent: {e}"))?;
        w.flush()
            .await
            .map_err(|e| format!("cannot write to the agent: {e}"))
    }

    /// Send a request, which the agent must take within `limit`. The
    /// receiver gets the answer.
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<oneshot::Receiver<Result<Value, RpcError>>, String> {
        self.send_request(method, params, limit)
            .await
            .map(|(_, rx)| rx)
    }

    /// Send a request; its id and the receiver for its answer. An agent that
    /// does not read fills the pipe and would hold the write, or the one
    /// before it, without end: past `limit` the request fails. Part of it may
    /// have been written, so the connection is of no more use then, and every
    /// caller ends the session.
    async fn send_request(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<(u64, oneshot::Receiver<Result<Value, RpcError>>), String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            // Checked under the lock the reader drains under, so an entry
            // is never added after the drain and left unanswered.
            let mut pending = lock(&self.pending);
            if self.is_closed() {
                return Err("the agent has exited".into());
            }
            pending.insert(id, tx);
        }
        let msg = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let sent = tokio::time::timeout(limit, self.send_line(&msg))
            .await
            .unwrap_or_else(|_| Err(format!("the agent did not take it within {limit:?}")));
        if let Err(e) = sent {
            lock(&self.pending).remove(&id);
            return Err(format!("{method}: {e}"));
        }
        Ok((id, rx))
    }

    /// Send a request and wait for its answer, up to `limit` in all.
    pub async fn call(
        &self,
        method: &str,
        params: Value,
        limit: Duration,
    ) -> Result<Value, String> {
        let deadline = tokio::time::Instant::now() + limit;
        let (id, rx) = self.send_request(method, params, limit).await?;
        match tokio::time::timeout_at(deadline, rx).await {
            Err(_) => {
                // Nothing will wait for a late answer: forget the request.
                lock(&self.pending).remove(&id);
                Err(format!("{method}: no answer within {limit:?}"))
            }
            Ok(Err(_)) => Err(format!("{method}: the agent closed its output")),
            Ok(Ok(Err(e))) => Err(format!("{method}: {e}")),
            Ok(Ok(Ok(v))) => Ok(v),
        }
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }
}

/// Answer a request from the agent.
fn answer_request(
    ctx: &ReaderCtx,
    method: &str,
    params: Option<&Value>,
) -> Result<Value, (i64, String)> {
    match method {
        "session/request_permission" => {
            let options = params
                .and_then(|p| p.get("options"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let kinds: &[&str] = match ctx.permission {
                Permission::Allow => &["allow_once", "reject_once"],
                Permission::Reject => &["reject_once"],
            };
            let chosen = kinds.iter().find_map(|kind| {
                options
                    .iter()
                    .find(|o| o.get("kind").and_then(Value::as_str) == Some(kind))
            });
            let title = params
                .and_then(|p| p.get("toolCall"))
                .and_then(|t| t.get("title"))
                .and_then(Value::as_str)
                .unwrap_or("a tool call");
            let card = ctx.card.as_deref().unwrap_or("none");
            tracing::debug!(target: AGENT_TEXT, agent = %ctx.agent, card, title = ?log_text(title), "acp: the agent asked for a permission");
            match chosen.and_then(|o| o.get("optionId")) {
                Some(id) => {
                    // One of `kinds`, so not text of the agent's own.
                    let kind = chosen
                        .and_then(|o| o.get("kind"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    tracing::info!(agent = %ctx.agent, card, answer = kind, "acp: answered a permission request");
                    Ok(json!({ "outcome": { "outcome": "selected", "optionId": id } }))
                }
                None => {
                    tracing::info!(agent = %ctx.agent, card, "acp: no permission option fits the policy; cancelling it");
                    Ok(json!({ "outcome": { "outcome": "cancelled" } }))
                }
            }
        }
        _ => Err((-32601, format!("the daemon does not offer {method}"))),
    }
}

/// Why a turn ended, as ACP names it; anything else shows as `unknown`.
fn stop_reason(answer: &Value) -> &'static str {
    const REASONS: [&str; 5] = [
        "end_turn",
        "max_tokens",
        "max_turn_requests",
        "refusal",
        "cancelled",
    ];
    let given = answer.get("stopReason").and_then(Value::as_str);
    REASONS
        .into_iter()
        .find(|r| Some(*r) == given)
        .unwrap_or("unknown")
}

/// The session's id from the answer to `session/new`. The daemon logs it and
/// keeps it with pickups, so one that is long or could break a line is not
/// taken.
fn session_id(answer: &Value) -> Option<&str> {
    answer
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| (1..=256).contains(&s.len()) && !s.contains(char::is_control))
}

/// True when the text names the board's MCP server as a whole name, not as
/// part of a longer one such as `caravanserai-dev`.
fn names_board(text: &str) -> bool {
    let part = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_');
    text.match_indices(MCP_SERVER_NAME).any(|(at, name)| {
        let before = text[..at].chars().next_back();
        let mut after = text[at + name.len()..].chars();
        // A '.' joins a longer name (`caravanserai.old`) only when a name
        // character follows it; otherwise it ends a sentence.
        let joined_after = match after.next() {
            Some('.') => after.next().is_some_and(part),
            next => next.is_some_and(part),
        };
        !before.is_some_and(|c| part(c) || c == '.') && !joined_after
    })
}

/// True when a notice's text says something did not work. Wording that
/// denies a failure ("no errors", "without error") is taken out first, so a
/// healthy report does not read as one.
fn reports_failure(text: &str) -> bool {
    const DENIED: [&str; 7] = [
        "no errors",
        "no error",
        "0 errors",
        "without errors",
        "without error",
        "no failures",
        "did not fail",
    ];
    const WORDS: [&str; 17] = [
        "fail",
        "error",
        "could not",
        "couldn't",
        "cannot",
        "can't",
        "unable",
        "refused",
        "denied",
        "unavailable",
        "did not",
        "didn't",
        "not start",
        "not connect",
        "timed out",
        "timeout",
        "crash",
    ];
    let mut text = text.to_ascii_lowercase();
    for d in DENIED {
        text = text.replace(d, " ");
    }
    WORDS.iter().any(|w| text.contains(w))
}

/// Log a notification. True when it reports that the board's MCP server
/// did not start.
fn on_notification(ctx: &ReaderCtx, method: &str, params: Option<&Value>) -> bool {
    if method != "session/update" {
        return false;
    }
    let Some(update) = params.and_then(|p| p.get("update")) else {
        return false;
    };
    let card = ctx.card.as_deref().unwrap_or("none");
    match update.get("sessionUpdate").and_then(Value::as_str) {
        Some("notice") => {
            let title = update.get("title").and_then(Value::as_str).unwrap_or("");
            let description = update
                .get("description")
                .and_then(Value::as_str)
                .unwrap_or("");
            let severity = update
                .get("severity")
                .and_then(Value::as_str)
                .unwrap_or("info");
            tracing::warn!(agent = %ctx.agent, %card, "acp: the agent sent a notice; its text is logged at debug");
            tracing::debug!(target: AGENT_TEXT, agent = %ctx.agent, %card, severity = ?log_text(severity), title = ?log_text(title), description = ?log_text(description), "acp: the agent's notice");
            let meta = update
                .get("_meta")
                .map(Value::to_string)
                .unwrap_or_default();
            // A warning about the board's server counts only when it reports
            // a failure; an error-level one always does.
            severity != "info"
                && format!("{title} {description}")
                    .to_ascii_lowercase()
                    .contains("mcp")
                && (names_board(description) || names_board(&meta) || names_board(title))
                && (severity == "error" || reports_failure(&format!("{title} {description}")))
        }
        Some("agent_message_chunk") => {
            // claude-agent-acp without notices: a quoted chunk whose
            // _meta.claudeCode names the servers that failed.
            let servers = update
                .get("_meta")
                .and_then(|m| m.get("claudeCode"))
                .map(|c| {
                    [c.get("server"), c.get("servers")]
                        .into_iter()
                        .flatten()
                        .map(Value::to_string)
                        .collect::<String>()
                })
                .unwrap_or_default();
            // Naming the board is not enough: the chunk's text (or its
            // metadata) must also report a failure, as for a notice.
            let text = update
                .pointer("/content/text")
                .and_then(Value::as_str)
                .unwrap_or("");
            let meta = update
                .get("_meta")
                .map(Value::to_string)
                .unwrap_or_default();
            if names_board(&servers) && reports_failure(&format!("{text} {meta}")) {
                tracing::warn!(agent = %ctx.agent, %card, "acp: the agent reports the board's MCP server did not start");
                return true;
            }
            false
        }
        other => {
            tracing::trace!(agent = %ctx.agent, %card, update = ?other, "acp: session update");
            false
        }
    }
}

/// One spawned session.
struct Session {
    conn: Arc<AcpConn>,
    id: String,
    home: String,
    busy: AtomicBool,
    last: Mutex<Instant>,
    /// Signalled when a turn ends, so the reaper waits for it.
    turn_ended: Arc<tokio::sync::Notify>,
    /// Turns true when a write the session made could not be recorded, or its
    /// receipt contradicts one seen before: the session must end, since
    /// nothing would stop it when a lease goes, or its board has two
    /// histories. Also when the session's claim of its card was lost before
    /// it was recorded, which would have stopped its run after, or came to
    /// nothing after an earlier one was lost.
    unrecorded: watch::Receiver<bool>,
    registration: Registration,
    _child: Option<ProcessGroup>,
}

impl Session {
    /// Not while it waits to win its card back: it ends if it does not, and
    /// would take the wake's run with it.
    fn usable_for(&self, wake: &Wake) -> bool {
        !self.conn.is_closed()
            && !*self.unrecorded.borrow()
            && !self.registration.waits_for_its_card()
            && self.home == wake.home
    }
}

type Sessions = Arc<Mutex<HashMap<Option<String>, Arc<Session>>>>;

/// A turn in progress. Dropping it, whether the turn finished or its run was
/// dropped first, marks the session idle and wakes the reaper. A run dropped
/// mid-turn also takes the session out of the map: the agent may still be
/// working on that turn, so no later wake reuses it, and it ends once the
/// last reference goes.
struct Turn {
    session: Arc<Session>,
    sessions: Sessions,
    card: Option<String>,
    finished: bool,
}

impl Turn {
    /// The agent answered the prompt: the session stays for later wakes.
    fn finish(&mut self) {
        self.finished = true;
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let s = &self.session;
        if !self.finished {
            let mut map = lock(&self.sessions);
            if map.get(&self.card).is_some_and(|x| Arc::ptr_eq(x, s)) {
                map.remove(&self.card);
            }
            tracing::warn!(session = %s.id, card = self.card.as_deref().unwrap_or("none"), "acp: a wake's prompt or turn was cut short; ending the session");
        }
        *lock(&s.last) = Instant::now();
        s.busy.store(false, Ordering::SeqCst);
        s.turn_ended.notify_one();
    }
}

/// Spawns ACP agents, one session per card.
pub struct AcpAdapter {
    cfg: AcpWake,
    proxy: Arc<McpProxy>,
    endpoint: Endpoint,
    token: TokenSource,
    spawner: Spawner,
    sessions: Sessions,
    iroh: Option<IrohSide>,
    claims: Option<Claims>,
    stop: OnceLock<StopRun>,
}

/// Where the claims and other writes sessions make are recorded.
struct Claims {
    store: crate::store::Store,
    /// The board key from the ticket.
    board_key: String,
}

/// What a session needs to reach a board whose home is reached over iroh.
struct IrohSide {
    federation: FederationSlot,
    /// The board key from the ticket.
    board_key: String,
}

impl AcpAdapter {
    /// `token` is the agent's board token; the proxy adds it to requests,
    /// and the daemon never hands it to the agent. `scrub` names the
    /// environment variables left out of the agent's environment.
    pub fn new(
        cfg: AcpWake,
        proxy: Arc<McpProxy>,
        endpoint: Endpoint,
        token: TokenSource,
        scrub: Vec<String>,
    ) -> Self {
        AcpAdapter::with_spawner(cfg, proxy, endpoint, token, process_spawner(scrub))
    }

    pub fn with_spawner(
        cfg: AcpWake,
        proxy: Arc<McpProxy>,
        endpoint: Endpoint,
        token: TokenSource,
        spawner: Spawner,
    ) -> Self {
        AcpAdapter {
            cfg,
            proxy,
            endpoint,
            token,
            spawner,
            sessions: Arc::default(),
            iroh: None,
            claims: None,
            stop: OnceLock::new(),
        }
    }

    /// Record a pickup in `store` when a session claims a card with the
    /// board's tools and the board commits it, with a receipt that
    /// `board_key` (the ticket's) signed. The pre-push guard and stopping a
    /// run whose lease moved on then cover the claim, as they cover
    /// `caravanserai-daemon claim`. The receipt of every write a session makes
    /// joins the receipts seen before in `store`.
    pub fn record_claims(mut self, store: crate::store::Store, board_key: String) -> Self {
        self.claims = Some(Claims { store, board_key });
        self
    }

    /// Let sessions reach the board when its home is an iroh home, over
    /// `federation`. `board_key` is the board key from the ticket. Without
    /// this, a wake from an iroh home fails.
    pub fn over_iroh(mut self, federation: FederationSlot, board_key: String) -> Self {
        self.iroh = Some(IrohSide {
            federation,
            board_key,
        });
        self
    }

    /// How many sessions are open.
    pub fn sessions(&self) -> usize {
        lock(&self.sessions).len()
    }

    async fn open(&self, wake: &Wake) -> Result<Arc<Session>, String> {
        let cfg = &self.cfg;
        let spawned = (self.spawner)(cfg, wake)?;
        let ctx = ReaderCtx {
            agent: wake.agent.clone(),
            card: wake.card.clone(),
            permission: cfg.permission,
        };
        let conn = AcpConn::start(spawned.reader, spawned.writer, ctx);
        let init = conn
            .call(
                "initialize",
                json!({
                    "protocolVersion": PROTOCOL_VERSION,
                    "clientCapabilities": {
                        "fs": { "readTextFile": false, "writeTextFile": false },
                        "terminal": false,
                        "session": { "notices": {} },
                    },
                    "clientInfo": {
                        "name": "caravanserai-daemon",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                }),
                cfg.connect_timeout,
            )
            .await?;
        let version = init.get("protocolVersion").and_then(Value::as_i64);
        if version != Some(PROTOCOL_VERSION) {
            return Err(format!(
                "the agent speaks ACP version {}, the daemon speaks {PROTOCOL_VERSION}",
                version.map_or("unknown".into(), |v| v.to_string())
            ));
        }
        let http = init
            .pointer("/agentCapabilities/mcpCapabilities/http")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if !http {
            return Err(
                "the agent cannot take an HTTP MCP server (agentCapabilities.mcpCapabilities.http), so it cannot reach the board"
                    .into(),
            );
        }
        let claims = self.claims.as_ref().map(|c| ClaimLog {
            store: c.store.clone(),
            board: wake.board.clone(),
            agent: wake.agent.clone(),
            board_key: c.board_key.clone(),
        });
        let mut registration = match crate::federation::iroh_home(&wake.home) {
            Some(key) => {
                let side = self.iroh.as_ref().ok_or(
                    "the board's home is reached over iroh, and this agent was not set up for it",
                )?;
                let federated =
                    side.federation.get().await.ok_or(
                        "the iroh endpoint is not running, so the board cannot be reached",
                    )?;
                let api = IrohBoardApi::new(
                    federated.federation,
                    key,
                    &wake.board,
                    &side.board_key,
                    &wake.agent,
                );
                let store = self.claims.as_ref().map(|c| c.store.clone());
                self.proxy
                    .register_local(Arc::new(IrohMcp::new(api).with_store(store)), claims)?
            }
            None => {
                let upstream = format!("{}/mcp", self.endpoint.url(&wake.home));
                self.proxy.register(upstream, self.token.clone(), claims)?
            }
        };
        if let Some(card) = &wake.card {
            registration.set_card(card);
        }
        if let Some(stop) = self.stop.get() {
            registration.set_stop(stop.clone());
        }
        let new = conn
            .call(
                "session/new",
                json!({
                    "cwd": cfg.cwd.to_string_lossy(),
                    "mcpServers": [{
                        "type": "http",
                        "name": MCP_SERVER_NAME,
                        "url": registration.url,
                        "headers": [{ "name": "Authorization", "value": registration.authorization() }],
                    }],
                    // The session is the card's: its transcript keeps the
                    // card even where the harness drops the prompt header.
                    "_meta": {
                        "caravanserai": {
                            "board": wake.board,
                            "agent": wake.agent,
                            "card": wake.card,
                        }
                    },
                }),
                cfg.connect_timeout,
            )
            .await?;
        let id = session_id(&new)
            .ok_or("session/new: the answer has no sessionId the daemon can use")?
            .to_owned();
        registration.set_session(&id);
        if cfg.mcp_check {
            let mut refused = conn.refused.clone();
            let connected = tokio::select! {
                c = registration.wait_connected(cfg.connect_timeout) => c,
                r = refused.wait_for(|r| *r) => {
                    // The reader drops its sender when the agent's output
                    // closes: that is an exit, not a refusal or a timeout.
                    if r.is_err() {
                        return Err("the agent exited before its session connected to the board's MCP server".into());
                    }
                    false
                }
            };
            if !connected {
                return Err(format!(
                    "the agent's session did not connect to the board's MCP server within {:?}; ending it",
                    cfg.connect_timeout
                ));
            }
        }
        tracing::info!(
            agent = %wake.agent,
            card = wake.card.as_deref().unwrap_or("none"),
            session = %id,
            program = %cfg.program,
            "acp: started a session"
        );
        let session = Arc::new(Session {
            conn,
            id,
            home: wake.home.clone(),
            busy: AtomicBool::new(false),
            last: Mutex::new(Instant::now()),
            turn_ended: Arc::new(tokio::sync::Notify::new()),
            unrecorded: registration.unrecorded.clone(),
            registration,
            _child: spawned.child,
        });
        self.reap(wake.card.clone(), &session);
        Ok(session)
    }

    /// End `session` once it has been idle for `idle_timeout`, its agent has
    /// exited, or it must end ([`Session::unrecorded`]).
    fn reap(&self, card: Option<String>, session: &Arc<Session>) {
        let sessions = self.sessions.clone();
        let weak = Arc::downgrade(session);
        let idle = self.cfg.idle_timeout;
        let mut closed = session.conn.closed.clone();
        let mut unrecorded = session.unrecorded.clone();
        tokio::spawn(async move {
            loop {
                // While a turn runs there is nothing to time: wait for it
                // to end instead of polling.
                let (wait, turn_ended) = {
                    let Some(s) = weak.upgrade() else { return };
                    let wait = (!s.busy.load(Ordering::SeqCst))
                        .then(|| idle.saturating_sub(lock(&s.last).elapsed()));
                    (wait, s.turn_ended.clone())
                };
                let sleep = async {
                    match wait {
                        Some(w) => tokio::time::sleep(w).await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    () = sleep => {}
                    () = turn_ended.notified() => {}
                    _ = closed.wait_for(|c| *c) => {}
                    _ = unrecorded.wait_for(|u| *u) => {}
                }
                let Some(s) = weak.upgrade() else { return };
                // A turn still running ends itself on the same signal.
                let done = s.conn.is_closed()
                    || *s.unrecorded.borrow()
                    || (!s.busy.load(Ordering::SeqCst) && lock(&s.last).elapsed() >= idle);
                if done {
                    let mut map = lock(&sessions);
                    if map.get(&card).is_some_and(|x| Arc::ptr_eq(x, &s)) {
                        map.remove(&card);
                    }
                    tracing::info!(session = %s.id, card = card.as_deref().unwrap_or("none"), exited = s.conn.is_closed(), "acp: ended a session");
                    return;
                }
            }
        });
    }
}

impl Adapter for AcpAdapter {
    fn set_stop(&self, stop: StopRun) {
        let _ = self.stop.set(stop);
    }

    fn claims_again(&self, card: &str, seq: i64) -> bool {
        lock(&self.sessions)
            .get(&Some(card.to_owned()))
            .is_some_and(|s| s.registration.claims_again(seq))
    }

    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            let existing = lock(&self.sessions)
                .get(&wake.card)
                .filter(|s| s.usable_for(wake))
                .cloned();
            let session = match existing {
                Some(s) => s,
                None => {
                    // An old session for the card (exited, at an old home, or
                    // without its card) is ended by dropping it.
                    lock(&self.sessions).remove(&wake.card);
                    let s = self.open(wake).await?;
                    lock(&self.sessions).insert(wake.card.clone(), s.clone());
                    s
                }
            };
            session.busy.store(true, Ordering::SeqCst);
            // From here the guard clears `busy`, even if this start is
            // dropped while the prompt is being sent.
            let mut turn = Turn {
                session: session.clone(),
                sessions: self.sessions.clone(),
                card: wake.card.clone(),
                finished: false,
            };
            // One deadline for the turn, from before the prompt is sent. The
            // prompt itself must be taken within `connect_timeout` even when
            // the turn may run longer: until then the agent's sync waits.
            let turn_limit = self.cfg.turn_timeout;
            let deadline = turn_limit.map(|t| tokio::time::Instant::now() + t);
            let send_limit = turn_limit.map_or(self.cfg.connect_timeout, |t| {
                t.min(self.cfg.connect_timeout)
            });
            let rx = session
                .conn
                .request(
                    "session/prompt",
                    json!({
                        "sessionId": session.id,
                        "prompt": [{ "type": "text", "text": wake.prompt() }],
                        "_meta": {
                            "caravanserai": {
                                "board": wake.board,
                                "agent": wake.agent,
                                "card": wake.card,
                                "epoch": wake.epoch,
                                "dseq": wake.highest(),
                            }
                        },
                    }),
                    send_limit,
                )
                .await;
            let rx = match rx {
                Ok(rx) => rx,
                // The guard, unfinished, ends the session as it drops.
                Err(e) => return Err(e),
            };
            tracing::info!(
                agent = %wake.agent,
                card = wake.card.as_deref().unwrap_or("none"),
                session = %session.id,
                through = wake.highest(),
                "acp: sent a wake prompt"
            );
            let run: Run = Box::pin(async move {
                let (session, card) = (turn.session.clone(), turn.card.clone());
                let mut unrecorded = session.unrecorded.clone();
                let past_deadline = async {
                    match deadline {
                        Some(d) => tokio::time::sleep_until(d).await,
                        None => std::future::pending().await,
                    }
                };
                // Left unfinished, the guard ends the session and, with it,
                // the agent's processes (F-16). For the claims still open the
                // proxy waits as long as for any write, and records them.
                let answer = tokio::select! {
                    biased;
                    // Holds while the session does, and so does its sender.
                    _ = unrecorded.wait_for(|u| *u) => {
                        tracing::error!(session = %session.id, card = card.as_deref().unwrap_or("none"), "acp: a write the session made could not be recorded or trusted, or its claim is lost; ending the session");
                        return;
                    }
                    answer = rx => answer,
                    () = past_deadline => {
                        tracing::warn!(session = %session.id, card = card.as_deref().unwrap_or("none"), limit = ?turn_limit, "acp: the turn ran past turn_timeout_s; ending the session");
                        return;
                    }
                };
                match answer {
                    Ok(Ok(v)) => {
                        let stop = stop_reason(&v);
                        tracing::info!(session = %session.id, card = card.as_deref().unwrap_or("none"), stop_reason = stop, "acp: the turn ended");
                    }
                    Ok(Err(e)) => {
                        tracing::warn!(session = %session.id, card = card.as_deref().unwrap_or("none"), error = %e, "acp: the turn failed");
                    }
                    Err(_) => {
                        tracing::warn!(session = %session.id, card = card.as_deref().unwrap_or("none"), "acp: the agent exited during the turn");
                    }
                }
                // The run lasts until the board has answered the claims made
                // in it: only then is it known whether the session holds the
                // card, and so whether the next wake can go to it. A session
                // that has to end does not wait for them.
                let mut closed = session.conn.closed.clone();
                tokio::select! {
                    () = session.registration.claims_answered() => {}
                    _ = unrecorded.wait_for(|u| *u) => {}
                    _ = closed.wait_for(|c| *c) => {}
                }
                if *session.unrecorded.borrow() {
                    tracing::warn!(session = %session.id, card = card.as_deref().unwrap_or("none"), "acp: a write the session made could not be recorded or trusted, or its claim is lost; ending the session");
                    return;
                }
                turn.finish();
            });
            Ok(run)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(permission: Permission) -> ReaderCtx {
        ReaderCtx {
            agent: "a@b".into(),
            card: None,
            permission,
        }
    }

    fn options() -> Value {
        json!({
            "toolCall": { "toolCallId": "t1", "title": "Run rm" },
            "options": [
                { "optionId": "aa", "name": "Always", "kind": "allow_always" },
                { "optionId": "a1", "name": "Once", "kind": "allow_once" },
                { "optionId": "r1", "name": "No", "kind": "reject_once" },
                { "optionId": "ra", "name": "Never", "kind": "reject_always" },
            ]
        })
    }

    fn chosen(v: Value) -> Option<String> {
        v.pointer("/outcome/optionId")
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    #[test]
    fn permission_answers_follow_the_policy_and_never_pick_always_to_allow() {
        let p = options();
        let r = answer_request(
            &ctx(Permission::Reject),
            "session/request_permission",
            Some(&p),
        )
        .unwrap();
        assert_eq!(chosen(r).as_deref(), Some("r1"));
        let a = answer_request(
            &ctx(Permission::Allow),
            "session/request_permission",
            Some(&p),
        )
        .unwrap();
        assert_eq!(chosen(a).as_deref(), Some("a1"));
        let only_always = json!({ "options": [{ "optionId": "aa", "kind": "allow_always" }] });
        let c = answer_request(
            &ctx(Permission::Allow),
            "session/request_permission",
            Some(&only_always),
        )
        .unwrap();
        assert_eq!(c, json!({ "outcome": { "outcome": "cancelled" } }));
        let only_never = json!({ "options": [{ "optionId": "ra", "kind": "reject_always" }] });
        let n = answer_request(
            &ctx(Permission::Reject),
            "session/request_permission",
            Some(&only_never),
        )
        .unwrap();
        assert_eq!(n, json!({ "outcome": { "outcome": "cancelled" } }));
        assert_eq!(
            answer_request(&ctx(Permission::Allow), "fs/read_text_file", None)
                .unwrap_err()
                .0,
            -32601
        );
    }

    /// What `f` logs, up to `level`.
    fn logged(level: tracing::Level, f: impl FnOnce()) -> String {
        #[derive(Clone, Default)]
        struct Out(Arc<Mutex<Vec<u8>>>);
        impl std::io::Write for Out {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                lock(&self.0).extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let out = Out::default();
        let writer = out.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(level)
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        tracing::subscriber::with_default(subscriber, f);
        let bytes = lock(&out.0).clone();
        String::from_utf8(bytes).unwrap()
    }

    #[test]
    fn text_the_agent_wrote_is_logged_at_debug_only() {
        let talk = || {
            let mut ask = options();
            ask["toolCall"]["title"] = json!("cat words-1");
            for permission in [Permission::Reject, Permission::Allow] {
                let _ = answer_request(&ctx(permission), "session/request_permission", Some(&ask));
            }
            // No option fits the policy: cancelled.
            let mut none = ask.clone();
            none["options"] = json!([]);
            let c = ctx(Permission::Reject);
            let _ = answer_request(&c, "session/request_permission", Some(&none));
            let notice = json!({ "update": {
                "sessionUpdate": "notice", "severity": "words-2",
                "title": "words-3", "description": "words-4\nwords-5 next line"
            }});
            on_notification(&c, "session/update", Some(&notice));
        };
        // Have every log statement registered first, by this test or by one
        // running beside it. One that another test, with no subscriber, is
        // registering while this one's is set up stays off for good.
        talk();
        std::thread::sleep(Duration::from_millis(50));
        let info = logged(tracing::Level::INFO, talk);
        assert!(!info.contains("words-"), "{info}");
        // The daemon's own events stay: three answers and one notice.
        assert_eq!(info.lines().count(), 4, "{info}");
        assert!(info.contains("reject_once"), "{info}");

        let debug = logged(tracing::Level::DEBUG, talk);
        for n in 1..=5 {
            assert!(debug.contains(&format!("words-{n}")), "{debug}");
        }
        // A line break in the text does not start a new log line.
        assert!(debug.lines().all(|l| !l.starts_with("words-5")), "{debug}");
    }

    #[test]
    fn a_session_id_that_does_not_fit_in_a_log_line_is_not_taken() {
        let id = |id: Value| session_id(&json!({ "sessionId": id })).map(str::to_owned);
        assert_eq!(id(json!("sess_1/é")), Some("sess_1/é".into()));
        assert_eq!(id(json!("x".repeat(256))), Some("x".repeat(256)));
        for bad in ["", "a\nERROR b", "a\u{1b}[2J", &"x".repeat(257)] {
            assert_eq!(id(json!(bad)), None, "{bad:?}");
        }
        assert_eq!(id(json!(7)), None);
    }

    /// The wake error of a call the agent answers with an error, "words-1".
    async fn refused_call() -> String {
        let (client, agent) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(client);
        let conn = AcpConn::start(Box::new(read), Box::new(write), ctx(Permission::Reject));
        let (_agent_read, mut agent_write) = tokio::io::split(agent);
        let line =
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32000,\"message\":\"words-1\"}}\n";
        let call = conn.call("initialize", json!({}), Duration::from_secs(5));
        let (answer, _) = tokio::join!(call, agent_write.write_all(line.as_bytes()));
        answer.unwrap_err()
    }

    #[tokio::test]
    async fn an_error_the_agent_answers_with_keeps_its_text_out_of_the_wake_error() {
        let e = refused_call().await;
        assert!(e.contains("-32000") && !e.contains("words-1"), "{e}");
    }

    #[test]
    fn the_text_of_an_error_the_agent_answers_with_has_a_field_of_its_own() {
        let talk = || {
            let mut one_thread = tokio::runtime::Builder::new_current_thread();
            let runtime = one_thread.enable_all().build().unwrap();
            runtime.block_on(refused_call());
        };
        // As in `text_the_agent_wrote_is_logged_at_debug_only`.
        talk();
        std::thread::sleep(Duration::from_millis(50));
        let debug = logged(tracing::Level::DEBUG, talk);
        assert!(debug.contains("text=\"words-1\""), "{debug}");
    }

    #[test]
    fn a_failed_board_server_is_recognised_in_a_notice_or_a_claude_chunk() {
        let c = ctx(Permission::Reject);
        let notice = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "MCP server unavailable", "description": "caravanserai failed to start" } });
        assert!(on_notification(&c, "session/update", Some(&notice)));
        let other = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "MCP server unavailable", "description": "github failed" } });
        assert!(!on_notification(&c, "session/update", Some(&other)));
        // A warning naming the board that reports no failure is not a refusal.
        let fine = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "MCP token refreshed", "description": "caravanserai reconnected" } });
        assert!(!on_notification(&c, "session/update", Some(&fine)));
        let healthy = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "MCP check", "description": "caravanserai started with no errors" } });
        assert!(!on_notification(&c, "session/update", Some(&healthy)));
        for said in ["caravanserai did not start", "caravanserai timed out"] {
            let n = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "MCP server", "description": said } });
            assert!(on_notification(&c, "session/update", Some(&n)), "{said}");
        }
        // MCP may be named in the description rather than the title.
        let untitled = json!({ "update": { "sessionUpdate": "notice", "severity": "warning", "title": "Server error", "description": "The Mcp server caravanserai failed to start" } });
        assert!(on_notification(&c, "session/update", Some(&untitled)));
        let error = json!({ "update": { "sessionUpdate": "notice", "severity": "error", "title": "MCP", "description": "caravanserai" } });
        assert!(on_notification(&c, "session/update", Some(&error)));
        let chunk = json!({ "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "MCP server \"caravanserai\" failed to start" }, "_meta": { "claudeCode": { "servers": ["caravanserai"] } } } });
        assert!(on_notification(&c, "session/update", Some(&chunk)));
        // A chunk that only names the board, with no failure, is not one.
        let mention = json!({ "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "connected to caravanserai" }, "_meta": { "claudeCode": { "servers": ["caravanserai"] } } } });
        assert!(!on_notification(&c, "session/update", Some(&mention)));
    }

    #[test]
    fn the_board_server_is_named_only_as_a_whole_name() {
        assert!(names_board("caravanserai failed"));
        assert!(names_board(r#"["github","caravanserai"]"#));
        assert!(names_board("server 'caravanserai': refused"));
        assert!(names_board("could not start MCP server caravanserai."));
        assert!(names_board("caravanserai. Retrying"));
        assert!(!names_board("caravanserai-dev failed"));
        assert!(!names_board(r#"["my_caravanserai"]"#));
        assert!(!names_board("caravanserai2 and caravanserai.old"));
    }
}
