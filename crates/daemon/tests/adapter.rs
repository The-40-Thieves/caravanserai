//! Wake adapters (THE-1927): the router, one run at a time per agent, the command and
//! A2A adapters, and an ACP session against a fake agent and a fake board.

mod common;

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use caravanserai_daemon::adapter::a2a::A2aAdapter;
use caravanserai_daemon::adapter::acp::{AcpAdapter, Spawned, Spawner, process_spawner};
use caravanserai_daemon::adapter::command::CommandAdapter;
use caravanserai_daemon::adapter::proxy::McpProxy;
use caravanserai_daemon::adapter::webhook::WebhookAdapter;
use caravanserai_daemon::adapter::{Adapter, Router, Run, Slots, Wake, wakes};
use caravanserai_daemon::config::{
    A2aWake, AcpWake, CommandWake, Permission, TokenSource, WebhookWake,
};
use caravanserai_daemon::sync::{Dispatcher, Recipient};
use caravanserai_daemon::{BoxFut, Endpoint};
use common::item;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const EPOCH: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
const HOME: &str = "https://a.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const AGENT: &str = "codex@cave";

fn to() -> Recipient<'static> {
    Recipient {
        board: BOARD,
        agent: AGENT,
        epoch: EPOCH,
        home: HOME,
    }
}

fn wake(dseqs: &[i64], card: Option<&str>) -> Wake {
    let items: Vec<_> = dseqs.iter().map(|d| item(*d, "assign", card)).collect();
    wakes(to(), &items).remove(0)
}

/// An adapter that records wakes; each run lasts until released.
#[derive(Default)]
struct Fake {
    started: Mutex<Vec<(Option<String>, Vec<i64>)>>,
    fail_on: Mutex<Option<Option<String>>>,
    /// Fail this many starts for a card, then succeed.
    fail_times: Mutex<HashMap<Option<String>, usize>>,
    release: Arc<Notify>,
}

impl Adapter for Fake {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            if self.fail_on.lock().unwrap().as_ref() == Some(&wake.card) {
                return Err("cannot reach it".into());
            }
            if let Some(left) = self.fail_times.lock().unwrap().get_mut(&wake.card)
                && *left > 0
            {
                *left -= 1;
                return Err("not yet".into());
            }
            self.started.lock().unwrap().push((
                wake.card.clone(),
                wake.items.iter().map(|p| p.dseq).collect(),
            ));
            let release = self.release.clone();
            Ok(Box::pin(async move { release.notified().await }) as Run)
        })
    }
}

/// Longer than a busy machine takes to answer a call.
const LONG: Duration = Duration::from_secs(30);

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
}

fn started(fake: &Fake) -> Vec<(Option<String>, Vec<i64>)> {
    fake.started.lock().unwrap().clone()
}

fn on(card: &str, dseqs: &[i64]) -> (Option<String>, Vec<i64>) {
    (Some(card.into()), dseqs.to_vec())
}

#[tokio::test]
async fn an_agents_wakes_run_one_at_a_time_in_dseq_order() {
    let fake = Arc::new(Fake::default());
    let slots = Slots::new(fake.clone());
    slots.wake(wake(&[1], Some("C"))).await.unwrap();
    slots.wake(wake(&[2], Some("C"))).await.unwrap();
    slots.wake(wake(&[2, 3], Some("C"))).await.unwrap();
    // Another card waits too: its session could otherwise ack past C's
    // unread deliveries, since the board has one cursor per agent.
    slots.wake(wake(&[4], Some("D"))).await.unwrap();
    // A later wake for C is not merged ahead of D's.
    slots.wake(wake(&[5], Some("C"))).await.unwrap();
    assert_eq!(started(&fake), [on("C", &[1])]);
    assert_eq!(slots.busy(), 1);
    // Each run ends in turn. (Let the run reach its wait first:
    // notify_waiters wakes only futures already waiting.)
    let mut expected = vec![on("C", &[1])];
    for next in [on("C", &[2, 3]), on("D", &[4]), on("C", &[5])] {
        settle().await;
        fake.release.notify_waiters();
        settle().await;
        expected.push(next);
        assert_eq!(started(&fake), expected);
    }
    fake.release.notify_waiters();
    settle().await;
    assert_eq!(slots.busy(), 0);
}

#[tokio::test]
async fn a_waiting_wake_that_cannot_start_is_retried_with_later_wakes_for_its_card() {
    let fake = Arc::new(Fake::default());
    fake.fail_times.lock().unwrap().insert(Some("D".into()), 3);
    let slots = Slots::with_backoff(
        fake.clone(),
        Duration::from_millis(20),
        Duration::from_millis(80),
    );
    slots.wake(wake(&[1], Some("C"))).await.unwrap();
    slots.wake(wake(&[2], Some("D"))).await.unwrap();
    settle().await;
    fake.release.notify_waiters();
    // D fails to start; a later wake for D arrives while it is retried.
    settle().await;
    slots.wake(wake(&[3], Some("D"))).await.unwrap();
    for _ in 0..1_500 {
        if started(&fake).len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(started(&fake), [on("C", &[1]), on("D", &[2, 3])]);
    assert_eq!(slots.busy(), 1, "D's run is going");
    settle().await;
    fake.release.notify_waiters();
    settle().await;
    assert_eq!(slots.busy(), 0);
}

#[tokio::test]
async fn the_router_reports_a_wake_that_cannot_start_and_queues_the_rest() {
    let fake = Arc::new(Fake::default());
    *fake.fail_on.lock().unwrap() = Some(Some("BAD".into()));
    let mut router = Router::new();
    let slots = Arc::new(Slots::new(fake.clone()));
    router.route(BOARD, AGENT, slots.clone());
    // The first wake cannot start: nothing was handed on.
    let items = [
        item(1, "assign", Some("BAD")),
        item(2, "assign", Some("OK")),
    ];
    let err = router.deliver(to(), &items).await.unwrap_err();
    assert_eq!(err.through, None);
    assert_eq!(err.message, "cannot reach it");
    assert_eq!(slots.busy(), 0);
    // The first wake starts; the rest wait for it, so they are handed on.
    let items = [
        item(1, "assign", Some("OK")),
        item(2, "assign", Some("OK")),
        item(3, "assign", Some("BAD")),
    ];
    router.deliver(to(), &items).await.unwrap();
    assert_eq!(started(&fake), [on("OK", &[1, 2])]);
}

/// Hands on wakes up to `upto`, then fails.
struct FailAfter {
    upto: i64,
    handed: Mutex<Vec<i64>>,
}

impl Dispatcher for FailAfter {
    fn deliver<'a>(
        &'a self,
        _to: Recipient<'a>,
        items: &'a [caravanserai_daemon::api::InboxItem],
    ) -> BoxFut<'a, Result<(), caravanserai_daemon::sync::DispatchError>> {
        Box::pin(async move {
            self.handed
                .lock()
                .unwrap()
                .extend(items.iter().map(|i| i.dseq).filter(|&d| d <= self.upto));
            if items.iter().any(|i| i.dseq > self.upto) {
                return Err(caravanserai_daemon::sync::DispatchError {
                    through: Some(self.upto),
                    message: "cannot reach it".into(),
                });
            }
            Ok(())
        })
    }
}

#[tokio::test]
async fn a_sync_keeps_the_items_handed_on_before_a_failure() {
    let store = caravanserai_daemon::store::Store::open_in_memory().unwrap();
    let board = common::FakeBoard::with_page(
        EPOCH,
        vec![
            item(1, "assign", Some("OK")),
            item(2, "assign", Some("BAD")),
        ],
    );
    let dispatcher = FailAfter {
        upto: 1,
        handed: Mutex::default(),
    };
    let r = caravanserai_daemon::sync::sync(
        &store,
        board.as_ref(),
        &dispatcher,
        BOARD,
        &common::test_key(),
        AGENT,
        HOME,
    )
    .await;
    assert!(r.is_err());
    let d = store.dispatched(BOARD, AGENT).unwrap().unwrap();
    assert_eq!((d.epoch.as_str(), d.dseq), (EPOCH, 1));
    // Item 1 was handed on before the failure, and the cursor keeps it.
    assert_eq!(*dispatcher.handed.lock().unwrap(), [1]);
}

#[tokio::test]
async fn the_command_adapter_passes_the_card_and_the_prompt() {
    // A space in the path, as under a Windows profile directory.
    let dir = std::env::temp_dir().join(format!("cvs cmd-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.txt");
    let (program, args) = if cfg!(windows) {
        // A script quotes its own paths; cmd /C would not read the quotes
        // Rust's argument quoting writes.
        let script = dir.join("run.cmd");
        std::fs::write(
            &script,
            "@echo off\r\n\
             echo card=%CARAVANSERAI_CARD% extra=%EXTRA% secret=%USERNAME%> \"%~dp0out.txt\"\r\n\
             more >> \"%~dp0out.txt\"\r\n",
        )
        .unwrap();
        (script.to_string_lossy().into_owned(), vec![])
    } else {
        (
            "sh".to_owned(),
            vec![
                "-c".to_owned(),
                format!(
                    "echo card=$CARAVANSERAI_CARD extra=$EXTRA secret=$HOME > '{}'; cat >> '{}'",
                    out.display(),
                    out.display()
                ),
            ],
        )
    };
    let secret_var = if cfg!(windows) { "USERNAME" } else { "HOME" };
    assert!(std::env::var_os(secret_var).is_some());
    let adapter = CommandAdapter::new(CommandWake {
        program,
        args,
        cwd: Some(dir.clone()),
        // Even a configured variable cannot put a token variable back.
        env: vec![
            ("EXTRA".into(), "yes".into()),
            (secret_var.into(), "leaked".into()),
        ],
        timeout: Some(Duration::from_secs(30)),
    })
    // A variable that holds a board token is left out of the environment.
    .scrub(vec![secret_var.to_owned()]);
    let run = adapter
        .start(&wake(&[7, 8], Some("THE-1919")))
        .await
        .unwrap();
    run.await;
    let text = std::fs::read_to_string(&out).unwrap();
    assert!(
        text.starts_with("card=THE-1919 extra=yes secret="),
        "{text}"
    );
    let secret = text
        .lines()
        .next()
        .unwrap()
        .split("secret=")
        .nth(1)
        .unwrap()
        .trim();
    // cmd echoes an unset variable as its own name; sh echoes nothing.
    assert!(secret.is_empty() || secret == "%USERNAME%", "{text}");
    assert!(text.contains("caravanserai-card: THE-1919"), "{text}");
    assert!(text.contains("dseq 7 to 8"), "{text}");
    let _ = std::fs::remove_dir_all(dir);

    let missing = CommandAdapter::new(CommandWake {
        program: "caravanserai-no-such-program".into(),
        args: vec![],
        cwd: None,
        env: vec![],
        timeout: None,
    });
    let err = missing.start(&wake(&[1], None)).await.err().unwrap();
    assert!(
        err.starts_with("cannot start caravanserai-no-such-program"),
        "{err}"
    );
}

#[tokio::test]
async fn a_wake_with_no_card_does_not_show_an_inherited_one() {
    if !common::in_child(
        "a_wake_with_no_card_does_not_show_an_inherited_one",
        |cmd| {
            cmd.env("CARAVANSERAI_CARD", "THE-OLD")
                .env("CARAVANSERAI_AGENT", "other@cave");
        },
    ) {
        return;
    }
    // Each prints the variables; the command writes them to a file.
    let dir = common::temp_dir("wake-env");
    let out = dir.join("out.txt");
    let (program, print) = if cfg!(windows) {
        ("cmd", "echo [%CARAVANSERAI_CARD%] [%CARAVANSERAI_AGENT%]")
    } else {
        ("sh", "echo \"[$CARAVANSERAI_CARD] [$CARAVANSERAI_AGENT]\"")
    };
    let flag = if cfg!(windows) { "/C" } else { "-c" };
    let shown = |text: &str| {
        assert!(!text.contains("THE-OLD"), "{text}");
        assert!(text.contains(&format!("[{AGENT}]")), "{text}");
    };

    let command = CommandAdapter::new(CommandWake {
        program: program.into(),
        args: vec![flag.into(), format!("{print}>out.txt")],
        cwd: Some(dir.clone()),
        env: vec![],
        timeout: Some(Duration::from_secs(30)),
    });
    command.start(&wake(&[1], None)).await.unwrap().await;
    shown(&std::fs::read_to_string(&out).unwrap());

    let cfg = AcpWake {
        program: program.into(),
        args: vec![flag.into(), print.into()],
        ..acp_cfg(false)
    };
    let mut spawned = process_spawner(vec![])(&cfg, &wake(&[1], None)).unwrap();
    let mut text = String::new();
    spawned.reader.read_to_string(&mut text).await.unwrap();
    shown(&text);
    let _ = std::fs::remove_dir_all(dir);
}

/// A command that starts a background `sleep` and writes its pid to a file
/// in a new temp directory.
#[cfg(unix)]
fn sleeper(timeout: Option<Duration>) -> (CommandAdapter, PathBuf) {
    let dir = std::env::temp_dir().join(format!("cvs-kill-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let pidfile = dir.join("pid");
    let adapter = CommandAdapter::new(CommandWake {
        program: "sh".into(),
        args: vec![
            "-c".into(),
            format!("sleep 300 & echo $! > '{}'; wait", pidfile.display()),
        ],
        cwd: None,
        env: vec![],
        timeout,
    });
    (adapter, dir)
}

/// The pid the sleeper wrote, once it has.
#[cfg(unix)]
async fn sleeper_pid(dir: &std::path::Path) -> String {
    for _ in 0..1_500 {
        if let Ok(pid) = std::fs::read_to_string(dir.join("pid"))
            && !pid.trim().is_empty()
        {
            return pid.trim().to_owned();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the sleeper wrote no pid");
}

/// True once `pid` is gone, waiting up to 30 seconds. A killed process
/// nobody reaped yet (a zombie) counts as gone.
#[cfg(unix)]
async fn gone(pid: &str) -> bool {
    for _ in 0..600 {
        let alive = if std::path::Path::new("/proc/self/stat").exists() {
            std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
                !s.rsplit_once(')')
                    .is_some_and(|(_, r)| r.trim_start().starts_with('Z'))
            })
        } else {
            tokio::process::Command::new("kill")
                .args(["-0", pid])
                .stderr(std::process::Stdio::null())
                .status()
                .await
                .is_ok_and(|s| s.success())
        };
        if !alive {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[cfg(unix)]
#[tokio::test]
async fn a_timeout_kills_the_processes_the_command_started() {
    // Time for the command to write the pid, on a machine that stalls too.
    let (adapter, dir) = sleeper(Some(Duration::from_secs(10)));
    let run = adapter.start(&wake(&[1], None)).await.unwrap();
    // Well before the sleep ends by itself.
    tokio::time::timeout(2 * LONG, run)
        .await
        .expect("the run was not ended by its timeout");
    let pid = sleeper_pid(&dir).await;
    assert!(
        gone(&pid).await,
        "the grandchild sleep {pid} outlived the timeout"
    );
    let _ = std::fs::remove_dir_all(dir);
}

#[cfg(unix)]
#[tokio::test]
async fn a_run_dropped_on_shutdown_stops_the_processes_the_command_started() {
    let (adapter, dir) = sleeper(None);
    let run = adapter.start(&wake(&[1], None)).await.unwrap();
    let pid = sleeper_pid(&dir).await;
    // The daemon shutting down drops the run before the program exits.
    drop(run);
    assert!(
        gone(&pid).await,
        "the grandchild sleep {pid} outlived the run"
    );
    let _ = std::fs::remove_dir_all(dir);
}

/// What a fake HTTP server saw.
#[derive(Default)]
struct Seen {
    requests: Mutex<Vec<(HashMap<String, String>, Value)>>,
}

/// How a fake server answers a request body: a status and a JSON body.
type Answer = Arc<dyn Fn(&Value) -> (u16, Value) + Send + Sync>;

/// A loopback HTTP server that records requests and answers with `answer`.
async fn serve(answer: Answer) -> (String, Arc<Seen>) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Arc::new(Seen::default());
    let s = seen.clone();
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (seen, answer) = (s.clone(), answer.clone());
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (seen, answer) = (seen.clone(), answer.clone());
                    async move {
                        let headers: HashMap<String, String> = req
                            .headers()
                            .iter()
                            .map(|(k, v)| {
                                (k.as_str().to_owned(), v.to_str().unwrap_or("").to_owned())
                            })
                            .collect();
                        let body = req.into_body().collect().await.unwrap().to_bytes();
                        let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        let (status, reply) = answer(&value);
                        seen.requests.lock().unwrap().push((headers, value));
                        // A bare null answers with an empty body.
                        let text = if reply.is_null() {
                            String::new()
                        } else {
                            reply.to_string()
                        };
                        let mut r = Response::new(Full::new(Bytes::from(text)));
                        *r.status_mut() = hyper::StatusCode::from_u16(status).unwrap();
                        r.headers_mut()
                            .insert("content-type", "application/json".parse().unwrap());
                        r.headers_mut()
                            .insert("mcp-session-id", "board-session".parse().unwrap());
                        Ok::<_, Infallible>(r)
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    (format!("http://{addr}"), seen)
}

/// A token file, removed when the returned guard drops.
fn token_file(value: &str) -> (TokenSource, TempFile) {
    let path: PathBuf = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    common::write_token(&path, value);
    (TokenSource::File(path.clone()), TempFile(path))
}

/// Removes its file on drop.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[test]
fn a_token_file_is_removed_with_its_guard() {
    let (source, guard) = token_file("x");
    let TokenSource::File(path) = source else {
        unreachable!()
    };
    assert!(path.exists());
    drop(guard);
    assert!(!path.exists());
}

#[tokio::test]
async fn the_a2a_adapter_sends_one_message_per_wake() {
    let (url, seen) = serve(Arc::new(|req: &Value| {
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "task": { "id": "t1" } } }),
        )
    }))
    .await;
    let (token, _token) = token_file("hermes-secret");
    let adapter = A2aAdapter::new(A2aWake {
        url: format!("{url}/"),
        token: Some(token),
        timeout: LONG,
    })
    .unwrap();
    adapter
        .start(&wake(&[3], Some("THE-7")))
        .await
        .unwrap()
        .await;
    let requests = seen.requests.lock().unwrap().clone();
    let (headers, body) = &requests[0];
    assert_eq!(headers["authorization"], "Bearer hermes-secret");
    assert_eq!(headers["a2a-version"], "1.0");
    assert_eq!(body["method"], "SendMessage");
    let message = &body["params"]["message"];
    assert_eq!(message["role"], "ROLE_USER");
    assert_eq!(message["metadata"]["caravanserai"]["card"], "THE-7");
    assert!(
        message["parts"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("caravanserai-card: THE-7\n")
    );

    let (url, _) = serve(Arc::new(|req: &Value| {
        (200, json!({ "jsonrpc": "2.0", "id": req["id"], "error": { "code": -32001, "message": "busy" } }))
    }))
    .await;
    let failing = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = failing.start(&wake(&[3], None)).await.err().unwrap();
    assert!(err.ends_with("A2A error -32001"), "{err}");

    // `"error": null` beside a result is not an error.
    let (url, _) = serve(Arc::new(|req: &Value| {
        (200, json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "task": { "id": "t2" } }, "error": null }))
    }))
    .await;
    let null_error = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    assert!(null_error.start(&wake(&[4], None)).await.is_ok());

    // An accepted answer past the read limit counts as reached, unread.
    let (url, seen) = serve(Arc::new(|req: &Value| {
        let filler = "x".repeat(2 * 1024 * 1024);
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "result": { "filler": filler } }),
        )
    }))
    .await;
    let large = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    assert!(large.start(&wake(&[5], None)).await.is_ok());
    assert_eq!(seen.requests.lock().unwrap().len(), 1);

    // A result answering some other request does not confirm this wake.
    let (url, _seen) = serve(Arc::new(|_: &Value| {
        (
            200,
            json!({ "jsonrpc": "2.0", "id": "someone-else", "result": { "kind": "task" } }),
        )
    }))
    .await;
    let mismatched = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = mismatched.start(&wake(&[6], None)).await.err().unwrap();
    assert!(err.contains("id does not match"), "{err}");

    // An empty 2xx answer (202 Accepted) took the wake.
    let (url, _seen) = serve(Arc::new(|_: &Value| (202, Value::Null))).await;
    let accepted = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    assert!(accepted.start(&wake(&[6], None)).await.is_ok());
    // An empty 200 is not an A2A answer: the wake fails and is retried.
    let (url, _seen) = serve(Arc::new(|_: &Value| (200, Value::Null))).await;
    let empty_ok = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = empty_ok.start(&wake(&[6], None)).await.err().unwrap();
    assert!(err.contains("not JSON"), "{err}");

    // A large result answering some other request does not confirm this wake.
    let (url, _seen) = serve(Arc::new(|_: &Value| {
        let filler = "x".repeat(2 * 1024 * 1024);
        (
            200,
            json!({ "jsonrpc": "2.0", "id": "someone-else", "result": { "filler": filler } }),
        )
    }))
    .await;
    let large_other = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = large_other.start(&wake(&[5], None)).await.err().unwrap();
    assert!(err.contains("id does not match"), "{err}");

    // A JSON-RPC error past the read limit still fails the wake.
    let (url, _seen) = serve(Arc::new(|req: &Value| {
        let filler = "x".repeat(2 * 1024 * 1024);
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "error": { "code": -32000, "message": "busy", "data": filler } }),
        )
    }))
    .await;
    let large_error = A2aAdapter::new(A2aWake {
        url,
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = large_error.start(&wake(&[5], None)).await.err().unwrap();
    assert!(err.contains("A2A error"), "{err}");

    // A retry of the same wake carries the same message ID; another wake
    // does not.
    let id = |w: &Wake| A2aAdapter::request(w)["params"]["message"]["messageId"].clone();
    assert_eq!(id(&wake(&[5, 6], None)), id(&wake(&[5, 6], None)));
    assert_ne!(id(&wake(&[5, 6], None)), id(&wake(&[5, 7], None)));
}

#[tokio::test]
async fn a2a_errors_show_only_the_endpoint_origin() {
    // A secret in the path or query must reach no error message.
    let secret = "s3cr3t-path-part";
    let query = "k3y-in-query";
    let (url, _seen) = serve(Arc::new(|req: &Value| {
        (200, json!({ "jsonrpc": "2.0", "id": req["id"], "error": { "code": -32001, "message": "busy" } }))
    }))
    .await;
    let adapter = A2aAdapter::new(A2aWake {
        url: format!("{url}/a2a/{secret}?key={query}"),
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = adapter.start(&wake(&[3], None)).await.err().unwrap();
    assert!(err.starts_with(&format!("POST {url}: ")), "{err}");
    assert!(!err.contains(secret) && !err.contains(query), "{err}");

    // An HTTP failure status.
    let (url, _seen) = serve(Arc::new(|_: &Value| (500, json!({})))).await;
    let adapter = A2aAdapter::new(A2aWake {
        url: format!("{url}/a2a/{secret}?key={query}"),
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = adapter.start(&wake(&[3], None)).await.err().unwrap();
    assert!(err.contains("HTTP 500"), "{err}");
    assert!(!err.contains(secret) && !err.contains(query), "{err}");

    // A connection that fails: reqwest's own error names the URL unless
    // it is stripped.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let adapter = A2aAdapter::new(A2aWake {
        url: format!("http://127.0.0.1:{port}/a2a/{secret}?key={query}"),
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = adapter.start(&wake(&[3], None)).await.err().unwrap();
    assert!(
        err.starts_with(&format!("POST http://127.0.0.1:{port}: ")),
        "{err}"
    );
    assert!(!err.contains(secret) && !err.contains(query), "{err}");
}

#[tokio::test]
async fn an_a2a_error_message_is_logged_at_debug_only() {
    if !common::in_child("an_a2a_error_message_is_logged_at_debug_only", |_| {}) {
        return;
    }
    let log = common::Log::keep();
    let (url, _seen) = serve(Arc::new(|req: &Value| {
        let message = format!("words-1\nwords-2 {}", "x".repeat(100_000));
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "error": { "code": -32001, "message": message } }),
        )
    }))
    .await;
    let adapter = A2aAdapter::new(A2aWake {
        url: url.clone(),
        token: None,
        timeout: LONG,
    })
    .unwrap();
    let err = adapter.start(&wake(&[3], None)).await.err().unwrap();
    assert_eq!(err, format!("POST {url}: A2A error -32001"));

    let log = log.text();
    let said: Vec<&str> = log.lines().filter(|l| l.contains("words-")).collect();
    // One line for both: a line break in the text does not start another.
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(said[0].contains("DEBUG caravanserai_daemon::wake"));
    assert!(said[0].contains("words-1\\nwords-2"));
    assert!(said[0].len() < 70_000, "cut: {}", said[0].len());
}

#[test]
fn debug_output_shows_only_the_endpoint_origin() {
    let cfg = A2aWake {
        url: "https://agent.example:8443/a2a/s3cr3t-path-part?key=k3y-in-query".into(),
        token: None,
        timeout: Duration::from_secs(5),
    };
    let adapter = A2aAdapter::new(cfg.clone()).unwrap();
    for shown in [format!("{cfg:?}"), format!("{adapter:?}")] {
        assert!(shown.contains("https://agent.example:8443"), "{shown}");
        assert!(!shown.contains("s3cr3t-path-part"), "{shown}");
        assert!(!shown.contains("k3y-in-query"), "{shown}");
    }
}

#[test]
fn the_redacted_origin_keeps_scheme_host_and_port_only() {
    use caravanserai_daemon::adapter::a2a::redacted_origin;
    assert_eq!(
        redacted_origin("https://agent.example/a2a/secret?token=x"),
        "https://agent.example"
    );
    assert_eq!(
        redacted_origin("http://127.0.0.1:8080/x?y=z"),
        "http://127.0.0.1:8080"
    );
    assert_eq!(redacted_origin("http://[::1]:9/p"), "http://[::1]:9");
    assert_eq!(redacted_origin("not a url secret"), "the A2A endpoint");
}

fn webhook(url: String, token: Option<TokenSource>, timeout: Duration) -> WebhookAdapter {
    WebhookAdapter::new(WebhookWake {
        url,
        token,
        timeout,
    })
    .unwrap()
}

#[tokio::test]
async fn the_webhook_adapter_posts_one_json_body_per_wake() {
    let (url, seen) = serve(Arc::new(|_: &Value| (204, Value::Null))).await;
    let (token, guard) = token_file("grok-secret");
    let adapter = webhook(format!("{url}/hook"), Some(token), LONG);
    let w = wake(&[3, 4], Some("THE-7"));
    adapter.start(&w).await.unwrap().await;
    let requests = seen.requests.lock().unwrap().clone();
    let (headers, body) = &requests[0];
    assert_eq!(headers["authorization"], "Bearer grok-secret");
    assert_eq!(headers["content-type"], "application/json");
    assert_eq!(headers["idempotency-key"], w.id());
    assert_eq!(body["id"], w.id());
    assert!(
        body["prompt"]
            .as_str()
            .unwrap()
            .starts_with("caravanserai-card: THE-7\n")
    );
    assert_eq!(
        body["caravanserai"],
        json!({
            "board": w.board,
            "agent": w.agent,
            "card": "THE-7",
            "epoch": w.epoch,
            "dseq": 4,
        })
    );

    // The token is read again on every wake.
    std::fs::write(&guard.0, "rotated").unwrap();
    adapter.start(&wake(&[5], None)).await.unwrap().await;
    let requests = seen.requests.lock().unwrap().clone();
    assert_eq!(requests[1].0["authorization"], "Bearer rotated");
    assert_eq!(requests[1].1["caravanserai"]["card"], Value::Null);

    // Any 2xx answer reached the receiver, whatever its body.
    let (url, _seen) = serve(Arc::new(|_: &Value| (200, json!({ "anything": 1 })))).await;
    let ok = webhook(url, None, LONG);
    assert!(ok.start(&wake(&[6], None)).await.is_ok());
}

#[tokio::test]
async fn a_failed_webhook_wake_is_retried_with_the_same_id() {
    // The receiver is down for the first try, then takes the wake.
    let tries = Arc::new(AtomicUsize::new(0));
    let t = tries.clone();
    let (url, seen) = serve(Arc::new(move |_: &Value| {
        if t.fetch_add(1, Ordering::SeqCst) == 0 {
            (503, json!({}))
        } else {
            (202, Value::Null)
        }
    }))
    .await;
    let adapter = webhook(url, None, LONG);
    let w = wake(&[8], Some("THE-9"));
    let err = adapter.start(&w).await.err().unwrap();
    assert!(err.ends_with("HTTP 503 Service Unavailable"), "{err}");
    assert!(adapter.start(&w).await.is_ok());
    let requests = seen.requests.lock().unwrap().clone();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].0["idempotency-key"],
        requests[1].0["idempotency-key"]
    );
    // Another wake carries another ID.
    assert_ne!(w.id(), wake(&[8, 9], Some("THE-9")).id());

    // A redirect is not followed: the token would go to another URL.
    let (url, seen) = serve(Arc::new(|_: &Value| (307, Value::Null))).await;
    let err = webhook(url, None, LONG)
        .start(&wake(&[8], None))
        .await
        .err()
        .unwrap();
    assert!(err.contains("HTTP 307"), "{err}");
    assert_eq!(seen.requests.lock().unwrap().len(), 1);

    // A receiver that never answers fails the wake at the timeout.
    let silent = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = silent.local_addr().unwrap();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((stream, _)) = silent.accept().await {
            held.push(stream);
        }
    });
    let err = webhook(format!("http://{addr}/"), None, Duration::from_secs(1))
        .start(&wake(&[8], None))
        .await
        .err()
        .unwrap();
    assert!(err.starts_with(&format!("POST http://{addr}: ")), "{err}");
}

#[tokio::test]
async fn webhook_errors_and_debug_output_show_only_the_origin() {
    let secret = "s3cr3t-path-part";
    let query = "k3y-in-query";
    let (url, _seen) = serve(Arc::new(|_: &Value| (500, json!({})))).await;
    let full = format!("{url}/hook/{secret}?key={query}");
    let adapter = webhook(full.clone(), None, LONG);
    let err = adapter.start(&wake(&[3], None)).await.err().unwrap();
    assert!(err.starts_with(&format!("POST {url}: HTTP 500")), "{err}");
    assert!(!err.contains(secret) && !err.contains(query), "{err}");

    // A connection that fails.
    let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let err = webhook(
        format!("http://127.0.0.1:{port}/hook/{secret}?key={query}"),
        None,
        Duration::from_secs(5),
    )
    .start(&wake(&[3], None))
    .await
    .err()
    .unwrap();
    assert!(
        err.starts_with(&format!("POST http://127.0.0.1:{port}: ")),
        "{err}"
    );
    assert!(!err.contains(secret) && !err.contains(query), "{err}");

    let cfg = WebhookWake {
        url: full,
        token: None,
        timeout: Duration::from_secs(5),
    };
    for shown in [format!("{cfg:?}"), format!("{adapter:?}")] {
        assert!(shown.contains(&url), "{shown}");
        assert!(!shown.contains(secret) && !shown.contains(query), "{shown}");
    }
    assert_eq!(
        caravanserai_daemon::adapter::webhook::redacted_origin("not a url secret"),
        "the webhook URL"
    );
}

#[tokio::test]
async fn a_loopback_wake_or_board_call_does_not_go_to_the_environments_proxy() {
    // A proxy that takes no connection: a call sent to it fails.
    if !common::in_child(
        "a_loopback_wake_or_board_call_does_not_go_to_the_environments_proxy",
        |cmd| {
            for name in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
                cmd.env(name, "http://127.0.0.1:1");
            }
            cmd.env_remove("NO_PROXY").env_remove("no_proxy");
        },
    ) {
        return;
    }
    let (url, seen) = serve(Arc::new(|req: &Value| {
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "result": {} }),
        )
    }))
    .await;
    let (token, _token) = token_file("t");
    let w = wake(&[1], None);
    webhook(url.clone(), Some(token.clone()), LONG)
        .start(&w)
        .await
        .map(drop)
        .unwrap();
    let a2a = A2aAdapter::new(A2aWake {
        url: url.clone(),
        token: Some(token.clone()),
        timeout: LONG,
    })
    .unwrap();
    a2a.start(&w).await.map(drop).unwrap();

    let proxy = McpProxy::start().await.unwrap();
    let registration = proxy.register(format!("{url}/mcp"), token, None).unwrap();
    let status = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(&registration.url)
        .header("authorization", registration.authorization())
        .body("{}")
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status, 200);
    assert_eq!(seen.requests.lock().unwrap().len(), 3);
}

/// What the fake ACP agent did.
#[derive(Default)]
struct AgentLog {
    spawns: AtomicUsize,
    prompts: Mutex<Vec<String>>,
    permission: Mutex<Vec<Value>>,
    mcp_headers: Mutex<Vec<String>>,
    /// The `_meta` of each `session/new` and `session/prompt`, by method.
    metas: Mutex<Vec<(String, Value)>>,
    /// Never answer `session/prompt`: a turn that does not end.
    hang: std::sync::atomic::AtomicBool,
}

/// A fake ACP agent on in-memory pipes. With `connect`, it connects to the
/// MCP server it is given, as a real agent would.
fn fake_agent(log: Arc<AgentLog>, connect: bool, http: bool) -> Spawner {
    Arc::new(move |_cfg: &AcpWake, _wake: &Wake| {
        log.spawns.fetch_add(1, Ordering::SeqCst);
        let (client_side, agent_side) = tokio::io::duplex(64 * 1024);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);
        let log = log.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(agent_read).lines();
            let mut permission_id = 1000;
            while let Ok(Some(line)) = lines.next_line().await {
                let msg: Value = serde_json::from_str(&line).unwrap();
                let id = msg["id"].clone();
                if let Some(m @ ("session/new" | "session/prompt")) = msg["method"].as_str() {
                    log.metas
                        .lock()
                        .unwrap()
                        .push((m.to_owned(), msg["params"]["_meta"].clone()));
                }
                let reply = match msg["method"].as_str() {
                    Some("initialize") => {
                        json!({ "protocolVersion": 1, "agentCapabilities": { "mcpCapabilities": { "http": http } } })
                    }
                    Some("session/new") => {
                        let server = &msg["params"]["mcpServers"][0];
                        let header = server["headers"][0]["value"].as_str().unwrap().to_owned();
                        log.mcp_headers.lock().unwrap().push(header.clone());
                        if connect {
                            let url = server["url"].as_str().unwrap().to_owned();
                            reqwest::Client::new()
                                .post(url)
                                .header("authorization", header)
                                .header("accept", "application/json, text/event-stream")
                                .header("accept-encoding", "gzip, br")
                                .body(json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {} }).to_string())
                                .send()
                                .await
                                .unwrap();
                        }
                        json!({ "sessionId": "s-1" })
                    }
                    Some("session/prompt") => {
                        log.prompts.lock().unwrap().push(
                            msg["params"]["prompt"][0]["text"]
                                .as_str()
                                .unwrap()
                                .to_owned(),
                        );
                        if log.hang.load(Ordering::SeqCst) {
                            continue;
                        }
                        // Ask for a permission before ending the turn.
                        permission_id += 1;
                        let ask = json!({ "jsonrpc": "2.0", "id": permission_id, "method": "session/request_permission", "params": {
                            "sessionId": "s-1",
                            "toolCall": { "toolCallId": "t", "title": "Edit a file" },
                            "options": [
                                { "optionId": "yes", "name": "Yes", "kind": "allow_once" },
                                { "optionId": "no", "name": "No", "kind": "reject_once" },
                            ],
                        } });
                        agent_write
                            .write_all(format!("{ask}\n").as_bytes())
                            .await
                            .unwrap();
                        json!({ "stopReason": "end_turn" })
                    }
                    None => {
                        log.permission.lock().unwrap().push(msg["result"].clone());
                        continue;
                    }
                    Some(_) => continue,
                };
                let out = json!({ "jsonrpc": "2.0", "id": id, "result": reply });
                agent_write
                    .write_all(format!("{out}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        Ok(Spawned {
            reader: Box::new(client_read),
            writer: Box::new(client_write),
            child: None,
        })
    })
}

fn acp_cfg(mcp_check: bool) -> AcpWake {
    AcpWake {
        program: "fake-agent".into(),
        args: vec![],
        cwd: std::env::temp_dir(),
        env: vec![],
        permission: Permission::Reject,
        connect_timeout: LONG,
        idle_timeout: Duration::from_secs(60),
        turn_timeout: None,
        mcp_check,
    }
}

/// A fake board that answers every MCP request with an empty result.
async fn fake_board() -> (Endpoint, Arc<Seen>) {
    let (origin, seen) = serve(Arc::new(|req: &Value| {
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "result": {} }),
        )
    }))
    .await;
    // The ticket home is https; dial the fake board's loopback origin.
    let endpoint = Endpoint::new(move |home| home.replacen("https://a.example", &origin, 1));
    (endpoint, seen)
}

#[tokio::test]
async fn an_acp_session_and_each_prompt_carry_the_card_in_meta() {
    let (endpoint, _board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let (token, _token) = token_file("board-token-for-codex");
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        token,
        fake_agent(log.clone(), true, true),
    );
    let w = wake(&[1, 4], Some("THE-1919"));
    adapter.start(&w).await.unwrap().await;

    let metas = log.metas.lock().unwrap().clone();
    assert_eq!(metas.len(), 2);
    let (method, new) = &metas[0];
    assert_eq!(method, "session/new");
    assert_eq!(
        new["caravanserai"],
        json!({ "board": w.board, "agent": w.agent, "card": "THE-1919" })
    );
    let (method, prompt) = &metas[1];
    assert_eq!(method, "session/prompt");
    assert_eq!(
        prompt["caravanserai"],
        json!({
            "board": w.board, "agent": w.agent, "card": "THE-1919",
            "epoch": w.epoch, "dseq": 4
        })
    );
}

#[tokio::test]
async fn an_acp_session_reaches_the_board_through_the_proxy_and_is_reused() {
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let (token, _token) = token_file("board-token-for-codex");
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        token,
        fake_agent(log.clone(), true, true),
    );

    adapter
        .start(&wake(&[1], Some("THE-1919")))
        .await
        .unwrap()
        .await;
    adapter
        .start(&wake(&[2], Some("THE-1919")))
        .await
        .unwrap()
        .await;

    assert_eq!(log.spawns.load(Ordering::SeqCst), 1, "one session per card");
    assert_eq!(adapter.sessions(), 1);
    let prompts = log.prompts.lock().unwrap().clone();
    assert_eq!(prompts.len(), 2);
    assert!(
        prompts
            .iter()
            .all(|p| p.starts_with("caravanserai-card: THE-1919\n"))
    );

    // The board saw the agent's board token; the agent only ever held the
    // proxy's secret.
    let requests = board.requests.lock().unwrap().clone();
    assert_eq!(
        requests[0].0["authorization"],
        "Bearer board-token-for-codex"
    );
    assert_eq!(
        requests[0].0["accept"],
        "application/json, text/event-stream"
    );
    assert_eq!(requests[0].1["method"], "initialize");
    // The board is never asked for a compressed answer the proxy could not read.
    assert!(!requests[0].0.contains_key("accept-encoding"));
    let given = log.mcp_headers.lock().unwrap()[0].clone();
    assert!(given.starts_with("Bearer ") && !given.contains("board-token"));

    // The daemon's policy answered the permission request with reject_once.
    settle().await;
    let answers = log.permission.lock().unwrap().clone();
    assert_eq!(answers[0]["outcome"]["optionId"], "no");
}

#[tokio::test]
async fn an_acp_session_that_never_reaches_the_board_is_refused() {
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let (token, _token) = token_file("t");
    // The wake waits this out.
    let cfg = AcpWake {
        connect_timeout: Duration::from_secs(5),
        ..acp_cfg(true)
    };
    let adapter = AcpAdapter::with_spawner(
        cfg,
        proxy.clone(),
        endpoint.clone(),
        token.clone(),
        fake_agent(log.clone(), false, true),
    );
    let err = adapter.start(&wake(&[1], Some("C"))).await.err().unwrap();
    assert!(
        err.contains("did not connect to the board's MCP server"),
        "{err}"
    );
    assert_eq!(adapter.sessions(), 0);
    assert!(
        log.prompts.lock().unwrap().is_empty(),
        "no prompt without the board"
    );
    assert!(board.requests.lock().unwrap().is_empty());

    // An agent that cannot take an HTTP MCP server is refused before a
    // session starts.
    let no_http = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        token,
        fake_agent(log, true, false),
    );
    let err = no_http.start(&wake(&[1], Some("C"))).await.err().unwrap();
    assert!(err.contains("cannot take an HTTP MCP server"), "{err}");
}

#[tokio::test]
async fn a_board_that_refuses_initialize_leaves_the_session_unconnected() {
    // HTTP 200 carrying a JSON-RPC error is a refusal, not a connection.
    let (origin, _seen) = serve(Arc::new(|req: &Value| {
        (
            200,
            json!({ "jsonrpc": "2.0", "id": req["id"], "error": { "code": -32001, "message": "no" } }),
        )
    }))
    .await;
    let endpoint = Endpoint::new(move |home| home.replacen("https://a.example", &origin, 1));
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let (token, _token) = token_file("t");
    // The wake waits this out, and the agent's call to the board has to be
    // answered in it.
    let cfg = AcpWake {
        connect_timeout: Duration::from_secs(10),
        ..acp_cfg(true)
    };
    let adapter = AcpAdapter::with_spawner(
        cfg,
        proxy,
        endpoint,
        token,
        fake_agent(log.clone(), true, true),
    );
    let err = adapter.start(&wake(&[1], Some("C"))).await.err().unwrap();
    assert!(
        err.contains("did not connect to the board's MCP server"),
        "{err}"
    );
    assert!(log.prompts.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_run_dropped_mid_turn_ends_its_session_instead_of_reusing_it() {
    let (endpoint, _board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let (token, _token) = token_file("t");
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        token,
        fake_agent(log.clone(), true, true),
    );
    let run = adapter.start(&wake(&[1], Some("C"))).await.unwrap();
    assert_eq!(adapter.sessions(), 1);
    drop(run);
    assert_eq!(
        adapter.sessions(),
        0,
        "a cancelled turn's session is not kept"
    );

    // The next wake for the card starts a fresh session.
    adapter.start(&wake(&[2], Some("C"))).await.unwrap().await;
    assert_eq!(log.spawns.load(Ordering::SeqCst), 2);
    assert_eq!(adapter.sessions(), 1);
}

#[tokio::test]
async fn the_proxy_refuses_unknown_secrets_and_revoked_sessions() {
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let (token, _token) = token_file("t");
    let registration = proxy
        .register(format!("{}/mcp", endpoint.url(HOME)), token, None)
        .unwrap();
    let url = registration.url.clone();
    let auth = registration.authorization();
    let client = reqwest::Client::new();
    let post = |a: String| {
        client
            .post(&url)
            .header("authorization", a)
            .body("{}")
            .send()
    };
    assert_eq!(post("Bearer nope".into()).await.unwrap().status(), 401);
    assert_eq!(post(auth.clone()).await.unwrap().status(), 200);
    drop(registration);
    assert_eq!(post(auth).await.unwrap().status(), 401);
    assert_eq!(board.requests.lock().unwrap().len(), 1);
}

/// Read what the peer sends until it pauses or closes; true when it closed.
async fn read_some(stream: &mut tokio::net::TcpStream) -> (String, bool) {
    let mut out = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let closed =
            match tokio::time::timeout(Duration::from_millis(300), stream.read(&mut buf)).await {
                Ok(Ok(0)) | Ok(Err(_)) => true,
                Ok(Ok(n)) => {
                    out.extend_from_slice(&buf[..n]);
                    continue;
                }
                Err(_) => false,
            };
        return (String::from_utf8_lossy(&out).into_owned(), closed);
    }
}

#[tokio::test]
async fn dropping_the_proxy_closes_connections_already_open() {
    let (endpoint, _board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let (token, _token) = token_file("t");
    let registration = proxy
        .register(format!("{}/mcp", endpoint.url(HOME)), token, None)
        .unwrap();
    let addr = proxy.addr();
    let request = format!(
        "POST /mcp HTTP/1.1\r\nhost: {addr}\r\nauthorization: {}\r\ncontent-length: 2\r\n\r\n{{}}",
        registration.authorization()
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    stream.write_all(request.as_bytes()).await.unwrap();
    // To the end of the answer, however long it pauses before that.
    let mut first = String::new();
    let mut closed = false;
    let end = "\r\n0\r\n\r\n";
    let whole = async {
        while !closed && !first.ends_with(end) {
            let (got, c) = read_some(&mut stream).await;
            first.push_str(&got);
            closed = c;
        }
    };
    let _ = tokio::time::timeout(LONG, whole).await;
    assert!(first.starts_with("HTTP/1.1 200"), "{first}");
    assert!(first.ends_with(end), "the answer is not whole: {first}");
    // Or the close below would not come from the drop.
    assert!(!closed, "the connection closed before the drop");

    drop(proxy);
    settle().await;
    // The kept-alive connection is closed: a second request gets nothing.
    let _ = stream.write_all(request.as_bytes()).await;
    // A pause without a close (a connection left open and silent) fails.
    let mut second = String::new();
    let deadline = tokio::time::Instant::now() + LONG;
    while !closed && tokio::time::Instant::now() < deadline {
        let (got, c) = read_some(&mut stream).await;
        second.push_str(&got);
        closed = c;
    }
    assert!(closed, "the connection closes");
    assert_eq!(second, "", "no answer after the drop");
}

#[tokio::test]
async fn a_turn_past_turn_timeout_ends_the_session() {
    let (endpoint, _board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    log.hang.store(true, Ordering::SeqCst);
    let (token, _token) = token_file("board-token-for-codex");
    let cfg = AcpWake {
        turn_timeout: Some(Duration::from_secs(1)),
        ..acp_cfg(false)
    };
    let adapter = AcpAdapter::with_spawner(
        cfg,
        proxy,
        endpoint,
        token,
        fake_agent(log.clone(), false, true),
    );

    let run = adapter.start(&wake(&[1], Some("THE-1919"))).await.unwrap();
    assert_eq!(adapter.sessions(), 1);
    // The run ends on its own: without the limit it would wait forever.
    tokio::time::timeout(LONG, run)
        .await
        .expect("the turn was not ended by turn_timeout");
    assert_eq!(adapter.sessions(), 0, "the timed-out session was ended");

    // The next wake on the card starts a new session.
    log.hang.store(false, Ordering::SeqCst);
    adapter
        .start(&wake(&[2], Some("THE-1919")))
        .await
        .unwrap()
        .await;
    assert_eq!(log.spawns.load(Ordering::SeqCst), 2);
}

/// An agent on small pipes that answers its first `answered` requests, then
/// reads nothing more.
fn agent_that_stops_reading(answered: usize) -> Spawner {
    Arc::new(move |_cfg: &AcpWake, _wake: &Wake| {
        // Smaller than any request, so a write waits for the agent to read.
        let (client_side, agent_side) = tokio::io::duplex(64);
        let (client_read, client_write) = tokio::io::split(client_side);
        let (agent_read, mut agent_write) = tokio::io::split(agent_side);
        tokio::spawn(async move {
            let mut lines = BufReader::with_capacity(16, agent_read).lines();
            for _ in 0..answered {
                let line = lines.next_line().await.unwrap().unwrap();
                let msg: Value = serde_json::from_str(&line).unwrap();
                let result = json!({
                    "protocolVersion": 1,
                    "agentCapabilities": { "mcpCapabilities": { "http": true } },
                    "sessionId": "s-1",
                });
                let reply = json!({ "jsonrpc": "2.0", "id": msg["id"], "result": result });
                agent_write
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
            std::future::pending::<()>().await;
        });
        Ok(Spawned {
            reader: Box::new(client_read),
            writer: Box::new(client_write),
            child: None,
        })
    })
}

#[tokio::test]
async fn a_request_the_agent_does_not_read_ends_at_its_deadline() {
    let (endpoint, _board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let (token, _token) = token_file("t");
    let short = Duration::from_secs(1);
    let long = 2 * LONG;
    // (requests answered, connect_timeout, turn_timeout, the request left)
    for (answered, connect, turn, method) in [
        (0, short, None, "initialize"),
        (1, short, None, "session/new"),
        // With no turn limit a prompt must still be taken in connect_timeout.
        (2, short, None, "session/prompt"),
        (2, long, Some(short), "session/prompt"),
    ] {
        let cfg = AcpWake {
            connect_timeout: connect,
            turn_timeout: turn,
            ..acp_cfg(false)
        };
        let adapter = AcpAdapter::with_spawner(
            cfg,
            proxy.clone(),
            endpoint.clone(),
            token.clone(),
            agent_that_stops_reading(answered),
        );
        let w = wake(&[1], Some("C"));
        let err = tokio::time::timeout(LONG, adapter.start(&w))
            .await
            .unwrap_or_else(|_| panic!("{method} waited past its deadline"))
            .err()
            .unwrap();
        assert!(err.starts_with(method), "{err}");
        assert_eq!(adapter.sessions(), 0, "{method}: the session is not kept");
    }
}

#[tokio::test]
async fn an_acp_session_on_an_iroh_home_is_served_by_the_daemon() {
    use caravanserai_daemon::daemon::{Federated, FederationSlot};
    use caravanserai_daemon::federation::Machine;
    use caravanserai_daemon::federation::client::EventRouter;
    use caravanserai_daemon::federation::transport::{BindOptions, Federation};

    let off = BindOptions { relay: false };
    let here = Federation::bind(Arc::new(Machine::from_seed([1; 32])), off)
        .await
        .unwrap();
    let home = Federation::bind(Arc::new(Machine::from_seed([2; 32])), off)
        .await
        .unwrap();
    let locator = format!("iroh:{}", home.key_id());
    let to = Recipient {
        board: BOARD,
        agent: AGENT,
        epoch: EPOCH,
        home: &locator,
    };
    let items = vec![item(1, "assign", Some("C"))];
    let w = wakes(to, &items).remove(0);
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());

    // Not set up for iroh: the wake fails before a session starts.
    let plain = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy.clone(),
        endpoint.clone(),
        TokenSource::None,
        fake_agent(log.clone(), true, true),
    );
    let err = plain.start(&w).await.err().unwrap();
    assert!(err.contains("reached over iroh"), "{err}");

    // Set up for it: the daemon answers the session's MCP `initialize`
    // itself, so the session connects with no token and no HTTPS home.
    let slot = FederationSlot::ready(Federated {
        federation: here,
        events: Arc::new(EventRouter::new()),
        poll: Duration::from_secs(60),
    });
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        TokenSource::None,
        fake_agent(log.clone(), true, true),
    )
    .over_iroh(slot, "ed25519:unused".into());
    adapter.start(&w).await.unwrap().await;
    assert_eq!(adapter.sessions(), 1);
    assert_eq!(log.prompts.lock().unwrap().len(), 1);
    assert!(
        board.requests.lock().unwrap().is_empty(),
        "nothing went over HTTPS"
    );
    home.close().await;
}
