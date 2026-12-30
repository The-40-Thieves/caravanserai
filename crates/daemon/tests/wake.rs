//! The wake subscription against an in-process partyline server.

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::Ticket;
use caravanserai_daemon::api::{ApiError, BoardApi, InboxItem, Refusal};
use caravanserai_daemon::config::{AgentConfig, BoardConfig, TokenSource};
use caravanserai_daemon::daemon::{ApiFactory, BoardEnd, Daemon};
use caravanserai_daemon::store::Store;
use caravanserai_daemon::sync::{DispatchError, Dispatcher, Recipient};
use caravanserai_daemon::{BoxFut, Endpoint};
use common::{
    B, EPOCH, FakeBoard, FakeFactory, FakeFetcher, Recorder, board_key, home_record, item,
};
use futures::SinkExt;
use partyline_client::{ClientConfig, Cursor};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

const AGENT: &str = "codex@cave";

/// One accepted socket and what its upgrade request carried.
struct Conn {
    path: String,
    query: String,
    auth: Option<String>,
    ws: WebSocketStream<TcpStream>,
}

impl Conn {
    fn param(&self, name: &str) -> Option<String> {
        self.query.split('&').find_map(|p| {
            let (k, v) = p.split_once('=')?;
            (k == name).then(|| v.to_owned())
        })
    }

    async fn send(&mut self, text: String) {
        self.ws.send(Message::text(text)).await.unwrap();
    }

    async fn hello(&mut self, head: &str) {
        self.send(format!(
            r#"{{"t":"hello","v":1,"mode":"log","head":"{head}"}}"#
        ))
        .await;
    }

    async fn event(&mut self, seq: u64, dseq: i64) {
        let event = format!(
            r#"{{"v":1,"board":"{B}","recipient":"{AGENT}","epoch":"{EPOCH}","dseq":{dseq},"seq":{},"kind":"assign","card":"THE-1"}}"#,
            dseq + 100
        );
        self.send(format!(r#"{{"t":"event","seq":{seq},"event":{event}}}"#))
            .await;
    }

    async fn close(mut self, code: u16) {
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: "test".into(),
        };
        let _ = self.ws.close(Some(frame)).await;
    }
}

/// What an upgrade request carried: path, query, Authorization.
type Seen = Arc<Mutex<Option<(String, String, Option<String>)>>>;

/// A partyline server on a free port. Each accepted socket comes out of the
/// returned channel.
async fn server() -> (u16, mpsc::UnboundedReceiver<Conn>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let tx = tx.clone();
            tokio::spawn(async move {
                let seen: Seen = Arc::default();
                let s = seen.clone();
                let callback =
                    move |req: &Request, resp: Response| -> Result<Response, ErrorResponse> {
                        let auth = req
                            .headers()
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        let path = req.uri().path().to_owned();
                        let query = req.uri().query().unwrap_or("").to_owned();
                        *s.lock().unwrap() = Some((path, query, auth));
                        Ok(resp)
                    };
                if let Ok(ws) = tokio_tungstenite::accept_hdr_async(stream, callback).await {
                    let (path, query, auth) = seen.lock().unwrap().take().unwrap();
                    let _ = tx.send(Conn {
                        path,
                        query,
                        auth,
                        ws,
                    });
                }
            });
        }
    });
    (port, rx)
}

/// Longer than a busy machine takes to do what a test waits for.
const LONG: Duration = Duration::from_secs(30);

async fn next(rx: &mut mpsc::UnboundedReceiver<Conn>) -> Conn {
    tokio::time::timeout(LONG, rx.recv())
        .await
        .expect("no connection in time")
        .unwrap()
}

/// Greet each connection and keep it open. For a board that stops by itself:
/// it may do so before its wake stream opens, or while it opens.
fn keep_open(mut conns: mpsc::UnboundedReceiver<Conn>) {
    tokio::spawn(async move {
        let mut open = Vec::new();
        while let Some(mut conn) = conns.recv().await {
            let hello = r#"{"t":"hello","v":1,"mode":"log","head":"7.0"}"#;
            let _ = conn.ws.send(Message::text(hello)).await;
            open.push(conn);
        }
    });
}

/// Wait until `f` holds, for about 30 s.
async fn eventually(what: &str, f: impl Fn() -> bool) {
    for _ in 0..1_500 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("timed out waiting for {what}");
}

fn home(port: u16) -> String {
    format!("https://127.0.0.1:{port}/boards/{B}")
}

struct Rig {
    store: Store,
    board: Arc<FakeBoard>,
    factory: Arc<FakeFactory>,
    fetcher: Arc<FakeFetcher>,
    recorder: Arc<Recorder>,
    token: PathBuf,
    shutdown: watch::Sender<bool>,
    run: tokio::task::JoinHandle<BoardEnd>,
}

fn start(ticket_home: String, key: &str) -> Rig {
    start_with(ticket_home, key, Duration::from_millis(100))
}

/// A rig whose follow-up reads wait `follow_up` at first.
fn start_with(ticket_home: String, key: &str, follow_up: Duration) -> Rig {
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", Some("THE-1"))]);
    start_on(ticket_home, key, follow_up, board)
}

/// A rig on `board`, set up before the daemon starts reading it.
fn start_on(ticket_home: String, key: &str, follow_up: Duration, board: Arc<FakeBoard>) -> Rig {
    start_to(ticket_home, key, follow_up, board, None)
}

/// A rig that hands deliveries to `dispatcher`, or records them.
fn start_to(
    ticket_home: String,
    key: &str,
    follow_up: Duration,
    board: Arc<FakeBoard>,
    dispatcher: Option<Arc<dyn Dispatcher>>,
) -> Rig {
    let dir = common::temp_dir("wake");
    let token = dir.join("token");
    common::write_token(&token, "secret-token\n");
    let store = Store::open(&dir.join("daemon.sqlite")).unwrap();
    let factory = FakeFactory::new(board.clone());
    let fetcher = Arc::new(FakeFetcher::default());
    let recorder = Arc::new(Recorder::default());
    let daemon = Daemon {
        store: store.clone(),
        fetcher: fetcher.clone(),
        apis: factory.clone(),
        dispatcher: dispatcher.unwrap_or_else(|| recorder.clone()),
        // A home locator is always https; the test server is plain.
        endpoint: Endpoint::new(|home| home.replacen("https://", "http://", 1)),
        partyline: ClientConfig {
            backoff_base: Duration::from_millis(20),
            backoff_cap: Duration::from_millis(100),
            ..ClientConfig::default()
        },
        restart_delay: Duration::from_millis(50),
        follow_up,
        remind_every: Duration::from_secs(3600),
        federation: Default::default(),
    };
    let config = BoardConfig {
        ticket: Ticket {
            board: B.into(),
            key: key.into(),
            home: ticket_home,
        },
        agents: vec![AgentConfig {
            id: AGENT.into(),
            token: TokenSource::File(token.clone()),
            wake: Default::default(),
        }],
        dial: None,
    };
    let (shutdown, rx) = watch::channel(false);
    let run = tokio::spawn(daemon.run_board(config, rx));
    Rig {
        store,
        board,
        factory,
        fetcher,
        recorder,
        token,
        shutdown,
        run,
    }
}

impl Rig {
    fn cursor(&self, home: &str) -> Option<Cursor> {
        self.store.cursor(B, AGENT, home).unwrap()
    }

    async fn stop(self) -> BoardEnd {
        self.shutdown.send(true).unwrap();
        tokio::time::timeout(LONG, self.run)
            .await
            .expect("the board did not stop")
            .unwrap()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn events_sync_resume_and_follow_a_move() {
    let (k, key) = board_key(7);
    let (port1, mut first) = server().await;
    let (port2, mut second) = server().await;
    let (home1, home2) = (home(port1), home(port2));
    let rig = start(home1.clone(), &key);

    // First connect: bearer token, v=1, no cursor.
    let mut conn = next(&mut first).await;
    assert_eq!(conn.auth.as_deref(), Some("Bearer secret-token"));
    assert_eq!(
        conn.path,
        format!("/boards/{B}/partyline/wake/codex%40cave")
    );
    assert_eq!(conn.param("v").as_deref(), Some("1"));
    assert_eq!(conn.param("cursor"), None);
    assert_eq!(conn.param("token"), None);

    // The subscription syncs once when it starts.
    eventually("the first sync", || rig.recorder.dseqs() == [1]).await;

    conn.hello("7.0").await;
    rig.board.set_page(
        EPOCH,
        vec![
            item(1, "assign", Some("THE-1")),
            item(2, "assign", Some("THE-2")),
        ],
    );
    conn.event(1, 2).await;
    eventually("the event's sync", || rig.recorder.dseqs() == [1, 2]).await;
    eventually("the cursor 7.1", || {
        rig.cursor(&home1) == Some(Cursor::new(7, 1))
    })
    .await;

    // A server error: the client reconnects and resumes from its cursor.
    conn.close(1011).await;
    let mut conn = next(&mut first).await;
    assert_eq!(conn.param("cursor").as_deref(), Some("7.1"));
    conn.hello("7.1").await;
    rig.board.set_page(
        EPOCH,
        vec![
            item(1, "assign", Some("THE-1")),
            item(2, "assign", Some("THE-2")),
            item(3, "card.transition", Some("THE-1")),
        ],
    );
    conn.event(2, 3).await;
    eventually("the second event's sync", || {
        rig.recorder.dseqs() == [1, 2, 3]
    })
    .await;
    eventually("the cursor 7.2", || {
        rig.cursor(&home1) == Some(Cursor::new(7, 2))
    })
    .await;
    assert_eq!(rig.board.acks.load(std::sync::atomic::Ordering::SeqCst), 0);

    // The board moves: the old home closes with 4403 and serves a record
    // naming the new home.
    rig.fetcher
        .serve(&home1, Ok(home_record(&k, &key, &home2, 5)));
    conn.close(4403).await;

    // The daemon follows it, fresh: a new host has a new partyline log.
    let conn = next(&mut second).await;
    assert_eq!(conn.auth.as_deref(), Some("Bearer secret-token"));
    assert_eq!(conn.param("cursor"), None);
    assert_eq!(rig.fetcher.fetched(), std::slice::from_ref(&home1));
    assert_eq!(rig.store.learned_home(B).unwrap().unwrap().home, home2);
    eventually("an MCP client for the new home", || {
        rig.factory.homes.lock().unwrap().contains(&home2)
    })
    .await;

    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

/// Another command on this machine (a claim, a pre-push check) can follow a
/// move first and store the new home. The refresh then finds nothing new, but
/// the home it names is not the one being served.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_move_another_process_stored_first_is_followed() {
    let (k, key) = board_key(7);
    // Whether the new home's record can be fetched or not.
    for reachable in [true, false] {
        let (port1, mut first) = server().await;
        let (port2, mut second) = server().await;
        let (home1, home2) = (home(port1), home(port2));
        let rig = start(home1.clone(), &key);
        let conn = next(&mut first).await;

        let text = home_record(&k, &key, &home2, 5);
        let record = caravanserai_core::verify_home_record(&text, &key, B).unwrap();
        rig.store.set_learned_home(&record, 1000).unwrap();
        if reachable {
            rig.fetcher.serve(&home2, Ok(text));
        }
        conn.close(4403).await;

        let conn = next(&mut second).await;
        assert_eq!(conn.param("cursor"), None);
        assert_eq!(rig.fetcher.fetched(), [home2], "reachable: {reachable}");
        assert_eq!(rig.stop().await, BoardEnd::Shutdown);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_token_is_read_again_and_a_reset_is_stored() {
    let (_, key) = board_key(7);
    let (port, mut conns) = server().await;
    let home1 = home(port);
    let rig = start(home1.clone(), &key);

    let mut conn = next(&mut conns).await;
    conn.hello("3.0").await;
    conn.event(1, 1).await;
    eventually("the cursor 3.1", || {
        rig.cursor(&home1) == Some(Cursor::new(3, 1))
    })
    .await;

    // The token is rotated and the board refuses the old one.
    std::fs::write(&rig.token, "rotated-token").unwrap();
    conn.close(4401).await;
    let mut conn = next(&mut conns).await;
    assert_eq!(conn.auth.as_deref(), Some("Bearer rotated-token"));
    assert_eq!(conn.param("cursor").as_deref(), Some("3.1"));

    // The server lost the log: Reset to its head. The daemon stores it and
    // reads the inbox.
    let before = rig.board.inbox_calls();
    conn.hello("9.4").await;
    conn.send(r#"{"t":"reset","head":"9.4"}"#.to_owned()).await;
    eventually("the reset cursor", || {
        rig.cursor(&home1) == Some(Cursor::new(9, 4))
    })
    .await;
    eventually("a sync after the reset", || {
        rig.board.inbox_calls() > before
    })
    .await;

    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

/// An open stream closes and the token cannot be read for the next one. No
/// wake event comes then to start an inbox read, whose failure would show, so
/// the wake stream says it itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_token_that_cannot_be_read_is_reported_once_and_then_used() {
    if !common::in_child(
        "a_token_that_cannot_be_read_is_reported_once_and_then_used",
        |_| {},
    ) {
        return;
    }
    let log = common::Log::keep();
    let reports = |level: &str| -> Vec<String> {
        log.text()
            .lines()
            .filter(|l| l.contains(level) && l.contains("cannot read this agent's token"))
            .map(str::to_owned)
            .collect()
    };
    let (_, key) = board_key(7);
    let (port, mut conns) = server().await;
    let rig = start(home(port), &key);
    let mut conn = next(&mut conns).await;
    conn.hello("3.0").await;

    std::fs::remove_file(&rig.token).unwrap();
    conn.close(4401).await;
    // One error, however many connects fail after it.
    eventually("ten more tries", || reports("DEBUG").len() >= 10).await;
    let errors = reports("ERROR");
    assert_eq!(errors.len(), 1, "{errors:?}");
    for part in [B, AGENT, "cannot read token file"] {
        assert!(errors[0].contains(part), "{part}: {errors:?}");
    }

    common::write_token(&rig.token, "second-token");
    let mut conn = next(&mut conns).await;
    assert_eq!(conn.auth.as_deref(), Some("Bearer second-token"));
    conn.hello("3.0").await;
    eventually("the second stream to open", || {
        log.text().matches("wake stream open").count() == 2
    })
    .await;

    // The next time counts as new, although the connection only drops: no
    // connect failed in between, and the home refused nothing.
    std::fs::remove_file(&rig.token).unwrap();
    drop(conn);
    eventually("a second error", || reports("ERROR").len() == 2).await;
    common::write_token(&rig.token, "third-token");
    let mut conn = next(&mut conns).await;
    assert_eq!(conn.auth.as_deref(), Some("Bearer third-token"));

    // A stream that ends while the token is good is no such failure.
    drop(conn);
    conn = next(&mut conns).await;
    assert_eq!(reports("ERROR").len(), 2);

    // Nor does a file that others can open stop the daemon: the token is used
    // again once the file is private. Root's own files are used either way.
    #[cfg(unix)]
    if !nix::unistd::geteuid().is_root() {
        conn.hello("3.0").await;
        common::set_mode(&rig.token, 0o644);
        conn.close(4401).await;
        eventually("an error with the fix", || {
            reports("ERROR").len() == 3 && reports("ERROR")[2].contains("chmod 600 ")
        })
        .await;
        common::set_mode(&rig.token, 0o600);
        conn = next(&mut conns).await;
        assert_eq!(conn.auth.as_deref(), Some("Bearer third-token"));
    }
    drop(conn);
    let text = log.text();
    for token in ["secret-token", "second-token", "third-token"] {
        assert!(!text.contains(token), "{text}");
    }
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_4403_without_a_move_is_retried_after_a_wait() {
    let (k, key) = board_key(7);
    let (port, mut conns) = server().await;
    let home1 = home(port);
    let rig = start(home1.clone(), &key);
    rig.fetcher
        .serve(&home1, Ok(home_record(&k, &key, &home1, 1)));

    // A 4403 may be passing (a board not open yet, a move under way), so
    // the subscription checks the home and then reconnects to the same one.
    let conn = next(&mut conns).await;
    // Timed from before the close is sent: the daemon's delay starts when
    // it reads the close, before this side's close handshake completes.
    let closed = std::time::Instant::now();
    conn.close(4403).await;
    let again = next(&mut conns).await;
    // Not at once: after restart_delay (50 ms in this rig).
    assert!(
        closed.elapsed() >= Duration::from_millis(50),
        "reconnected after {:?}",
        closed.elapsed()
    );
    // Another task checks, so it may come later than the new connection.
    eventually("the home check", || !rig.fetcher.fetched().is_empty()).await;
    assert_eq!(rig.fetcher.fetched(), [home1]);
    drop(again);
    assert!(!rig.run.is_finished(), "the board must keep serving");
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_inbox_is_read_again_once_the_stream_opens() {
    let (_, key) = board_key(7);
    let (port, mut conns) = server().await;
    let rig = start_with(home(port), &key, Duration::from_secs(3600));

    let mut conn = next(&mut conns).await;
    eventually("the first sync", || rig.recorder.dseqs() == [1]).await;

    // A delivery lands after the first read but before the hello. A fresh
    // subscription gets no backlog, so only a read on open finds it.
    rig.board.set_page(
        EPOCH,
        vec![
            item(1, "assign", Some("THE-1")),
            item(2, "assign", Some("THE-2")),
        ],
    );
    conn.hello("7.0").await;
    eventually("a sync on open", || rig.recorder.dseqs() == [1, 2]).await;
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_forged_receipt_stops_the_board() {
    let (_, key) = board_key(7);
    let (port, conns) = server().await;
    let mut forged = item(1, "assign", Some("THE-1"));
    forged.receipt = common::sign_receipt(
        &board_key(8).0,
        &common::receipt_body(102, &forged.envelope, &common::other_prev()),
    );
    let board = FakeBoard::with_page(EPOCH, vec![forged]);
    let rig = start_on(home(port), &key, Duration::from_millis(100), board);
    keep_open(conns);
    // No shutdown: the board stops by itself, naming the check.
    let end = tokio::time::timeout(LONG, rig.run)
        .await
        .expect("the board did not stop")
        .unwrap();
    match end {
        BoardEnd::BadReceipt(why) => assert!(why.contains("signature"), "{why}"),
        other => panic!("{other:?}"),
    }
    assert!(rig.recorder.dseqs().is_empty(), "nothing was dispatched");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_inbox_that_holds_deliveries_is_read_again_without_a_wake() {
    let (_, key) = board_key(7);
    let (port, mut conns) = server().await;
    let rig = start(home(port), &key);

    // No hello and no event: only the follow-up timer reads again.
    let _conn = next(&mut conns).await;
    eventually("the first sync", || rig.recorder.dseqs() == [1]).await;

    // The agent acks the first page (which emits no wake event) and the
    // board now serves what was hidden past it.
    rig.board
        .set_page(EPOCH, vec![item(2, "assign", Some("THE-2"))]);
    eventually("a follow-up read", || rig.recorder.dseqs() == [1, 2]).await;
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_moved_inbox_read_is_retried_when_the_home_is_unchanged() {
    let (k, key) = board_key(7);
    let (port, mut conns) = server().await;
    let home1 = home(port);
    // The first read is refused as moved, set before the daemon starts so
    // its first sync meets it, but the newest home record still names this
    // home.
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", Some("THE-1"))]);
    *board.inbox_error.lock().unwrap() = Some(ApiError::Refused(Refusal {
        code: "moved".into(),
        message: "moved".into(),
        details: None,
    }));
    let rig = start_on(home1.clone(), &key, Duration::from_secs(3600), board);
    rig.fetcher
        .serve(&home1, Ok(home_record(&k, &key, &home1, 1)));
    let _conn = next(&mut conns).await;
    eventually("a home check", || !rig.fetcher.fetched().is_empty()).await;
    assert!(rig.recorder.dseqs().is_empty());

    // The refusal passes: the read is retried with no wake event.
    *rig.board.inbox_error.lock().unwrap() = None;
    eventually("a retried read", || rig.recorder.dseqs() == [1]).await;
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn events_replayed_on_reconnect_are_synced_once() {
    let (_, key) = board_key(7);
    let (port, mut conns) = server().await;
    let home1 = home(port);
    let rig = start_with(home1.clone(), &key, Duration::from_secs(3600));

    let mut conn = next(&mut conns).await;
    conn.hello("7.0").await;
    conn.event(1, 1).await;
    eventually("the cursor 7.1", || {
        rig.cursor(&home1) == Some(Cursor::new(7, 1))
    })
    .await;
    conn.close(1011).await;

    // Two deliveries land while the socket is down. The server replays the
    // one past the cursor, then sends the next one live.
    rig.board.set_page(
        EPOCH,
        vec![
            item(1, "assign", Some("THE-1")),
            item(2, "assign", Some("THE-2")),
            item(3, "assign", Some("THE-3")),
        ],
    );
    let mut conn = next(&mut conns).await;
    assert_eq!(conn.param("cursor").as_deref(), Some("7.1"));
    conn.hello("7.2").await;
    conn.event(2, 2).await;
    conn.event(3, 3).await;
    eventually("the cursor 7.3", || {
        rig.cursor(&home1) == Some(Cursor::new(7, 3))
    })
    .await;
    eventually("both deliveries", || rig.recorder.dseqs() == [1, 2, 3]).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        rig.recorder.dseqs(),
        [1, 2, 3],
        "each delivery exactly once"
    );
    assert_eq!(rig.stop().await, BoardEnd::Shutdown);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_fork_found_after_a_move_ends_the_board() {
    let (k, key) = board_key(7);
    let (port1, mut first) = server().await;
    let (port2, mut second) = server().await;
    let (home1, home2) = (home(port1), home(port2));
    let home3 = format!("https://c.example/boards/{B}");
    let rig = start(home1.clone(), &key);
    rig.fetcher
        .serve(&home1, Ok(home_record(&k, &key, &home2, 5)));
    // The new home names a third one with the same since: a fork.
    rig.fetcher
        .serve(&home2, Ok(home_record(&k, &key, &home3, 5)));

    next(&mut first).await.close(4403).await;
    next(&mut second).await.close(4403).await;
    let end = tokio::time::timeout(LONG, rig.run)
        .await
        .expect("the board did not stop")
        .unwrap();
    assert_eq!(end, BoardEnd::Fork);
    // Neither side of the fork replaced the learned home.
    assert_eq!(rig.store.learned_home(B).unwrap().unwrap().home, home2);
}

const B2: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";

/// One fake board per board ID. A board with none here panics when it is
/// first called, standing in for any bug in the daemon.
struct Boards(HashMap<&'static str, Arc<FakeBoard>>);

impl ApiFactory for Boards {
    fn api(&self, _home: &str, board: &str, _agent: &AgentConfig) -> Arc<dyn BoardApi> {
        self.0.get(board).expect("a bug in the daemon").clone()
    }
}

/// A daemon serving two boards: a healthy one, `B`, and `B2`.
struct Pair {
    healthy: Arc<FakeBoard>,
    recorder: Arc<Recorder>,
    fetcher: Arc<FakeFetcher>,
    /// Each board's wake sockets.
    conns: [mpsc::UnboundedReceiver<Conn>; 2],
    homes: [String; 2],
    shutdown: watch::Sender<bool>,
    run: tokio::task::JoinHandle<Vec<(String, BoardEnd)>>,
}

impl Pair {
    async fn start(second: Option<Arc<FakeBoard>>, remind_every: Duration) -> Pair {
        Pair::start_at(second, remind_every, None).await
    }

    /// The same, where `B2`'s ticket names `ticket_home` if given.
    async fn start_at(
        second: Option<Arc<FakeBoard>>,
        remind_every: Duration,
        ticket_home: Option<String>,
    ) -> Pair {
        let (_, key) = board_key(7);
        let (port1, first) = server().await;
        let (port2, other) = server().await;
        let homes = [
            home(port1),
            ticket_home.unwrap_or_else(|| format!("https://127.0.0.1:{port2}/boards/{B2}")),
        ];
        let dir = common::temp_dir("wake-two");
        let token = dir.join("token");
        common::write_token(&token, "secret-token\n");
        let healthy = FakeBoard::with_page(EPOCH, vec![]);
        let mut boards = HashMap::from([(B, healthy.clone())]);
        boards.extend(second.map(|b| (B2, b)));
        let recorder = Arc::new(Recorder::default());
        let fetcher = Arc::new(FakeFetcher::default());
        let daemon = Daemon {
            store: Store::open(&dir.join("daemon.sqlite")).unwrap(),
            fetcher: fetcher.clone(),
            apis: Arc::new(Boards(boards)),
            dispatcher: recorder.clone(),
            endpoint: Endpoint::new(|home| home.replacen("https://", "http://", 1)),
            partyline: ClientConfig::default(),
            restart_delay: Duration::from_millis(50),
            follow_up: Duration::from_secs(3600),
            remind_every,
            federation: Default::default(),
        };
        let configs = [(B, &homes[0]), (B2, &homes[1])].map(|(id, home)| BoardConfig {
            ticket: Ticket {
                board: id.into(),
                key: key.clone(),
                home: home.clone(),
            },
            agents: vec![AgentConfig {
                id: AGENT.into(),
                token: TokenSource::File(token.clone()),
                wake: Default::default(),
            }],
            dial: None,
        });
        let (shutdown, rx) = watch::channel(false);
        let run = tokio::spawn(async move { daemon.run(configs.to_vec(), rx).await });
        Pair {
            healthy,
            recorder,
            fetcher,
            conns: [first, other],
            homes,
            shutdown,
            run,
        }
    }

    /// Check that `B` still hands on a delivery that arrives only now, then
    /// shut down and return how `B2` ended.
    async fn outlived(mut self) -> BoardEnd {
        let mut conn = next(&mut self.conns[0]).await;
        conn.hello("7.0").await;
        self.healthy
            .set_page(EPOCH, vec![item(1, "assign", Some("THE-1"))]);
        conn.event(1, 1).await;
        eventually("the healthy board's delivery", || {
            self.recorder.dseqs() == [1]
        })
        .await;
        assert!(!self.run.is_finished());
        self.shutdown.send(true).unwrap();
        self.ended().await
    }

    /// Wait for the daemon to end; `B` was shut down. How `B2` ended.
    async fn ended(self) -> BoardEnd {
        let ends = tokio::time::timeout(LONG, self.run)
            .await
            .expect("the daemon kept running")
            .unwrap();
        let mut ends: HashMap<_, _> = ends.into_iter().collect();
        assert_eq!(ends.remove(B), Some(BoardEnd::Shutdown));
        ends.remove(B2).unwrap()
    }
}

const HOUR: Duration = Duration::from_secs(3600);

/// `B2`'s inbox: a delivery of the other board, receipt and all.
fn bad_page() -> Arc<FakeBoard> {
    FakeBoard::with_page(EPOCH, vec![item(1, "assign", None)])
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_board_whose_receipts_fail_a_check_stops_alone() {
    let bad = bad_page();
    let pair = Pair::start(Some(bad.clone()), HOUR).await;
    eventually("the bad read", || bad.inbox_calls() == 1).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    match pair.outlived().await {
        BoardEnd::BadReceipt(why) => assert!(why.contains("signature"), "{why}"),
        other => panic!("{other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_board_its_home_closes_for_good_stops_alone() {
    let empty = FakeBoard::with_page(EPOCH, vec![]);
    let mut pair = Pair::start(Some(empty), HOUR).await;
    next(&mut pair.conns[1]).await.close(4400).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    match pair.outlived().await {
        BoardEnd::Closed(why) => assert!(why.contains("4400"), "{why}"),
        other => panic!("{other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_board_with_two_homes_stops_alone() {
    let (k, key) = board_key(7);
    let record = |host: &str| {
        let home = format!("https://{host}/boards/{B2}");
        common::home_record_of(&k, &key, B2, &home, 5)
    };
    let empty = FakeBoard::with_page(EPOCH, vec![]);
    let mut pair = Pair::start(Some(empty), HOUR).await;
    // The board moves to where a second server stands in for its new home,
    // which names a third one with the same since.
    let (port, mut moved) = server().await;
    let to = format!("127.0.0.1:{port}");
    pair.fetcher.serve(&pair.homes[1], Ok(record(&to)));
    pair.fetcher.serve(
        &format!("https://{to}/boards/{B2}"),
        Ok(record("c.example")),
    );
    next(&mut pair.conns[1]).await.close(4403).await;
    next(&mut moved).await.close(4403).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(pair.outlived().await, BoardEnd::Fork);
}

/// The locator of a machine. The rigs here have no iroh endpoint to reach it
/// with, and cannot start one.
fn iroh_home() -> String {
    let machine = caravanserai_core::federation::MachineKey::from_seed(&[9; 32]);
    format!("iroh:{}", machine.key_id())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_board_that_moves_where_the_machine_cannot_reach_stops_alone() {
    let (k, key) = board_key(7);
    let empty = FakeBoard::with_page(EPOCH, vec![]);
    let mut pair = Pair::start(Some(empty), HOUR).await;
    let moved = common::home_record_of(&k, &key, B2, &iroh_home(), 5);
    pair.fetcher.serve(&pair.homes[1], Ok(moved));
    next(&mut pair.conns[1]).await.close(4403).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(pair.outlived().await, BoardEnd::OutOfReach(iroh_home()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_ticket_that_names_a_home_the_machine_cannot_reach_stops_every_board() {
    // The operator wrote it, so the daemon does not run on without it.
    let empty = FakeBoard::with_page(EPOCH, vec![]);
    let pair = Pair::start_at(Some(empty), HOUR, Some(iroh_home())).await;
    assert_eq!(pair.ended().await, BoardEnd::Unsupported(iroh_home()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failure_in_the_daemon_stops_every_board() {
    // Nothing is told to shut down: the second board's end does it.
    let pair = Pair::start(None, HOUR).await;
    assert_eq!(pair.ended().await, BoardEnd::Stopped);
}

/// A dispatcher that panics, standing in for any bug in a sync.
struct Panics;

impl Dispatcher for Panics {
    fn deliver<'a>(
        &'a self,
        _: Recipient<'a>,
        _: &'a [InboxItem],
    ) -> BoxFut<'a, Result<(), DispatchError>> {
        Box::pin(async { panic!("a bug in the dispatcher") })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_agent_whose_reader_dies_stops_its_board() {
    let (_, key) = board_key(7);
    let (port, conns) = server().await;
    let board = FakeBoard::with_page(EPOCH, vec![item(1, "assign", Some("THE-1"))]);
    let rig = start_to(home(port), &key, HOUR, board, Some(Arc::new(Panics)));
    // The wake stream itself is fine, and stays open.
    keep_open(conns);
    let end = tokio::time::timeout(LONG, rig.run)
        .await
        .expect("the board should stop when its only reader dies")
        .unwrap();
    assert_eq!(end, BoardEnd::Stopped);
}

/// Collects log lines.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn a_board_that_stopped_alone_is_logged_again_and_again() {
    let log = Log::default();
    let writer = log.clone();
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let pair = Pair::start(Some(bad_page()), Duration::from_millis(100)).await;
    let reminders = || {
        let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        text.lines()
            .filter(|l| l.contains("ERROR") && l.contains("still stopped"))
            .filter(|l| l.contains(B2) && l.contains("signature") && !l.contains(B))
            .count()
    };
    eventually("three reminders", || reminders() >= 3).await;
    assert!(matches!(pair.outlived().await, BoardEnd::BadReceipt(_)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_daemon_ends_when_no_board_is_left() {
    let mut pair = Pair::start(Some(bad_page()), HOUR).await;
    next(&mut pair.conns[0]).await.close(4400).await;
    let mut ends = tokio::time::timeout(LONG, pair.run)
        .await
        .expect("the daemon kept running")
        .unwrap();
    ends.sort_by(|a, b| a.0.cmp(&b.0));
    assert!(
        matches!(
            &ends[..],
            [(b, BoardEnd::Closed(_)), (b2, BoardEnd::BadReceipt(_))] if b == B && b2 == B2
        ),
        "{ends:?}"
    );
}
