//! What a daemon that starts again does with the wakes it had: those that
//! had started stay started, those that were waiting are handed on again.

mod common;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::Ticket;
use caravanserai_daemon::adapter::{Adapter, Router, Run, Slots, Wake, router_for};
use caravanserai_daemon::api::InboxItem;
use caravanserai_daemon::config::{AgentConfig, BoardConfig, CommandWake, TokenSource, WakeConfig};
use caravanserai_daemon::daemon::FederationSlot;
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{Dispatcher, SyncReport, sync};
use caravanserai_daemon::{BoxFut, Endpoint};
use common::{B, EPOCH, EPOCH2, FakeBoard, Recorder, item, temp_dir, test_key};
use tokio::sync::Notify;

const AGENT: &str = "codex@cave";
const HOME: &str = "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

/// Read `page` and hand on what is new.
async fn read(store: &Store, to: &dyn Dispatcher, page: Vec<InboxItem>) -> SyncReport {
    read_in(EPOCH, store, to, page).await
}

async fn read_in(
    epoch: &str,
    store: &Store,
    to: &dyn Dispatcher,
    page: Vec<InboxItem>,
) -> SyncReport {
    let board = FakeBoard::with_page(epoch, page);
    sync(store, board.as_ref(), to, B, &test_key(), AGENT, HOME)
        .await
        .unwrap()
}

/// A command that adds the `dseq` of its wake to `started.txt` in `dir`, and
/// then runs until it is stopped.
fn long_command(dir: &Path) -> CommandWake {
    let (program, args) = if cfg!(windows) {
        let script = dir.join("run.cmd");
        std::fs::write(
            &script,
            "@echo off\r\n\
             >> \"%~dp0started.txt\" echo %CARAVANSERAI_DSEQ%\r\n\
             ping -n 120 127.0.0.1 > nul\r\n",
        )
        .unwrap();
        (script.to_string_lossy().into_owned(), vec![])
    } else {
        let run = format!(
            "echo $CARAVANSERAI_DSEQ >> '{}'; exec sleep 120",
            dir.join("started.txt").display()
        );
        ("sh".to_owned(), vec!["-c".to_owned(), run])
    };
    CommandWake {
        program,
        args,
        cwd: Some(dir.to_owned()),
        env: vec![],
        timeout: None,
    }
}

/// The wakes `long_command` started, once there are `n`.
async fn commands_started(dir: &Path, n: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for _ in 0..1_500 {
        let text = std::fs::read_to_string(dir.join("started.txt")).unwrap_or_default();
        lines = text.lines().map(|l| l.trim().to_owned()).collect();
        if lines.len() >= n {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    lines
}

/// One life of a daemon with `wake` for its agent: it reads `page`, waits for
/// `n` commands in all, and stops. Returns what the read did.
fn one_life(dir: &Path, wake: &CommandWake, page: Vec<InboxItem>, n: usize) -> SyncReport {
    let boards = [BoardConfig {
        ticket: Ticket {
            board: B.into(),
            home: HOME.into(),
            key: test_key(),
        },
        agents: vec![AgentConfig {
            id: AGENT.into(),
            token: TokenSource::Env("UNUSED".into()),
            wake: WakeConfig::Command(wake.clone()),
        }],
        dial: None,
    }];
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let report = runtime.block_on(async {
        let store = Store::open(&dir.join("daemon.sqlite")).unwrap();
        let endpoint = Endpoint::new(|home: &str| home.to_owned());
        let router = router_for(&boards, &endpoint, &FederationSlot::default(), &store)
            .await
            .unwrap();
        let report = read(&store, &router, page).await;
        commands_started(dir, n).await;
        report
    });
    runtime.shutdown_timeout(Duration::from_secs(1));
    report
}

#[test]
fn a_wake_that_waited_when_the_daemon_stopped_is_handed_on_when_it_starts() {
    let dir = temp_dir("restart");
    let wake = long_command(&dir);
    let page = || vec![item(1, "assign", Some("C")), item(2, "assign", Some("D"))];
    // The command for 1 runs until the daemon stops; 2 waits for it.
    assert_eq!(one_life(&dir, &wake, page(), 1).dispatched, 2);
    assert_eq!(one_life(&dir, &wake, page(), 2).dispatched, 1);
    // Both have started now.
    assert_eq!(one_life(&dir, &wake, page(), 2).dispatched, 0);
    let started = std::fs::read_to_string(dir.join("started.txt")).unwrap();
    assert_eq!(started.split_whitespace().collect::<Vec<_>>(), ["1", "2"]);
}

/// An adapter that keeps the IDs of the wakes it started. Each run lasts
/// until [`Daemon::end_run`]; a wake for the card `down` does not start.
#[derive(Default)]
struct Fake {
    started: Mutex<Vec<String>>,
    down: Option<&'static str>,
    release: Arc<Notify>,
}

impl Adapter for Fake {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            if self.down.is_some() && wake.card.as_deref() == self.down {
                return Err("cannot reach it".into());
            }
            self.started.lock().unwrap().push(wake.id());
            let release = self.release.clone();
            Ok(Box::pin(async move { release.notified().await }) as Run)
        })
    }
}

/// A daemon with the agent on a [`Fake`], from its start on. Starting
/// another on the same state file is a restart: this one's runs never end
/// then, so its waiting wakes are lost as they are when it stops.
struct Daemon {
    path: PathBuf,
    store: Store,
    router: Router,
    fake: Arc<Fake>,
}

impl Daemon {
    fn start(path: &Path, down: Option<&'static str>) -> Daemon {
        let store = Store::open(path).unwrap();
        store.hand_on_waiting(B, AGENT).unwrap();
        let fake = Arc::new(Fake {
            down,
            ..Fake::default()
        });
        let ms = Duration::from_millis;
        let slots = Slots::with_backoff(fake.clone(), ms(10), ms(20)).record_starts(store.clone());
        let mut router = Router::new();
        router.route(B, AGENT, Arc::new(slots));
        Daemon {
            path: path.to_owned(),
            store,
            router,
            fake,
        }
    }

    async fn read(&self, page: &[(i64, &str)]) {
        read(&self.store, &self.router, items(page)).await;
    }

    /// The `first-highest` of every wake started, once there are `n` and the
    /// store says that the last one started.
    async fn started(&self, n: usize) -> Vec<String> {
        for _ in 0..3_000 {
            if self.fake.started.lock().unwrap().len() >= n {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // One more would show by now.
        tokio::time::sleep(Duration::from_millis(30)).await;
        let prefix = format!("caravanserai:{B}:{AGENT}:{EPOCH}:");
        let ids = self.fake.started.lock().unwrap().clone();
        let ids: Vec<String> = ids
            .iter()
            .map(|id| id.strip_prefix(&prefix).unwrap().to_owned())
            .collect();
        if let Some(last) = ids.last() {
            let highest: i64 = last.split('-').nth(1).unwrap().parse().unwrap();
            self.stored_start(highest).await;
        }
        ids
    }

    /// Wait until the store says that the wake for `dseq` started.
    async fn stored_start(&self, dseq: i64) {
        let conn = rusqlite::Connection::open(&self.path).unwrap();
        for _ in 0..3_000 {
            let sql = "SELECT COUNT(*) FROM started WHERE epoch = ?1 AND dseq >= ?2";
            let n: i64 = conn
                .query_row(sql, rusqlite::params![EPOCH, dseq], |r| r.get(0))
                .unwrap();
            if n > 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("the start of the wake for {dseq} was not stored");
    }

    /// End the current run; the next waiting wake starts.
    fn end_run(&self) {
        self.fake.release.notify_one();
    }
}

fn items(page: &[(i64, &str)]) -> Vec<InboxItem> {
    page.iter()
        .map(|(d, card)| item(*d, "assign", Some(card)))
        .collect()
}

fn state(name: &str) -> PathBuf {
    temp_dir(name).join("daemon.sqlite")
}

#[tokio::test]
async fn only_the_wakes_that_had_not_started_start_again_and_keep_their_ids() {
    let path = state("restart-ids");
    let page = [(1, "C"), (2, "D"), (3, "D"), (4, "C")];
    let before = Daemon::start(&path, None);
    // 2 waits behind 1, and 3 joins it; 4 waits behind both.
    for upto in 1..=page.len() {
        before.read(&page[..upto]).await;
    }
    assert_eq!(before.started(1).await, ["1-1"]);

    // The wakes that waited start in the order and with the IDs they had.
    let after = Daemon::start(&path, None);
    after.read(&page).await;
    assert_eq!(after.started(1).await, ["2-3"]);
    after.end_run();
    assert_eq!(after.started(2).await, ["2-3", "4-4"]);

    // A wake that started from the queue does not start again either.
    let last = Daemon::start(&path, None);
    last.read(&page).await;
    assert_eq!(last.started(0).await, [] as [&str; 0]);
    last.read(&[(4, "C"), (5, "C")]).await;
    assert_eq!(last.started(1).await, ["5-5"]);
}

#[tokio::test]
async fn a_delivery_acked_before_the_restart_wakes_nobody() {
    let path = state("restart-acked");
    let before = Daemon::start(&path, None);
    before.read(&[(1, "C"), (2, "D"), (3, "E")]).await;
    assert_eq!(before.started(1).await, ["1-1"]);
    // The session for 1 read on and acked 2 as well.
    let after = Daemon::start(&path, None);
    after.read(&[(3, "E")]).await;
    assert_eq!(after.started(1).await, ["3-3"]);
}

#[tokio::test]
async fn a_waiting_wake_that_could_not_start_is_handed_on_after_a_restart() {
    let path = state("restart-down");
    let page = [(1, "C"), (2, "D")];
    let before = Daemon::start(&path, Some("D"));
    before.read(&page).await;
    before.end_run();
    assert_eq!(before.started(1).await, ["1-1"]);
    let after = Daemon::start(&path, None);
    after.read(&page).await;
    assert_eq!(after.started(1).await, ["2-2"]);
}

#[tokio::test]
async fn a_wake_whose_start_was_not_stored_starts_again_with_its_id() {
    let path = state("restart-crash");
    let page = [(1, "C"), (2, "D")];
    let before = Daemon::start(&path, None);
    before.read(&page).await;
    before.end_run();
    assert_eq!(before.started(2).await, ["1-1", "2-2"]);
    // As if the daemon had crashed before it stored that 2 started.
    let other = rusqlite::Connection::open(&path).unwrap();
    other.execute("UPDATE started SET dseq = 1", []).unwrap();
    let after = Daemon::start(&path, None);
    after.read(&page).await;
    assert_eq!(after.started(1).await, ["2-2"]);
}

#[tokio::test]
async fn a_start_in_an_older_epoch_says_nothing_about_the_new_one() {
    let path = state("restart-epoch");
    let before = Daemon::start(&path, None);
    before.read(&[(1, "C"), (7, "D")]).await;
    // The board's delivery store was rebuilt; 7 still waits, and starts late.
    let page = || items(&[(1, "C"), (2, "D")]);
    read_in(EPOCH2, &before.store, &before.router, page()).await;
    before.end_run();
    assert_eq!(before.started(2).await, ["1-1", "7-7"]);
    let after = Daemon::start(&path, None);
    let report = read_in(EPOCH2, &after.store, &after.router, page()).await;
    assert_eq!((report.dispatched, report.new_epoch), (2, false));
}

#[tokio::test]
async fn deliveries_that_wait_for_nothing_are_not_handed_on_again() {
    let store = Store::open(&state("restart-stdout")).unwrap();
    // Like the stdout line: handing on is all there is.
    let to = Recorder::default();
    let page = || items(&[(1, "C"), (2, "D")]);
    assert_eq!(read(&store, &to, page()).await.dispatched, 2);
    assert!(!store.hand_on_waiting(B, AGENT).unwrap());
    assert_eq!(read(&store, &to, page()).await.dispatched, 0);
}
