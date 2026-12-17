//! The wake subscription against an in-process partyline server.

mod common;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::Ticket;
use caravanserai_daemon::Endpoint;
use caravanserai_daemon::api::{ApiError, Refusal};
use caravanserai_daemon::config::{AgentConfig, BoardConfig, TokenSource};
use caravanserai_daemon::daemon::{BoardEnd, Daemon};
use caravanserai_daemon::store::Store;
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

async fn next(rx: &mut mpsc::UnboundedReceiver<Conn>) -> Conn {
    tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("no connection within 10 s")
        .unwrap()
}

/// Wait until `f` holds, for at most 10 s.
async fn eventually(what: &str, f: impl Fn() -> bool) {
    for _ in 0..500 {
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
    let dir = common::temp_dir("wake");
    let token = dir.join("token");
    std::fs::write(&token, "secret-token\n").unwrap();
    let store = Store::open(&dir.join("daemon.sqlite")).unwrap();
    let factory = FakeFactory::new(board.clone());
    let fetcher = Arc::new(FakeFetcher::default());
    let recorder = Arc::new(Recorder::default());
    let daemon = Daemon {
        store: store.clone(),
        fetcher: fetcher.clone(),
        apis: factory.clone(),
        dispatcher: recorder.clone(),
        // A home locator is always https; the test server is plain.
        endpoint: Endpoint::new(|home| home.replacen("https://", "http://", 1)),
        partyline: ClientConfig {
            backoff_base: Duration::from_millis(20),
            backoff_cap: Duration::from_millis(100),
            ..ClientConfig::default()
        },
        restart_delay: Duration::from_millis(50),
        follow_up,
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
        tokio::time::timeout(Duration::from_secs(10), self.run)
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
    let (port, mut conns) = server().await;
    let mut forged = item(1, "assign", Some("THE-1"));
    forged.receipt = common::sign_receipt(
        &board_key(8).0,
        &common::receipt_body(102, &forged.envelope, &common::other_prev()),
    );
    let board = FakeBoard::with_page(EPOCH, vec![forged]);
    let rig = start_on(home(port), &key, Duration::from_millis(100), board);
    let _conn = next(&mut conns).await;
    // No shutdown: the board stops by itself, naming the check.
    let end = tokio::time::timeout(Duration::from_secs(10), rig.run)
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
    let end = tokio::time::timeout(Duration::from_secs(10), rig.run)
        .await
        .expect("the board did not stop")
        .unwrap();
    assert_eq!(end, BoardEnd::Fork);
    // Neither side of the fork replaced the learned home.
    assert_eq!(rig.store.learned_home(B).unwrap().unwrap().home, home2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_board_that_stops_stops_the_daemon() {
    const B2: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
    let (_, key) = board_key(7);
    let (port1, mut first) = server().await;
    let (port2, mut second) = server().await;
    let dir = common::temp_dir("wake-two");
    let token = dir.join("token");
    std::fs::write(&token, "secret-token\n").unwrap();
    let board = FakeBoard::with_page(EPOCH, vec![]);
    let daemon = Daemon {
        store: Store::open(&dir.join("daemon.sqlite")).unwrap(),
        fetcher: Arc::new(FakeFetcher::default()),
        apis: FakeFactory::new(board),
        dispatcher: Arc::new(Recorder::default()),
        endpoint: Endpoint::new(|home| home.replacen("https://", "http://", 1)),
        partyline: ClientConfig::default(),
        restart_delay: Duration::from_millis(50),
        follow_up: Duration::from_secs(3600),
        federation: Default::default(),
    };
    let config = |id: &str, port: u16| BoardConfig {
        ticket: Ticket {
            board: id.into(),
            key: key.clone(),
            home: format!("https://127.0.0.1:{port}/boards/{id}"),
        },
        agents: vec![AgentConfig {
            id: AGENT.into(),
            token: TokenSource::File(token.clone()),
            wake: Default::default(),
        }],
        dial: None,
    };
    let (_shutdown, rx) = watch::channel(false);
    let boards = vec![config(B, port1), config(B2, port2)];
    let run = tokio::spawn(async move { daemon.run(boards, rx).await });
    let _healthy = next(&mut first).await;
    // The second board's only subscription is refused for good (4400).
    next(&mut second).await.close(4400).await;
    let mut ends = tokio::time::timeout(Duration::from_secs(10), run)
        .await
        .expect("the daemon kept running")
        .unwrap();
    ends.sort_by(|a, b| a.0.cmp(&b.0));
    let mut want = vec![
        (B.to_owned(), BoardEnd::Shutdown),
        (B2.to_owned(), BoardEnd::Stopped),
    ];
    want.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(ends, want);
}
