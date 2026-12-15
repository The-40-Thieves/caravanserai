//! `adapter = "command"`: run a program for each wake.
//!
//! The program gets the wake prompt on stdin and the `CARAVANSERAI_*`
//! variables in its environment. The wake has reached the agent once the
//! program has started; a program that closes stdin without reading the
//! prompt still counts, since the environment carries the card. Its run
//! lasts until it exits, or until `timeout_s`, when it is killed with the
//! processes it started. Its stdout and stderr go to the log, never to the
//! daemon's stdout.
//!
//! An example: `codex exec --remote unix:// -` reads the prompt from stdin
//! and runs one turn on a running Codex app server.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::{Adapter, Run, Wake, log_lines};
use crate::BoxFut;
use crate::config::CommandWake;

/// How often a run with no `timeout_s` is logged as still going.
const STILL_RUNNING: Duration = Duration::from_secs(600);

/// Kill a timed-out program and the processes it started: its process
/// group on Unix, its process tree on Windows.
async fn kill_tree(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        #[cfg(unix)]
        let killer = Command::new("kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .status()
            .await;
        #[cfg(windows)]
        let killer = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        #[cfg(any(unix, windows))]
        if let Err(e) = killer {
            tracing::warn!(pid, error = %e, "cannot kill the wake command's processes");
        }
    }
    let _ = child.kill().await;
}

/// Ends a wake command's processes if its run is dropped before the program
/// exits: on daemon shutdown, say. The program runs in its own process group
/// on Unix, so a Ctrl-C at the daemon's terminal does not reach it; this is
/// how it and what it started are stopped instead. `kill_on_drop` alone
/// would end only the program itself.
///
/// It owns the program's `Child`, so its `drop` signals the group or tree
/// while the program is still alive, and only then does the `Child` field
/// drop and `kill_on_drop` end the program. (`taskkill /T` finds the tree
/// through the program, so the order matters on Windows.)
struct Group {
    pid: Option<u32>,
    child: tokio::process::Child,
}

impl Group {
    /// The program exited, or was killed with its group: nothing to do.
    fn disarm(&mut self) {
        self.pid = None;
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        let Some(pid) = self.pid else { return };
        // Drop may run on a runtime thread, so nothing here waits: one
        // signal syscall on Unix, a taskkill started but not waited for on
        // Windows.
        #[cfg(unix)]
        {
            let sent = i32::try_from(pid).is_ok_and(|pgid| {
                // SAFETY: killpg only sends a signal; the group is the one
                // the program leads (process_group(0) at spawn).
                unsafe { libc::killpg(pgid, libc::SIGTERM) == 0 }
            });
            if sent {
                tracing::info!(
                    pid,
                    "sent SIGTERM to a wake command's process group; its run ended early"
                );
            } else {
                tracing::warn!(pid, error = %std::io::Error::last_os_error(), "cannot signal a wake command's process group; its run ended early");
            }
        }
        #[cfg(windows)]
        match std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        {
            Ok(_) => tracing::info!(
                pid,
                "started taskkill for a wake command's process tree; its run ended early"
            ),
            Err(e) => {
                tracing::warn!(pid, error = %e, "cannot start taskkill for a wake command; its run ended early")
            }
        }
    }
}

/// Runs a program per wake.
#[derive(Debug, Clone)]
pub struct CommandAdapter {
    cfg: CommandWake,
    scrub: Vec<String>,
}

impl CommandAdapter {
    pub fn new(cfg: CommandWake) -> Self {
        CommandAdapter {
            cfg,
            scrub: Vec::new(),
        }
    }

    /// Leave these variables out of the program's environment: the ones
    /// that hold board tokens (see [`super::secret_env`]).
    pub fn scrub(mut self, names: Vec<String>) -> Self {
        self.scrub = names;
        self
    }
}

impl Adapter for CommandAdapter {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            let cfg = &self.cfg;
            let mut cmd = Command::new(&cfg.program);
            cmd.args(&cfg.args)
                .envs(cfg.env.iter().map(|(k, v)| (k, v)))
                .envs(wake.env());
            // Last, so no configured variable can put a token back.
            for name in &self.scrub {
                cmd.env_remove(name);
            }
            // Its own process group, so a timeout can end what it started.
            #[cfg(unix)]
            cmd.process_group(0);
            cmd.stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Some(cwd) = &cfg.cwd {
                cmd.current_dir(cwd);
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("cannot start {}: {e}", cfg.program))?;
            let card = wake.card.clone();
            if let Some(out) = child.stdout.take() {
                log_lines(out, wake.agent.clone(), card.clone(), "stdout");
            }
            if let Some(err) = child.stderr.take() {
                log_lines(err, wake.agent.clone(), card.clone(), "stderr");
            }
            let mut stdin = child.stdin.take().ok_or("the program has no stdin")?;
            let prompt = wake.prompt();
            // A program that closes stdin without reading it is not an
            // error: it may take its work from the environment, which
            // carries the card. The wake still counts as reached.
            if let Err(e) = stdin.write_all(prompt.as_bytes()).await {
                tracing::info!(program = %cfg.program, error = %e, "the wake command closed stdin before reading the prompt");
            }
            drop(stdin);
            tracing::info!(
                agent = %wake.agent,
                card = card.as_deref().unwrap_or("none"),
                through = wake.highest(),
                program = %cfg.program,
                "started a wake command"
            );
            let (program, timeout, agent) = (cfg.program.clone(), cfg.timeout, wake.agent.clone());
            let mut group = Group {
                pid: child.id(),
                child,
            };
            let run: Run = Box::pin(async move {
                let status = match timeout {
                    // No limit: say so now and then, since the agent's later
                    // wakes wait for this run.
                    None => loop {
                        match tokio::time::timeout(STILL_RUNNING, group.child.wait()).await {
                            Ok(status) => break status,
                            Err(_) => {
                                tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, "the wake command is still running; the agent's later wakes wait for it (set timeout_s to limit it)");
                            }
                        }
                    },
                    Some(t) => match tokio::time::timeout(t, group.child.wait()).await {
                        Ok(status) => status,
                        Err(_) => {
                            tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, timeout = ?t, "the wake command ran too long; killing it and what it started");
                            kill_tree(&mut group.child).await;
                            group.disarm();
                            return;
                        }
                    },
                };
                // The program exited; anything it left running in the
                // background is its own.
                group.disarm();
                match status {
                    Ok(s) if s.success() => {
                        tracing::info!(%agent, card = card.as_deref().unwrap_or("none"), %program, "the wake command finished");
                    }
                    Ok(s) => {
                        tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, status = %s, "the wake command failed");
                    }
                    Err(e) => {
                        tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, error = %e, "cannot wait for the wake command");
                    }
                }
            });
            Ok(run)
        })
    }
}
