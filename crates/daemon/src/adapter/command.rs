//! `adapter = "command"`: run a program for each wake.
//!
//! The program gets the wake prompt on stdin and the `CARAVANSERAI_*`
//! variables in its environment. The wake has reached the agent once the
//! program has started and taken the prompt; its run lasts until it exits
//! (or is killed at `timeout_s`). Its stdout and stderr go to the log, never
//! to the daemon's stdout.
//!
//! An example: `codex exec --remote unix:// -` reads the prompt from stdin
//! and runs one turn on a running Codex app server.

use std::process::Stdio;

use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use super::{Adapter, Run, Wake, log_lines};
use crate::BoxFut;
use crate::config::CommandWake;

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
            for name in &self.scrub {
                cmd.env_remove(name);
            }
            cmd.args(&cfg.args)
                .envs(cfg.env.iter().map(|(k, v)| (k, v)))
                .envs(wake.env())
                .stdin(Stdio::piped())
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
            // A program that exits without reading stdin is not an error:
            // it may take its work from the environment.
            if let Err(e) = stdin.write_all(prompt.as_bytes()).await {
                tracing::debug!(program = %cfg.program, error = %e, "the program did not read the prompt");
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
            let run: Run = Box::pin(async move {
                let status = match timeout {
                    None => child.wait().await,
                    Some(t) => match tokio::time::timeout(t, child.wait()).await {
                        Ok(status) => status,
                        Err(_) => {
                            tracing::warn!(%agent, card = card.as_deref().unwrap_or("none"), %program, timeout = ?t, "the wake command ran too long; killing it");
                            let _ = child.kill().await;
                            return;
                        }
                    },
                };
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
