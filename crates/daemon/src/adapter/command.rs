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

/// Signal the program's process group on Unix. The program leads its own
/// group (`process_group(0)` at spawn), so one `killpg` reaches everything
/// it started. It is a single system call, with no helper program to find
/// on `PATH`, and it does not wait.
#[cfg(unix)]
fn signal_group(pid: u32, signal: nix::sys::signal::Signal) -> Result<(), String> {
    let pgid = i32::try_from(pid).map_err(|_| format!("pid {pid} is out of range"))?;
    nix::sys::signal::killpg(nix::unistd::Pid::from_raw(pgid), signal).map_err(|e| e.to_string())
}

/// `taskkill /T /F` for the program's process tree on Windows, from the
/// system directory rather than `PATH`.
#[cfg(windows)]
fn taskkill(pid: u32) -> std::process::Command {
    let path = std::env::var_os("SystemRoot").map_or_else(
        || std::path::PathBuf::from("taskkill.exe"),
        |root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("taskkill.exe")
        },
    );
    let mut cmd = std::process::Command::new(path);
    cmd.args(["/T", "/F", "/PID", &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd
}

/// How long a dropped run waits for `taskkill` on Windows before it gives up
/// on the tree and kills the program alone.
#[cfg(windows)]
const TASKKILL_WAIT: Duration = Duration::from_secs(2);

/// Run `taskkill /T /F` on the program's tree and wait for it, at most
/// [`TASKKILL_WAIT`], without a runtime: it is called from Drop. Err when
/// taskkill cannot start, fails, or does not finish in time.
#[cfg(windows)]
fn end_tree_briefly(pid: u32) -> Result<(), String> {
    let mut taskkill = taskkill(pid).spawn().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + TASKKILL_WAIT;
    loop {
        match taskkill.try_wait().map_err(|e| e.to_string())? {
            Some(status) if status.success() => return Ok(()),
            Some(status) => return Err(format!("taskkill exited with {status}")),
            None if std::time::Instant::now() >= deadline => {
                let _ = taskkill.kill();
                return Err("taskkill did not finish in time".to_owned());
            }
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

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

/// Run `f`, which blocks briefly, from Drop. On a multi-thread runtime
/// worker the worker's other tasks are handed off while it waits; elsewhere
/// (a current-thread runtime, or no runtime) it waits in place, since
/// block_in_place would panic there.
#[cfg(any(unix, windows))]
fn wait_off_worker<T>(f: impl FnOnce() -> T) -> T {
    let on_worker = tokio::runtime::Handle::try_current()
        .is_ok_and(|h| h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread);
    if on_worker {
        tokio::task::block_in_place(f)
    } else {
        f()
    }
}

/// How long a dropped run's process group gets to end on SIGTERM before it
/// is sent SIGKILL.
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_secs(2);

/// End a dropped run's process group on Unix: SIGTERM, then wait up to
/// [`TERM_GRACE`] for every process in it to exit (reaping the program as
/// it goes), then SIGKILL whatever is left, so a process that ignores
/// SIGTERM does not outlive the run.
#[cfg(unix)]
fn end_group_briefly(pid: u32, child: &mut tokio::process::Child) -> Result<(), String> {
    use nix::sys::signal::{Signal, killpg};
    signal_group(pid, Signal::SIGTERM)?;
    let pgid = nix::unistd::Pid::from_raw(i32::try_from(pid).map_err(|e| e.to_string())?);
    let deadline = std::time::Instant::now() + TERM_GRACE;
    while std::time::Instant::now() < deadline {
        let _ = child.try_wait();
        // No process left in the group: nothing to kill.
        if killpg(pgid, None) == Err(nix::errno::Errno::ESRCH) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    match killpg(pgid, Signal::SIGKILL) {
        Ok(()) | Err(nix::errno::Errno::ESRCH) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
/// Aborts a task when dropped: the stdin writer, which ends with its run.
struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Owns a wake command's `Child` from spawn, and ends the program and what
/// it started if its run is dropped before the program exits: on daemon
/// shutdown, say, or when the start fails after the spawn. The program runs
/// in its own process group on Unix, so a Ctrl-C at the daemon's terminal
/// does not reach it; this is how it is stopped instead.
///
/// On Unix it sends SIGTERM to the group, waits up to two seconds for it to
/// end, then sends SIGKILL to what is left; `kill_on_drop` also kills the
/// program itself. On Windows the program is spawned without
/// `kill_on_drop`, so `taskkill /T /F` finds the whole tree through the
/// still-running program and ends all of it. Drop waits for taskkill, for
/// at most two seconds, then kills the program directly whatever taskkill
/// managed, so the program never outlives the run.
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
        #[cfg(unix)]
        let ended = {
            let child = &mut self.child;
            wait_off_worker(|| end_group_briefly(pid, child))
        };
        #[cfg(windows)]
        let ended = {
            let tree = wait_off_worker(|| end_tree_briefly(pid));
            // Whatever taskkill managed, the program itself must not outlive
            // the run: a no-op when taskkill already ended it.
            let _ = self.child.start_kill();
            tree
        };
        #[cfg(not(any(unix, windows)))]
        let ended: Result<(), String> = self.child.start_kill().map_err(|e| e.to_string());
        match ended {
            Ok(()) => tracing::info!(
                pid,
                "asked a wake command's processes to end; its run ended early"
            ),
            Err(e) => {
                tracing::warn!(pid, error = %e, "cannot end a wake command's processes; its run ended early")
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
                // On Windows the Group ends the program with its tree.
                .kill_on_drop(cfg!(not(windows)));
            if let Some(cwd) = &cfg.cwd {
                cmd.current_dir(cwd);
            }
            let child = cmd
                .spawn()
                .map_err(|e| format!("cannot start {}: {e}", cfg.program))?;
            // From here on, an early return ends the program too.
            let mut group = Group {
                pid: child.id(),
                child,
            };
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
