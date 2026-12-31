//! A proxy set in the environment never sees a loopback call. Alone in its
//! own test binary, because it sets the process's environment.

mod common;

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

use caravanserai_daemon::Endpoint;
use caravanserai_daemon::api::{BoardApi, RmcpBoardApi};
use caravanserai_daemon::config::TokenSource;
use caravanserai_daemon::home::{HomeFetcher, HttpFetcher};
use caravanserai_daemon::http::Clients;
use caravanserai_daemon::wake::BearerSocket;
use partyline_client::Transport;

/// Answer every connection with an empty 200 and report what it asked.
fn listen(name: &'static str, seen: mpsc::Sender<(&'static str, String)>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let mut conn = conn.unwrap();
            let mut buf = [0u8; 4096];
            let n = conn.read(&mut buf).unwrap_or(0);
            let _ = seen.send((name, String::from_utf8_lossy(&buf[..n]).into_owned()));
            let _ = conn
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        }
    });
    port
}

#[test]
fn a_loopback_call_does_not_go_to_the_environments_proxy() {
    let (tx, rx) = mpsc::channel();
    let proxy = format!("http://127.0.0.1:{}", listen("proxy", tx.clone()));
    let home = format!("http://127.0.0.1:{}/x", listen("home", tx));
    for name in [
        "HTTP_PROXY",
        "http_proxy",
        "HTTPS_PROXY",
        "https_proxy",
        "ALL_PROXY",
        "all_proxy",
    ] {
        // SAFETY: this binary has one test, and no other thread reads the
        // environment before the clients are built.
        unsafe { std::env::set_var(name, &proxy) };
    }
    let clients = Clients::new(|b| b.timeout(Duration::from_secs(30))).unwrap();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let status = rt
        .block_on(async {
            clients
                .for_url(&home)
                .get(&home)
                .bearer_auth("t")
                .send()
                .await
        })
        .unwrap()
        .status();
    assert_eq!(status, 200);
    let went_home = |what: &str| {
        let (who, request) = rx.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(who, "home", "{what}: {request}");
    };
    went_home("a client for the URL");

    // The home record, a board call and the wake socket, each through the
    // loopback origin a `dial` names. The answers are not theirs to read, so
    // every call fails; what counts is who was asked.
    let origin = home.trim_end_matches("/x").to_owned();
    let dial = Endpoint::new(move |home| home.replacen("https://b.example", &origin, 1));
    let locator = "https://b.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    let token = std::env::temp_dir().join(format!("caravanserai-proxy-{}", std::process::id()));
    common::write_token(&token, "t");
    let source = TokenSource::File(token.clone());
    rt.block_on(async {
        let fetcher = HttpFetcher::new(dial.clone()).unwrap();
        let _ = fetcher.fetch_record(locator, "", "").await;
        went_home("the home record");
        let api = RmcpBoardApi::new(&dial, locator, "", source.clone());
        assert!(api.inbox(None).await.is_err());
        went_home("a board call");
        let ws = dial.url(locator).replacen("http://", "ws://", 1);
        assert!(BearerSocket::new(source).connect(&ws).await.is_err());
        // The board call is tried twice.
        went_home("the second try of the board call, or the wake socket");
    });
    let only_home = || {
        while let Ok((who, request)) = rx.recv_timeout(Duration::from_millis(500)) {
            assert_eq!(who, "home", "{request}");
        }
    };
    only_home();

    // The same over https. The listener speaks no TLS, so these calls fail
    // too.
    let port = home.trim_end_matches("/x").rsplit(':').next().unwrap();
    rt.block_on(async {
        for host in ["127.0.0.1", "LOCALHOST"] {
            let url = format!("https://{host}:{port}/x");
            assert!(clients.for_url(&url).get(&url).send().await.is_err());
            went_home(&url);
        }
        // Nobody may listen on this address; only the proxy must not hear.
        for host in ["127.0.0.2", "[::1]"] {
            let url = format!("https://{host}:{port}/x");
            let _ = clients.for_url(&url).get(&url).send().await;
        }
        let origin = format!("https://127.0.0.1:{port}");
        let dial = Endpoint::new(move |home| home.replacen("https://b.example", &origin, 1));
        let fetcher = HttpFetcher::new(dial).unwrap();
        assert!(fetcher.fetch_record(locator, "", "").await.is_err());
        went_home("the home record over https");
    });
    only_home();
    let _ = std::fs::remove_file(token);

    // Any other https home still may use the proxy.
    let url = "https://b.example/x";
    let _ = rt.block_on(async { clients.for_url(url).get(url).send().await });
    let (who, request) = rx.recv_timeout(Duration::from_secs(30)).unwrap();
    assert_eq!(who, "proxy", "{request}");
    assert!(request.starts_with("CONNECT b.example:443"), "{request}");
}
