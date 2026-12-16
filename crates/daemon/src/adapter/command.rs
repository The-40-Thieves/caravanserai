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

use super::group::ProcessGroup;
#[cfg(unix)]
use super::group::signal_group;
#[cfg(windows)]
use super::group::taskkill;
use super::{Adapter, Run, Wake, log_lines};
use crate::BoxFut;
use crate::config::CommandWake;

/// How often a run with no `timeout_s` is logged as still going.
const STILL_RUNNING: Duration = Duration::from_secs(600);

/// Kill a timed-out program and the processes it started: its process
/// group on Unix, its process tree on Windows (waiting for `taskkill`,
/// which finds the tree through the program, before killing the program).
async fn kill_tree(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        #[cfg(unix)]
        let ended = signal_group(pid, nix::sys::signal::Signal::SIGKILL);
        #[cfg(windows)]
        let ended = Command::from(taskkill(pid))
            .status()
            .await
            .map(drop)
            .map_err(|e| e.to_string());
        #[cfg(any(unix, windows))]
        if let Err(e) = ended {
            tracing::warn!(pid, error = %e, "cannot kill the wake command's processes");
        }
    }
    let _ = child.kill().await;
}

/// Aborts a task when dropped: the stdin writer, which ends with its run.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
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
                // On Windows the ProcessGroup ends the program with its tree.
                .kill_on_drop(cfg!(not(windows)));
            if let Some(cwd) = &cfg.cwd {
                cmd.current_dir(cwd);
            }
            let child = cmd
                .spawn()
                .map_err(|e| format!("cannot start {}: {e}", cfg.program))?;
            // From here on, an early return ends the program too.
            let mut group = ProcessGroup::new(child);
            let card = wake.card.clone();
            if let Some(out) = group.child.stdout.take() {
                log_lines(out, wake.agent.clone(), card.clone(), "stdout");
            }
            if let Some(err) = group.child.stderr.take() {
                log_lines(err, wake.agent.clone(), card.clone(), "stderr");
            }
            let mut stdin = group.child.stdin.take().ok_or("the program has no stdin")?;
            let prompt = wake.prompt();
            // Written beside the run rather than before it: a program that
            // keeps stdin open without reading would otherwise block the
            // wake on a full pipe, past any timeout. The write ends when the
            // program reads, closes stdin or is killed. A program that
            // closes stdin unread is not an error: it may take its work from
            // the environment, which carries the card.
            // The run holds the writer and aborts it when it ends or is
            // dropped, so a descendant that inherited stdin and never reads
            // cannot keep the task and the pipe alive.
            let (agent, for_log, program) = (wake.agent.clone(), card.clone(), cfg.program.clone());
            let writer = AbortOnDrop(tokio::spawn(async move {
                if let Err(e) = stdin.write_all(prompt.as_bytes()).await {
                    tracing::info!(%agent, card = for_log.as_deref().unwrap_or("none"), %program, error = %e, "the wake command's stdin took no prompt (closed unread, or the program ended)");
                }
            }));
            tracing::info!(
                agent = %wake.agent,
                card = card.as_deref().unwrap_or("none"),
                through = wake.highest(),
                program = %cfg.program,
                "started a wake command"
            );
            let (program, timeout, agent) = (cfg.program.clone(), cfg.timeout, wake.agent.clone());
            let run: Run = Box::pin(async move {
                let _writer = writer;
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
                            // Close the run's log as every other outcome does.
                            tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, timeout = ?t, "the wake command was killed after its timeout");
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
