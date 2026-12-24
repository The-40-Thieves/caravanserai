//! Ending a wake program together with the processes it started.
//!
//! Both the command adapter and the ACP adapter start their program in its
//! own process group (Unix) and own it through a [`ProcessGroup`], so a run
//! that ends early, or a daemon that shuts down, does not leave the
//! program's children behind (F-16 for ACP).

#[cfg(windows)]
use std::process::Stdio;
use std::time::Duration;

/// Signal the program's process group on Unix. The program leads its own
/// group (`process_group(0)` at spawn), so one `killpg` reaches everything
/// it started. It is a single system call, with no helper program to find
/// on `PATH`, and it does not wait.
#[cfg(unix)]
pub(super) fn signal_group(pid: u32, signal: nix::sys::signal::Signal) -> Result<(), String> {
    let pgid = i32::try_from(pid).map_err(|_| format!("pid {pid} is out of range"))?;
    nix::sys::signal::killpg(nix::unistd::Pid::from_raw(pgid), signal).map_err(|e| e.to_string())
}

/// `taskkill /T /F` for the program's process tree on Windows, from the
/// system directory rather than `PATH`.
#[cfg(windows)]
pub(super) fn taskkill(pid: u32) -> std::process::Command {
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

/// How long [`ProcessGroup::kill`] waits for `taskkill` on Windows before it
/// gives up on the tree and kills the program alone, after which nothing
/// finds the program's children. Waiting holds up only the run being ended.
#[cfg(windows)]
const TASKKILL_WAIT: Duration = Duration::from_secs(10);

/// The same for a dropped run, which holds up the daemon's shutdown.
#[cfg(windows)]
const TASKKILL_WAIT_ON_DROP: Duration = Duration::from_secs(2);

/// Run `kill`, a [`taskkill`] of a program's tree, and wait for it, at most
/// `wait`, without a runtime: Drop calls it too. Err when it cannot start,
/// fails, or does not finish in time.
#[cfg(windows)]
fn end_tree_within(wait: Duration, mut kill: std::process::Command) -> Result<(), String> {
    let mut taskkill = kill.spawn().map_err(|e| e.to_string())?;
    let deadline = std::time::Instant::now() + wait;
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

/// How long a killed program gets to end.
const KILL_WAIT: Duration = Duration::from_secs(10);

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
    let pgid = nix::unistd::Pid::from_raw(i32::try_from(pid).map_err(|e| e.to_string())?);
    match killpg(pgid, Signal::SIGTERM) {
        Ok(()) => {}
        // The group is already empty: the program exited and took its
        // children with it. Reap it, and there is nothing left to end.
        Err(nix::errno::Errno::ESRCH) => {
            let _ = child.try_wait();
            return Ok(());
        }
        Err(e) => return Err(e.to_string()),
    }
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
/// Owns a wake program's `Child` from spawn (the command adapter's and the
/// ACP adapter's), and ends the program and what it started if its run is
/// dropped before the program exits: on daemon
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
pub struct ProcessGroup {
    pid: Option<u32>,
    pub(crate) child: tokio::process::Child,
}

impl ProcessGroup {
    /// Own `child`, which must have been spawned in its own process group on
    /// Unix (`process_group(0)`) and without `kill_on_drop` on Windows. Public
    /// so a custom ACP [`super::acp::Spawner`] can hand back its child.
    pub fn new(child: tokio::process::Child) -> Self {
        ProcessGroup {
            pid: child.id(),
            child,
        }
    }

    /// Kill the program and the processes it started now, with no grace: its
    /// process group on Unix, its process tree on Windows. The program is
    /// killed directly too, whatever became of the rest. Err when any of it
    /// may still be running; if that is the program, Drop tries again.
    pub(crate) async fn kill(&mut self) -> Result<(), String> {
        #[cfg(windows)]
        return self.kill_tree(taskkill, TASKKILL_WAIT).await;
        #[cfg(not(windows))]
        {
            #[cfg(unix)]
            let tree = match self.pid {
                Some(pid) => signal_group(pid, nix::sys::signal::Signal::SIGKILL),
                None => Ok(()),
            };
            #[cfg(not(unix))]
            let tree = Ok(());
            self.kill_program(tree).await
        }
    }

    /// [`ProcessGroup::kill`] on Windows, with the command that ends the
    /// tree of a pid, given up after `wait`. It finds the tree through the
    /// program, so it runs before the program is killed.
    #[cfg(windows)]
    async fn kill_tree(
        &mut self,
        taskkill: fn(u32) -> std::process::Command,
        wait: Duration,
    ) -> Result<(), String> {
        let tree = match self.pid {
            Some(pid) => tokio::task::spawn_blocking(move || end_tree_within(wait, taskkill(pid)))
                .await
                .unwrap_or_else(|e| Err(e.to_string())),
            None => Ok(()),
        };
        self.kill_program(tree).await
    }

    /// Kill the program itself and wait for it, at most [`KILL_WAIT`].
    /// `tree` is how ending the rest went.
    async fn kill_program(&mut self, tree: Result<(), String>) -> Result<(), String> {
        match tokio::time::timeout(KILL_WAIT, self.child.kill()).await {
            Ok(Ok(())) => {
                self.disarm();
                tree
            }
            Ok(Err(e)) => Err(format!("cannot kill the program: {e}")),
            Err(_) => Err("the program did not end after it was killed".to_owned()),
        }
    }

    /// The program exited, or was killed with its group: nothing to do.
    pub(crate) fn disarm(&mut self) {
        self.pid = None;
    }
}

impl Drop for ProcessGroup {
    fn drop(&mut self) {
        let Some(pid) = self.pid else { return };
        #[cfg(unix)]
        let ended = {
            let child = &mut self.child;
            wait_off_worker(|| end_group_briefly(pid, child))
        };
        #[cfg(windows)]
        let ended = {
            let tree = wait_off_worker(|| end_tree_within(TASKKILL_WAIT_ON_DROP, taskkill(pid)));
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
                "asked a wake program's processes to end; its run ended early"
            ),
            Err(e) => {
                tracing::warn!(pid, error = %e, "cannot end a wake program's processes; its run ended early")
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn ending_a_group_that_already_exited_is_not_an_error() {
        let mut child = tokio::process::Command::new("true")
            .process_group(0)
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        // Let it exit without reaping it, as a run dropped right after the
        // program ended would.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(end_group_briefly(pid, &mut child), Ok(()));
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn cmd(line: &str) -> std::process::Command {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", line]).stdout(Stdio::null());
        c
    }

    /// A program that runs for a minute and starts no other, so that ending
    /// it alone leaves nothing behind.
    fn sleeper() -> std::process::Command {
        let mut c = std::process::Command::new("ping");
        c.args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null());
        c
    }

    /// A program that started another and waits for input, not for the other
    /// to end. One that ends with the other may be gone when taskkill gets to
    /// it, which taskkill reports as a failure.
    fn tree() -> std::process::Command {
        let mut c = std::process::Command::new("cmd");
        c.args(["/K", "start /b ping -n 60 127.0.0.1"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null());
        c
    }

    fn running(program: std::process::Command) -> ProcessGroup {
        let mut program = tokio::process::Command::from(program);
        ProcessGroup::new(program.spawn().unwrap())
    }

    /// Longer than a busy machine takes to start a small program.
    const LONG: Duration = Duration::from_secs(60);

    #[tokio::test]
    async fn a_tree_kill_that_fails_is_reported_and_the_program_still_ends() {
        let mut group = running(sleeper());
        let e = group.kill_tree(|_| cmd("exit 5"), LONG).await.unwrap_err();
        assert!(e.contains('5'), "{e}");
        assert!(
            group.child.try_wait().unwrap().is_some(),
            "the program ended"
        );
    }

    #[tokio::test]
    async fn a_tree_kill_that_hangs_is_given_up_and_the_program_still_ends() {
        let mut group = running(sleeper());
        let kill = group.kill_tree(|_| sleeper(), Duration::from_millis(100));
        let e = tokio::time::timeout(Duration::from_secs(30), kill)
            .await
            .expect("the kill is bounded")
            .unwrap_err();
        assert!(e.contains("in time"), "{e}");
        assert!(
            group.child.try_wait().unwrap().is_some(),
            "the program ended"
        );
    }

    #[tokio::test]
    async fn a_tree_kill_that_works_is_not_an_error() {
        let mut group = running(tree());
        group.kill_tree(taskkill, LONG).await.unwrap();
        assert!(group.child.try_wait().unwrap().is_some());
    }

    #[tokio::test]
    async fn a_timeout_kill_waits_for_a_slow_tree_kill() {
        // Three seconds before it starts, as on a busy machine.
        fn slow(pid: u32) -> std::process::Command {
            cmd(&format!(
                "ping -n 4 127.0.0.1 >NUL & taskkill /T /F /PID {pid}"
            ))
        }
        // The daemon's own wait has room for that. This one is longer, since a
        // busy machine may be slow to start the programs here too.
        assert!(TASKKILL_WAIT >= Duration::from_secs(10));
        let mut group = running(tree());
        let ended = group.kill_tree(slow, LONG).await;
        assert_eq!(ended, Ok(()));
        assert!(group.child.try_wait().unwrap().is_some());
    }
}
