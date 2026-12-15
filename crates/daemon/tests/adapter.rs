//! Wake adapters (THE-1927): the router, one run per card, the command and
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
use caravanserai_daemon::adapter::acp::{AcpAdapter, Spawned, Spawner};
use caravanserai_daemon::adapter::command::CommandAdapter;
use caravanserai_daemon::adapter::proxy::McpProxy;
use caravanserai_daemon::adapter::{Adapter, Router, Run, Slots, Wake, wakes};
use caravanserai_daemon::config::{A2aWake, AcpWake, CommandWake, Permission, TokenSource};
use caravanserai_daemon::sync::{Dispatcher, Recipient};
use caravanserai_daemon::{BoxFut, Endpoint};
use common::item;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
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
    release: Arc<Notify>,
}

impl Adapter for Fake {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            if self.fail_on.lock().unwrap().as_ref() == Some(&wake.card) {
                return Err("cannot reach it".into());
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

async fn settle() {
    for _ in 0..20 {
        tokio::task::yield_now().await;
    }
    tokio::time::sleep(Duration::from_millis(20)).await;
}

#[tokio::test]
async fn a_wake_for_a_busy_card_waits_and_is_merged() {
    let fake = Arc::new(Fake::default());
    let slots = Slots::new(fake.clone());
    slots.wake(wake(&[1], Some("C"))).await.unwrap();
    slots.wake(wake(&[2], Some("C"))).await.unwrap();
    slots.wake(wake(&[2, 3], Some("C"))).await.unwrap();
    slots.wake(wake(&[4], Some("D"))).await.unwrap();
    assert_eq!(
        *fake.started.lock().unwrap(),
        [(Some("C".into()), vec![1]), (Some("D".into()), vec![4])]
    );
    assert_eq!(slots.busy(), 2);
    // C's run ends: the kept wakes start as one. (Let the runs reach their
    // wait first: notify_waiters wakes only futures already waiting.)
    settle().await;
    fake.release.notify_waiters();
    settle().await;
    assert_eq!(
        fake.started.lock().unwrap()[2],
        (Some("C".into()), vec![2, 3])
    );
    fake.release.notify_waiters();
    settle().await;
    assert_eq!(slots.busy(), 0);
}

#[tokio::test]
async fn the_router_reports_how_far_it_got_before_a_failure() {
    let fake = Arc::new(Fake::default());
    *fake.fail_on.lock().unwrap() = Some(Some("BAD".into()));
    let mut router = Router::new();
    router.route(BOARD, AGENT, Arc::new(Slots::new(fake.clone())));
    let items = [
        item(1, "assign", Some("OK")),
        item(2, "assign", Some("OK")),
        item(3, "assign", Some("BAD")),
        item(4, "assign", Some("OK")),
    ];
    let err = router.deliver(to(), &items).await.unwrap_err();
    assert_eq!(err.through, Some(2));
    assert_eq!(err.message, "cannot reach it");
    assert_eq!(fake.started.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_sync_keeps_the_items_handed_on_before_a_failure() {
    let fake = Arc::new(Fake::default());
    *fake.fail_on.lock().unwrap() = Some(Some("BAD".into()));
    let mut router = Router::new();
    router.route(BOARD, AGENT, Arc::new(Slots::new(fake.clone())));
    let store = caravanserai_daemon::store::Store::open_in_memory().unwrap();
    let board = common::FakeBoard::with_page(
        EPOCH,
        vec![
            item(1, "assign", Some("OK")),
            item(2, "assign", Some("BAD")),
        ],
    );
    let r =
        caravanserai_daemon::sync::sync(&store, board.as_ref(), &router, BOARD, AGENT, HOME).await;
    assert!(r.is_err());
    let d = store.dispatched(BOARD, AGENT).unwrap().unwrap();
    assert_eq!((d.epoch.as_str(), d.dseq), (EPOCH, 1));
}

#[tokio::test]
async fn the_command_adapter_passes_the_card_and_the_prompt() {
    let dir = std::env::temp_dir().join(format!("cvs-cmd-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    let out = dir.join("out.txt");
    let (program, args) = if cfg!(windows) {
        (
            "cmd".to_owned(),
            vec![
                "/C".to_owned(),
                // No quotes: Rust's argument quoting escapes them in a way
                // cmd does not read. The temp path has no spaces.
                format!(
                    "echo card=%CARAVANSERAI_CARD% extra=%EXTRA% secret=%USERNAME%> {} & more >> {}",
                    out.display(),
                    out.display()
                ),
            ],
        )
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
        env: vec![("EXTRA".into(), "yes".into())],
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
                        let mut r = Response::new(Full::new(Bytes::from(reply.to_string())));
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

fn token_file(value: &str) -> TokenSource {
    let path: PathBuf = std::env::temp_dir().join(format!("cvs-token-{}", ulid::Ulid::new()));
    std::fs::write(&path, value).unwrap();
    TokenSource::File(path)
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
    let adapter = A2aAdapter::new(A2aWake {
        url: format!("{url}/"),
        token: Some(token_file("hermes-secret")),
        timeout: Duration::from_secs(5),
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
        timeout: Duration::from_secs(5),
    })
    .unwrap();
    let err = failing.start(&wake(&[3], None)).await.err().unwrap();
    assert!(err.ends_with("A2A error -32001: busy"), "{err}");
}

/// What the fake ACP agent did.
#[derive(Default)]
struct AgentLog {
    spawns: AtomicUsize,
    prompts: Mutex<Vec<String>>,
    permission: Mutex<Vec<Value>>,
    mcp_headers: Mutex<Vec<String>>,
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
        connect_timeout: Duration::from_secs(2),
        idle_timeout: Duration::from_secs(60),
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
async fn an_acp_session_reaches_the_board_through_the_proxy_and_is_reused() {
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let log = Arc::new(AgentLog::default());
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy,
        endpoint,
        token_file("board-token-for-codex"),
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
    let adapter = AcpAdapter::with_spawner(
        acp_cfg(true),
        proxy.clone(),
        endpoint.clone(),
        token_file("t"),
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
        token_file("t"),
        fake_agent(log, true, false),
    );
    let err = no_http.start(&wake(&[1], Some("C"))).await.err().unwrap();
    assert!(err.contains("cannot take an HTTP MCP server"), "{err}");
}

#[tokio::test]
async fn the_proxy_refuses_unknown_secrets_and_revoked_sessions() {
    let (endpoint, board) = fake_board().await;
    let proxy = McpProxy::start().await.unwrap();
    let registration = proxy
        .register(format!("{}/mcp", endpoint.url(HOME)), token_file("t"))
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
