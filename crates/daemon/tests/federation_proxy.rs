//! A proxy set in the environment never sees a call to the Bun host's
//! federation endpoint. Alone in its own test binary, because it sets the
//! process's environment.

use std::io::Read;
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

use caravanserai_daemon::federation::home::HostClient;

#[test]
fn a_call_to_the_host_does_not_go_to_the_environments_proxy() {
    let (tx, rx) = mpsc::channel();
    let listen = |name: &'static str| {
        let tx = tx.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let _ = conn.read(&mut [0u8; 4096]);
            let _ = tx.send(name);
        });
        url
    };
    let (proxy, host) = (listen("proxy"), listen("host"));
    for name in ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] {
        // SAFETY: this binary has one test, and no other thread reads the
        // environment before the client is built.
        unsafe { std::env::set_var(name, &proxy) };
    }
    let secret = std::env::temp_dir().join(format!("cv-fed-proxy-{}", ulid::Ulid::new()));
    std::fs::write(&secret, "s".repeat(64)).unwrap();
    let client = HostClient::new(&host, secret.clone()).unwrap();
    let answer = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(client.call(&serde_json::json!({"op": "home"})));
    assert!(answer.is_err(), "nobody answered");
    let who = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(who, "host");
    std::fs::remove_file(&secret).unwrap();
}
