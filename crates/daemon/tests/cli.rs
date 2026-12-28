//! The daemon's one-shot commands, run as an operator runs them.

mod common;

use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use bytes::Bytes;
use caravanserai_core::verify_home_record;
use caravanserai_daemon::receipts;
use caravanserai_daemon::store::Store;
use common::{B, EPOCH, board_key, envelope, home_record, other_prev, receipt, test_key};
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::net::TcpListener;

const AGENT: &str = "codex@cave";

/// The arguments of a claim on board `B`.
const CLAIM: [&str; 11] = [
    "claim",
    "--board",
    B,
    "--agent",
    AGENT,
    "--card",
    "THE-1",
    "--generation",
    "1",
    "--session",
    "s",
];

/// A directory with a config for each board, ID, host and where to dial it.
fn setup(name: &str, boards: &[(&str, &str, &String)]) -> PathBuf {
    let dir = common::temp_dir(name);
    let mut config = "state = \"state/daemon.sqlite\"\n".to_owned();
    for (board, host, origin) in boards {
        config += &format!(
            "[[boards]]\n\
             ticket = \"caravanserai:1/{board}?key={}&home=https://{host}/boards/{board}\"\n\
             dial = \"{origin}\"\n\
             [[boards.agents]]\nid = \"{AGENT}\"\ntoken_file = \"token\"\n",
            test_key()
        );
    }
    std::fs::write(dir.join("daemon.toml"), config).unwrap();
    common::write_token(&dir.join("token"), "t");
    dir
}

fn state(dir: &Path) -> PathBuf {
    dir.join("state").join("daemon.sqlite")
}

/// Run the daemon's binary in `dir`: whether it succeeded, stdout and stderr.
async fn daemon(dir: &Path, args: &[&str]) -> (bool, String, String) {
    let out = tokio::process::Command::new(env!("CARGO_BIN_EXE_caravanserai-daemon"))
        .current_dir(dir)
        .args(args)
        .args(["--config", "daemon.toml"])
        // The default, whatever the shell that runs the tests has set.
        .env_remove("RUST_LOG")
        .stdin(Stdio::null())
        .output()
        .await
        .unwrap();
    let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    (out.status.success(), text(&out.stdout), text(&out.stderr))
}

/// A free port, and its origin.
async fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}

/// A home that gives every request but the MCP handshake the status and body
/// `answer` makes from its body.
fn serve(listener: TcpListener, answer: impl Fn(&Value) -> (u16, Value) + Send + Sync + 'static) {
    let answer = Arc::new(answer);
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let answer = answer.clone();
            tokio::spawn(async move {
                let service = hyper::service::service_fn(move |r: Request<_>| {
                    let answer = answer.clone();
                    async move { Ok::<_, Infallible>(respond(r, answer.as_ref()).await) }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
}

async fn respond(
    r: Request<hyper::body::Incoming>,
    answer: &impl Fn(&Value) -> (u16, Value),
) -> Response<Full<Bytes>> {
    let body = r.into_body().collect().await.unwrap().to_bytes();
    let asked: Value = serde_json::from_slice(&body).unwrap_or_default();
    let (status, body) = match asked["method"].as_str() {
        Some("initialize") => {
            let result = json!({
                "protocolVersion": asked["params"]["protocolVersion"],
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "home", "version": "1" }
            });
            let answer = json!({ "jsonrpc": "2.0", "id": asked["id"], "result": result });
            (200, answer.to_string())
        }
        Some("notifications/initialized") => (202, String::new()),
        _ => {
            let (status, body) = answer(&asked);
            (status, body.to_string())
        }
    };
    let mut r = Response::new(Full::from(body));
    *r.status_mut() = StatusCode::from_u16(status).unwrap();
    r.headers_mut()
        .insert("content-type", "application/json".parse().unwrap());
    r
}

/// Another process on this machine can store a move while this one is being
/// refused by the old home. The command then goes on at the new one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_claim_follows_a_move_another_process_stored_first() {
    let (k, key) = board_key(7);
    let new = format!("https://b.example/boards/{B}");
    let (from, to) = (listen().await, listen().await);
    // A second board makes the config dial `b.example` too.
    let boards = [(B, "a.example", &from.1), (EPOCH, "b.example", &to.1)];
    let dir = setup("cli-moved", &boards);
    let store = Store::open(&state(&dir)).unwrap();
    let record = home_record(&k, &key, &new, 5);
    let learned = verify_home_record(&record, &key, B).unwrap();
    serve(from.0, move |_| {
        store.set_learned_home(&learned, 1000).unwrap();
        let moved = json!({ "error": "moved", "message": "moved", "details": { "home": new } });
        (409, moved)
    });
    serve(to.0, move |asked| {
        if asked["method"] != "tools/call" {
            return (200, serde_json::from_str(&record).unwrap());
        }
        let refusal = json!({ "error": "stale_generation", "message": "at the new home" });
        let result = json!({ "structuredContent": refusal, "isError": true,
            "content": [{ "type": "text", "text": refusal.to_string() }] });
        (
            200,
            json!({ "jsonrpc": "2.0", "id": asked["id"], "result": result }),
        )
    });

    let (ok, _, e) = daemon(&dir, &CLAIM).await;
    assert!(!ok && e.contains("at the new home"), "{e}");
}

#[cfg(unix)]
#[tokio::test]
async fn a_claim_with_a_token_file_open_to_others_says_how_to_close_it() {
    // Nobody listens there: the claim fails before it would matter.
    let nowhere = "http://127.0.0.1:9".to_owned();
    let dir = setup("cli-open-token", &[(B, "a.example", &nowhere)]);
    let token = dir.join("token");
    std::fs::write(&token, "made-up-token").unwrap();
    common::set_mode(&token, 0o644);
    let (ok, out, e) = daemon(&dir, &CLAIM).await;
    // Root's own files are used, with a warning.
    let said = if nix::unistd::geteuid().is_root() {
        "every user of this machine can open this token file"
    } else {
        "(mode 644)"
    };
    assert!(!ok && e.contains(said), "{e}");
    assert!(e.contains("chmod 600"), "{e}");
    assert!(!(out + &e).contains("made-up-token"), "{e}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_boards_receipts_are_forgotten_only_when_asked_for_plainly() {
    let dir = setup(
        "cli-forget",
        &[(B, "a.example", &"http://127.0.0.1:9".into())],
    );
    let forget = async |board: &str, more: &[&str]| {
        let args = [&["forget-receipts", "--board", board], more].concat();
        daemon(&dir, &args).await
    };
    let known = || {
        let store = Store::open(&state(&dir)).unwrap();
        store.receipts_known(B).unwrap()
    };
    // Nothing to forget: no receipt was ever seen.
    let (ok, _, e) = forget(B, &["--yes"]).await;
    assert!(!ok && e.contains("no receipts"), "{e}");

    let seen = receipts::own(
        &receipt(102, &envelope("message", None, "m-1"), &other_prev()).to_string(),
        B,
        &test_key(),
    )
    .unwrap();
    let store = Store::open(&state(&dir)).unwrap();
    store.check_own_receipt(B, &seen).unwrap().unwrap();
    // Another process, a running daemon say, has the state file open.
    let (ok, _, e) = forget(B, &["--yes"]).await;
    assert!(!ok && e.contains("stop the daemon"), "{e}");
    drop(store);
    // A board it knows nothing of, a mistyped one say.
    let (ok, _, e) = forget(EPOCH, &["--yes"]).await;
    assert!(!ok && e.contains("no receipts"), "{e}");
    // Not confirmed: it says what would be given up, and does nothing.
    let (ok, _, e) = forget(B, &[]).await;
    assert!(
        !ok && e.contains("--yes") && e.contains("two histories"),
        "{e}"
    );
    assert_eq!(known(), 1);

    let (ok, out, e) = forget(B, &["--yes"]).await;
    assert!(ok, "{e}");
    assert!(
        out.contains(&format!("forgot the receipts seen of board {B}: 1")),
        "{out}"
    );
    assert!(e.contains("two histories"), "{e}");
    assert_eq!(known(), 0);
}
