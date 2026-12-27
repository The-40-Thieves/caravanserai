//! Ending a wake program together with the processes it started.
//!
//! Both the command adapter and the ACP adapter start their program in its
//! own process group (Unix) and own it through a [`ProcessGroup`], so a run
//! that ends early, or a daemon that shuts down, does not leave the
//! program's children behind (F-16 for ACP).

#[cfg(unix)]
use nix::errno::Errno;
#[cfg(unix)]
use nix::sys::signal::Signal;
#[cfg(windows)]
use std::process::Stdio;
use std::time::Duration;

/// Signal the program's process group on Unix, or with `None` only ask
/// whether a signal would reach it. The program leads its own group
/// (`process_group(0)` at spawn), so one `killpg` reaches everything it
/// started. It is a single system call, with no helper program to find on
/// `PATH`, and it does not wait.
#[cfg(unix)]
fn signal_group(pid: u32, signal: Option<Signal>) -> nix::Result<()> {
    let pgid = i32::try_from(pid).map_err(|_| Errno::EINVAL)?;
    nix::sys::signal::killpg(nix::unistd::Pid::from_raw(pgid), signal)
}

/// What a signal to a program's process group says about the group.
#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum Group {
    /// The signal reached a process in it.
    Reached,
    /// No process is left in it.
    Gone,
    /// It has processes, and the signal reached none of them. See
    /// [`group_after`].
    Unreached,
}

/// Read the result of [`signal_group`]. `reaped` is whether the program,
/// which leads the group, has been waited for.
///
/// EPERM is the unclear one. macOS returns it for a group that holds only
/// zombies, where Linux reports success. Any system returns it for a group
/// whose processes this one may not signal. While the program has not been
/// reaped it is an error. After that it is [`Group::Unreached`]: zombies
/// leave the group as soon as they are reaped, so the caller looks again for
/// a while, and a group that is still there may hold a live process.
#[cfg(unix)]
fn group_after(sent: nix::Result<()>, reaped: bool) -> nix::Result<Group> {
    match sent {
        Ok(()) => Ok(Group::Reached),
        Err(Errno::ESRCH) => Ok(Group::Gone),
        Err(Errno::EPERM) if reaped => Ok(Group::Unreached),
        Err(e) => Err(e),
    }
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

/// How long [`ProcessGroup::kill`] waits for a group that its SIGKILL did
/// not reach to be gone, before it reports that something may still run. See
/// [`Group::Unreached`].
#[cfg(unix)]
const UNREACHED_WAIT: Duration = Duration::from_secs(2);

/// How often a group that is ending is looked at.
#[cfg(unix)]
const GROUP_POLL: Duration = Duration::from_millis(20);

/// End a dropped run's process group on Unix: SIGTERM, then wait up to
/// [`TERM_GRACE`] for every process in it to exit (reaping the program as
/// it goes), then SIGKILL whatever is left, so a process that ignores
/// SIGTERM does not outlive the run.
#[cfg(unix)]
fn end_group_briefly(pid: u32, child: &mut tokio::process::Child) -> Result<(), String> {
    end_group(child, |signal| signal_group(pid, signal)).map_err(|e| e.to_string())
}

/// [`end_group_briefly`], with the call that signals the group of `child`.
///
/// Once the program is reaped and its group is empty, the system may give
/// the group's ID to another program. So SIGTERM goes out before the program
/// is reaped, nothing is sent after the group was seen gone, and SIGKILL
/// goes out right after a look that found the group still there.
#[cfg(unix)]
fn end_group(
    child: &mut tokio::process::Child,
    signal: impl Fn(Option<Signal>) -> nix::Result<()>,
) -> nix::Result<()> {
    let mut reaped = || matches!(child.try_wait(), Ok(Some(_)));
    let sent = signal(Some(Signal::SIGTERM));
    if group_after(sent, reaped())? == Group::Gone {
        return Ok(());
    }
    let deadline = std::time::Instant::now() + TERM_GRACE;
    loop {
        // An error here is not the last word: the program may be a zombie
        // since it was last waited for. SIGKILL below settles it.
        if group_after(signal(None), reaped()) == Ok(Group::Gone) {
            return Ok(());
        }
        if std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(GROUP_POLL);
    }
    match group_after(signal(Some(Signal::SIGKILL)), reaped())? {
        Group::Reached | Group::Gone => Ok(()),
        // Zombies should have been reaped by now, so something may still run.
        Group::Unreached => Err(Errno::EPERM),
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
        #[cfg(unix)]
        return match self.pid {
            Some(pid) => self.kill_group(|signal| signal_group(pid, signal)).await,
            None => self.kill_program(Ok(())).await,
        };
        #[cfg(not(any(unix, windows)))]
        self.kill_program(Ok(())).await
    }

    /// [`ProcessGroup::kill`] on Unix, with the call that signals the group.
    /// SIGKILL goes out once, before the program is reaped, while the
    /// group's ID cannot belong to another program.
    #[cfg(unix)]
    async fn kill_group(
        &mut self,
        signal: impl Fn(Option<Signal>) -> nix::Result<()>,
    ) -> Result<(), String> {
        let sent = signal(Some(Signal::SIGKILL));
        self.kill_program(Ok(())).await?;
        // The program is reaped.
        let mut group = group_after(sent, true);
        let deadline = std::time::Instant::now() + UNREACHED_WAIT;
        while group == Ok(Group::Unreached) {
            // The last look starts at the deadline or later, so a group that
            // goes while this sleeps is still seen gone.
            let last = std::time::Instant::now() >= deadline;
            // Only Gone is good news now: SIGKILL did not reach whatever a
            // later look can reach.
            if signal(None) == Err(Errno::ESRCH) {
                group = Ok(Group::Gone);
            } else if last {
                break;
            } else {
                tokio::time::sleep(GROUP_POLL).await;
            }
        }
        match group {
            Ok(Group::Reached | Group::Gone) => Ok(()),
            Ok(Group::Unreached) => Err(Errno::EPERM.to_string()),
            Err(e) => Err(e.to_string()),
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
        // As a run dropped right after the program ended would find it.
        let mut child = exited().await;
        let pid = child.id().unwrap();
        assert_eq!(end_group_briefly(pid, &mut child), Ok(()));
    }

    #[test]
    fn eperm_is_an_error_until_the_program_is_reaped() {
        assert_eq!(group_after(Err(Errno::EPERM), false), Err(Errno::EPERM));
        assert_eq!(group_after(Err(Errno::EPERM), true), Ok(Group::Unreached));
        for reaped in [false, true] {
            assert_eq!(group_after(Ok(()), reaped), Ok(Group::Reached));
            assert_eq!(group_after(Err(Errno::ESRCH), reaped), Ok(Group::Gone));
            assert_eq!(group_after(Err(Errno::EINVAL), reaped), Err(Errno::EINVAL));
        }
    }

    /// Stands in for `killpg`: gives `answers` in turn, the last one again
    /// and again, and keeps the signals it was asked to send.
    struct Killpg {
        answers: std::cell::RefCell<Vec<nix::Result<()>>>,
        sent: std::cell::RefCell<Vec<Signal>>,
    }

    impl Killpg {
        fn answering(answers: &[nix::Result<()>]) -> Self {
            Killpg {
                answers: std::cell::RefCell::new(answers.to_vec()),
                sent: std::cell::RefCell::default(),
            }
        }

        fn signal(&self, signal: Option<Signal>) -> nix::Result<()> {
            self.sent.borrow_mut().extend(signal);
            let mut answers = self.answers.borrow_mut();
            if answers.len() > 1 {
                answers.remove(0)
            } else {
                answers[0]
            }
        }
    }

    /// Wait until `child` has exited, without reaping it: `ps` then shows a
    /// zombie. `waitid` with `WNOWAIT` would do, but nix does not have it on
    /// macOS, and calling libc needs unsafe code, which this crate forbids.
    async fn wait_for_exit(child: &tokio::process::Child) {
        let pid = child.id().unwrap().to_string();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let ps = tokio::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &pid])
                .output()
                .await
                .unwrap();
            let stat = String::from_utf8_lossy(&ps.stdout);
            if stat.trim_start().starts_with('Z') {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "the program did not exit, its state is {stat:?}"
            );
            tokio::time::sleep(GROUP_POLL).await;
        }
    }

    /// A program that has exited and is not reaped.
    async fn exited() -> tokio::process::Child {
        let child = tokio::process::Command::new("true")
            .process_group(0)
            .spawn()
            .unwrap();
        wait_for_exit(&child).await;
        child
    }

    fn running() -> tokio::process::Child {
        tokio::process::Command::new("sleep")
            .arg("60")
            .process_group(0)
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    }

    const EPERM: nix::Result<()> = Err(Errno::EPERM);
    const ESRCH: nix::Result<()> = Err(Errno::ESRCH);

    // What macOS answers for a group of zombies, until they are reaped.
    #[tokio::test]
    async fn a_dropped_group_of_zombies_is_waited_out_and_not_killed() {
        let killpg = Killpg::answering(&[EPERM, EPERM, EPERM, ESRCH]);
        let ended = end_group(&mut exited().await, |s| killpg.signal(s));
        assert_eq!(ended, Ok(()));
        assert_eq!(*killpg.sent.borrow(), [Signal::SIGTERM]);
    }

    #[tokio::test]
    async fn a_dropped_group_that_stays_unreachable_is_an_error() {
        let killpg = Killpg::answering(&[EPERM]);
        let ended = end_group(&mut exited().await, |s| killpg.signal(s));
        assert_eq!(ended, EPERM);
    }

    #[tokio::test]
    async fn eperm_for_a_dropped_program_that_still_runs_is_an_error() {
        let killpg = Killpg::answering(&[EPERM, ESRCH]);
        let ended = end_group(&mut running(), |s| killpg.signal(s));
        assert_eq!(ended, EPERM);
    }

    #[tokio::test]
    async fn killing_a_group_of_zombies_is_not_an_error() {
        let killpg = Killpg::answering(&[EPERM, EPERM, ESRCH]);
        let mut group = ProcessGroup::new(exited().await);
        let ended = group.kill_group(|s| killpg.signal(s)).await;
        assert_eq!(ended, Ok(()));
        assert_eq!(*killpg.sent.borrow(), [Signal::SIGKILL]);
    }

    #[tokio::test]
    async fn a_killed_group_is_looked_at_once_more_after_the_wait() {
        let killpg = Killpg::answering(&[EPERM, EPERM, ESRCH]);
        let mut group = ProcessGroup::new(exited().await);
        let ended = group
            .kill_group(|s| {
                // The first look takes the whole wait.
                if s.is_none() && killpg.answers.borrow().len() == 2 {
                    std::thread::sleep(UNREACHED_WAIT);
                }
                killpg.signal(s)
            })
            .await;
        assert_eq!(ended, Ok(()));
    }

    #[tokio::test]
    async fn killing_a_group_that_stays_unreachable_is_an_error() {
        let killpg = Killpg::answering(&[EPERM]);
        let mut group = ProcessGroup::new(running());
        let ended = group.kill_group(|s| killpg.signal(s)).await;
        assert_eq!(ended, Err(Errno::EPERM.to_string()));
        assert_eq!(*killpg.sent.borrow(), [Signal::SIGKILL]);
        assert!(
            group.child.try_wait().unwrap().is_some(),
            "the program ended"
        );
    }

    /// A program that has exited, is not reaped, and left a process running
    /// in its group. That process holds the returned pipe open.
    async fn left_a_child(before: &str) -> (tokio::process::Child, tokio::process::ChildStdout) {
        use tokio::io::AsyncReadExt;
        let mut child = tokio::process::Command::new("sh")
            .args(["-c", &format!("{before} sleep 60 & echo up")])
            .process_group(0)
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let mut out = child.stdout.take().unwrap();
        let mut up = [0; 3];
        out.read_exact(&mut up).await.unwrap();
        assert_eq!(&up, b"up\n");
        wait_for_exit(&child).await;
        (child, out)
    }

    /// The pipe closes when the last process that holds it is gone.
    async fn assert_closes(mut out: tokio::process::ChildStdout) {
        use tokio::io::AsyncReadExt;
        let mut rest = Vec::new();
        tokio::time::timeout(Duration::from_secs(10), out.read_to_end(&mut rest))
            .await
            .expect("the child of the exited program ended")
            .unwrap();
    }

    #[tokio::test]
    async fn dropping_a_run_ends_the_child_an_exited_program_left() {
        let (child, out) = left_a_child("").await;
        drop(ProcessGroup::new(child));
        assert_closes(out).await;
    }

    #[tokio::test]
    async fn dropping_a_run_ends_a_left_child_that_ignores_sigterm() {
        let (mut child, out) = left_a_child("trap '' TERM;").await;
        let pid = child.id().unwrap();
        assert_eq!(end_group_briefly(pid, &mut child), Ok(()));
        assert_closes(out).await;
    }

    #[tokio::test]
    async fn killing_a_run_ends_the_child_an_exited_program_left() {
        let (child, out) = left_a_child("").await;
        assert_eq!(ProcessGroup::new(child).kill().await, Ok(()));
        assert_closes(out).await;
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
