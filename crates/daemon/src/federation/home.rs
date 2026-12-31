//! The home side of federation: frames for boards this machine's Bun host
//! serves (spec/v1.md section 12.5).
//!
//! The daemon has checked the frame (checks 1 to 6). It hands the work to
//! the host's loopback federation endpoint (`@caravanserai/core/
//! federation-endpoint`). Each side proves to the other that it can read the
//! secret file they share, without sending the secret ([`link`]). The
//! host runs peer policy and the board half of check 7: a board it never
//! served comes back `wrong_board`, and the frame is dropped; a board that
//! moved comes back `moved`, which is the reply.
//!
//! **Wake events** (filling a gap in section 12.5, which names the `event`
//! frame but not who gets one). A machine whose query for an agent (any tool
//! but `home`) got a result is that agent's reader for the next ten minutes
//! ([`Readers`]); the client side asks again well within that.
//! The wake events the host emits go, as `event` frames, to the agent's
//! current readers, only the newest for an agent when several wait
//! ([`Outbox`]). A query peer policy refuses ends the machine's reading at
//! once, so a policy change stops events within ten minutes at most. Any
//! other refusal, that of a tool the host does not have included, neither
//! starts nor ends it. Events are hints: they carry no envelope, and a reader
//! acts on one only by querying the inbox, which peer policy checks again.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use caravanserai_core::federation::{Frame, FrameType, QueryTool};
use caravanserai_core::jcs;
use serde_json::{Value, json};

use super::outbox::{Event, Outbox};
use super::rate::{FRAMES_PER_SECOND, FrameRate};
use super::readers::Readers;
use super::transport::Federation;
use super::{from_json, link, read_private, to_json};
use crate::http::Clients;

/// The retry hint sent with `home_unreachable` when the host fails.
const HOST_RETRY_MS: i64 = 1_000;

/// The most bytes one event line may take, its MAC included.
const EVENT_LINE_LIMIT: usize = 64 * 1024;

/// The most bytes of an answer read from the host. An answer that fits in a
/// frame is far below it.
const ANSWER_LIMIT: usize = 4 * 1024 * 1024;

/// How long the host may take to answer.
const HOST_TIMEOUT: Duration = Duration::from_secs(30);

/// How long the event stream may go without a line that verifies. The host
/// sends one about every 15 seconds.
const STREAM_SILENT: Duration = Duration::from_secs(60);

/// Events per second to one machine, and the most at once: half of what a
/// machine takes from another, so the home's own calls to it fit as well. A
/// machine drops what is over its limit, which would be the newest events.
const EVENTS_PER_SECOND: f64 = FRAMES_PER_SECOND / 2.0;

/// How often to look whether a machine may get more events.
const PACE_EVERY: Duration = Duration::from_millis(10);

/// How often frames may make the log say that the host does not answer.
const WARN_EVERY: Duration = Duration::from_secs(60);

/// The Bun host's loopback federation endpoint.
#[derive(Debug, Clone)]
pub struct HostClient {
    base: String,
    secret: PathBuf,
    clients: Clients,
}

/// A request on the link, sent: what its answer is checked with.
struct Sent {
    response: reqwest::Response,
    secret: String,
    nonce: String,
}

impl HostClient {
    /// `base` is the endpoint's origin (`http://127.0.0.1:7466`); `secret`
    /// the file `federationSecret()` keeps. The secret is read again on
    /// every call, and never sent or logged.
    pub fn new(base: &str, secret: PathBuf) -> Result<Self, String> {
        let clients = Clients::new(|b| {
            // The host never redirects, and nobody else is to have the call.
            b.connect_timeout(Duration::from_secs(5))
                .redirect(reqwest::redirect::Policy::none())
        })?;
        Ok(HostClient {
            base: base.trim_end_matches('/').to_owned(),
            secret,
            clients,
        })
    }

    fn secret(&self) -> Result<String, String> {
        let shown = self.secret.display();
        let text = read_private(&self.secret)
            .map_err(|e| format!("cannot read the federation secret {shown}: {e}"))?;
        let text = text.trim();
        // The host refuses a shorter one too. An empty key would let anyone
        // answer in its place.
        if text.len() < 32 {
            return Err(format!(
                "the federation secret {shown} is shorter than 32 characters"
            ));
        }
        Ok(text.to_owned())
    }

    /// Send one authenticated request.
    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Vec<u8>,
    ) -> Result<Sent, String> {
        let secret = self.secret()?;
        let nonce = link::nonce()?;
        let authorization = link::authorization(
            &secret,
            method.as_str(),
            path,
            crate::now_ms(),
            &nonce,
            &body,
        );
        let request = self
            .clients
            .for_url(&self.base)
            .request(method, format!("{}{path}", self.base))
            .header("authorization", authorization)
            .header("content-type", "application/json")
            .body(body);
        let response = tokio::time::timeout(HOST_TIMEOUT, request.send())
            .await
            .map_err(|_| "no answer in time".to_owned())?
            .map_err(|e| e.to_string())?;
        Ok(Sent {
            response,
            secret,
            nonce,
        })
    }

    /// One request to `POST /federation`; the board's answer.
    pub async fn call(&self, request: &Value) -> Result<Value, String> {
        let answer = async {
            let mut sent = self
                .send(
                    reqwest::Method::POST,
                    "/federation",
                    request.to_string().into_bytes(),
                )
                .await?;
            let status = sent.response.status();
            let mac = sent
                .response
                .headers()
                .get(link::RESPONSE_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            let mut body = Vec::new();
            while let Some(chunk) = sent.response.chunk().await.map_err(|e| e.to_string())? {
                if body.len() + chunk.len() > ANSWER_LIMIT {
                    return Err("the answer is too long".to_owned());
                }
                body.extend_from_slice(&chunk);
            }
            let want = link::response_mac(&sent.secret, &sent.nonce, status.as_u16(), &body);
            if !mac.is_some_and(|m| link::same(&m, &want)) {
                return Err(format!(
                    "HTTP {status}, and the answer does not verify: the host uses another secret, or something else is listening there"
                ));
            }
            if !status.is_success() {
                return Err(format!("HTTP {status}"));
            }
            crate::json::from_slice(&body).map_err(|e| format!("the answer is not JSON: {e}"))
        };
        tokio::time::timeout(HOST_TIMEOUT, answer)
            .await
            .unwrap_or_else(|_| Err("no answer in time".to_owned()))
            .map_err(|e| format!("the host's federation endpoint: {e}"))
    }

    /// Open `GET /federation/events`.
    async fn events(&self) -> Result<EventLines, String> {
        let sent = self
            .send(reqwest::Method::GET, "/federation/events", Vec::new())
            .await
            .map_err(|e| format!("the host's event stream: {e}"))?;
        // Not signed, but only an answer that is not a stream has another
        // status, and each line of a stream is checked.
        if !sent.response.status().is_success() {
            return Err(format!(
                "the host's event stream answered HTTP {}",
                sent.response.status()
            ));
        }
        Ok(EventLines {
            sent,
            next: 0,
            buffer: Vec::new(),
        })
    }
}

/// The host's event stream, one checked line at a time.
struct EventLines {
    sent: Sent,
    /// The number of the next line.
    next: u64,
    /// What was read and not yet returned.
    buffer: Vec<u8>,
}

impl EventLines {
    /// The next line, without its MAC. An error ends the stream: a line that
    /// does not verify means one was changed, repeated or left out, or that
    /// the host is not what is listening.
    async fn next(&mut self) -> Result<Vec<u8>, String> {
        let line = tokio::time::timeout(STREAM_SILENT, self.read())
            .await
            .map_err(|_| "the host's event stream went silent".to_owned())??;
        let n = self.next;
        self.next += 1;
        let checked = line
            .split_at_checked(link::MAC_HEX)
            .and_then(|(mac, rest)| {
                let rest = rest.strip_prefix(b" ")?;
                let want = link::line_mac(&self.sent.secret, &self.sent.nonce, n, rest);
                link::same(std::str::from_utf8(mac).ok()?, &want).then(|| rest.to_vec())
            });
        checked.ok_or_else(|| format!("line {n} of the host's event stream does not verify"))
    }

    async fn read(&mut self) -> Result<Vec<u8>, String> {
        // Everything before this was searched already.
        let mut from = 0;
        loop {
            if let Some(i) = self.buffer[from..].iter().position(|b| *b == b'\n') {
                let mut line: Vec<u8> = self.buffer.drain(..=from + i).collect();
                line.pop();
                return Ok(line);
            }
            if self.buffer.len() > EVENT_LINE_LIMIT {
                return Err("a line of the host's event stream is too long".into());
            }
            from = self.buffer.len();
            let chunk = self.sent.response.chunk().await;
            match chunk.map_err(|e| format!("the host's event stream: {e}"))? {
                Some(chunk) => self.buffer.extend_from_slice(&chunk),
                None => return Err("the host's event stream ended".into()),
            }
        }
    }
}

/// Lets one message through per [`WARN_EVERY`]: any machine can send frames,
/// so a frame must not be able to write a line to the log each time.
#[derive(Debug, Default)]
struct Throttle(Mutex<(Option<Instant>, u64)>);

impl Throttle {
    /// `Some(n)`: say it, and that `n` were left out since the last one.
    fn ask(&self, now: Instant) -> Option<u64> {
        let mut state = self.0.lock().expect("throttle lock");
        let (last, left_out) = &mut *state;
        if last.is_some_and(|at| now.saturating_duration_since(at) < WARN_EVERY) {
            *left_out += 1;
            return None;
        }
        *last = Some(now);
        Some(std::mem::take(left_out))
    }
}

/// Answers `forward` and `query` frames for this machine's host, and sends
/// its wake events out.
pub struct HomeService {
    /// `None` on a machine that is no board's home: it answers a `home`
    /// query with `wrong_board` and drops the rest (check 7).
    host: Option<HostClient>,
    readers: Readers,
    /// The readers' clock counts from here: their time must not grow when
    /// the wall clock is set back.
    started: Instant,
    outbox: Outbox,
    /// The events sent to each machine.
    pace: Mutex<FrameRate>,
    warned: Throttle,
}

impl std::fmt::Debug for HomeService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HomeService")
            .field("host", &self.host)
            .finish_non_exhaustive()
    }
}

impl HomeService {
    pub fn new(host: Option<HostClient>) -> Self {
        HomeService {
            host,
            readers: Readers::default(),
            started: Instant::now(),
            outbox: Outbox::default(),
            pace: Mutex::new(FrameRate::new(EVENTS_PER_SECOND, EVENTS_PER_SECOND, 1)),
            warned: Throttle::default(),
        }
    }

    /// The reply body for a checked `forward` or `query`, or `None` to drop
    /// it.
    pub async fn request(&self, frame: &Frame) -> Option<jcs::Value> {
        let re = frame.id.as_str();
        let (ok, request) = match (frame.kind, frame.tool()) {
            (FrameType::Query, Some(QueryTool::Home)) => {
                let Some(host) = &self.host else {
                    return reply(re, "result", Err(wrong_board(&frame.board)));
                };
                let answer = host
                    .call(&json!({"op": "home", "board": frame.board}))
                    .await;
                let record = match &answer {
                    Ok(a) if a.get("error").is_some() => {
                        return reply(re, "result", Err(refusal_of(a)));
                    }
                    // The host's own trouble is not the asker's mistake.
                    Ok(a) => a
                        .pointer("/ok/record")
                        .and_then(Value::as_str)
                        .and_then(|text| jcs::parse_plain(text.as_bytes()).ok())
                        .ok_or_else(|| host_error(a)),
                    Err(e) => Err(e.clone()),
                };
                return match record {
                    Ok(record) => reply(re, "result", Ok(to_json(&record)?)),
                    Err(e) => {
                        self.warn_host(frame, &e);
                        reply(re, "result", Err(unreachable_error()))
                    }
                };
            }
            // The host refuses a tool it does not have, after peer policy.
            (FrameType::Query, _) => (
                "result",
                json!({
                    "op": "query",
                    "board": frame.board,
                    "machine": frame.from,
                    "agent": frame.agent()?,
                    "tool": frame.tool_name()?,
                    "args": to_json(frame.args()?)?,
                }),
            ),
            (FrameType::Forward, _) => (
                "receipt",
                json!({
                    "op": "forward",
                    "machine": frame.from,
                    "agent": frame.agent()?,
                    "envelope": jcs::canonicalize(frame.envelope()?).ok()?,
                }),
            ),
            _ => return None,
        };
        // A machine with no host is no board's home.
        let host = self.host.as_ref()?;
        let agent = frame.agent().unwrap_or_default();
        let ask = (frame.kind == FrameType::Query).then(|| {
            self.readers
                .ask(&frame.board, agent, &frame.from, self.elapsed_ms())
        });
        let answer = match host.call(&request).await {
            Ok(a) => a,
            Err(e) => {
                self.warn_host(frame, &e);
                return reply(re, ok, Err(unreachable_error()));
            }
        };
        if let Some(code) = answer.get("error").and_then(Value::as_str) {
            if let Some(ask) = ask.filter(|_| code == "unauthenticated") {
                ask.refused();
            }
            // Check 7: a board this host never served. No reply.
            if code == "wrong_board" {
                tracing::debug!(board = %frame.board, from = %frame.from, "dropped a frame for a board this host does not serve");
                return None;
            }
            return reply(re, ok, Err(refusal_of(&answer)));
        }
        if answer.get("host_error").is_some() {
            self.warn_host(frame, &host_error(&answer));
            return reply(re, ok, Err(unreachable_error()));
        }
        let value = match ask {
            None => {
                // `{"ok": {"receipt": text, ...}}` or `{"duplicate": text}`.
                let text = answer
                    .pointer("/ok/receipt")
                    .or_else(|| answer.get("duplicate"))
                    .and_then(Value::as_str)?;
                crate::json::from_str(text).ok()?
            }
            Some(ask) => {
                let value = answer.get("ok")?.clone();
                ask.allowed();
                value
            }
        };
        reply(re, ok, Ok(value))
    }

    /// Log that the host could not serve `frame`, once in a while.
    fn warn_host(&self, frame: &Frame, error: &str) {
        match self.warned.ask(Instant::now()) {
            Some(left_out) => {
                tracing::warn!(board = %frame.board, from = %frame.from, %error, left_out, "the host could not serve a federated call");
            }
            None => {
                tracing::debug!(board = %frame.board, from = %frame.from, %error, "the host could not serve a federated call");
            }
        }
    }

    fn elapsed_ms(&self) -> i64 {
        self.started.elapsed().as_millis() as i64
    }

    /// The machines reading `(board, agent)` now.
    pub fn readers(&self, board: &str, agent: &str) -> Vec<String> {
        self.readers.of(board, agent, self.elapsed_ms())
    }

    /// Forget the readers whose time has passed.
    pub fn sweep(&self) {
        self.readers.sweep(self.elapsed_ms());
        self.pace().sweep(Instant::now());
    }

    /// Read the host's wake events until `stop`, sending each to the
    /// agent's readers. Reconnects with backoff when the stream ends.
    pub async fn pump_events(
        self: Arc<Self>,
        federation: Arc<Federation>,
        mut stop: tokio::sync::watch::Receiver<bool>,
    ) {
        let Some(host) = self.host.clone() else {
            return;
        };
        let mut failures: u32 = 0;
        loop {
            let mut opened = None;
            let run = async {
                let mut lines = host.events().await?;
                opened = Some(tokio::time::Instant::now());
                loop {
                    match lines.next().await {
                        // An empty line says the stream is alive.
                        Ok(line) if line.is_empty() => {}
                        Ok(line) => self.send_event(&federation, &line),
                        Err(e) => break Err::<(), String>(e),
                    }
                }
            };
            let reason = tokio::select! {
                r = run => r.err().unwrap_or_default(),
                () = crate::daemon::stopped(&mut stop) => return,
            };
            let lived = opened.map(|at| at.elapsed());
            let wait;
            (failures, wait) = reconnect_wait(failures, lived);
            tracing::warn!(%reason, retry_in = ?wait, "reading the host's wake events again");
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = crate::daemon::stopped(&mut stop) => return,
            }
        }
    }

    /// Hand the event in `line` to the tasks that send to the agent's
    /// readers.
    fn send_event(self: &Arc<Self>, federation: &Arc<Federation>, line: &[u8]) {
        let Ok(event) = jcs::parse_plain(line) else {
            return;
        };
        let Some(json) = to_json(&event) else { return };
        let (Some(board), Some(agent)) = (
            json.get("board").and_then(Value::as_str),
            json.get("recipient").and_then(Value::as_str),
        ) else {
            return;
        };
        let event = Event {
            board: board.to_owned(),
            agent: agent.to_owned(),
            body: Arc::new(event),
        };
        for machine in self.readers(board, agent) {
            if self.outbox.push(&machine, event.clone()) {
                tokio::spawn(self.clone().send_to(federation.clone(), machine));
            }
        }
    }

    /// Send `machine` what waits for it.
    async fn send_to(self: Arc<Self>, federation: Arc<Federation>, machine: String) {
        loop {
            // Until the machine may get one more, all of them wait in the
            // outbox, where a newer one takes the place of an older one.
            while !self.pace().allow(&machine, Instant::now()) {
                tokio::time::sleep(PACE_EVERY).await;
            }
            let next = self.outbox.next(&machine);
            let done = next.is_none();
            // It may have been refused while the event waited.
            let next = next.filter(|e| self.readers(&e.board, &e.agent).contains(&machine));
            let Some(Event {
                board,
                agent: _,
                body,
            }) = next
            else {
                self.pace().give_back(&machine);
                if done {
                    return;
                }
                continue;
            };
            let body = Arc::unwrap_or_clone(body);
            if let Err(e) = federation.event(&machine, &board, body).await {
                tracing::debug!(%machine, %board, error = %e, "could not send a wake event");
                self.outbox.clear(&machine);
            }
            self.pace().done(&machine);
        }
    }

    fn pace(&self) -> std::sync::MutexGuard<'_, FrameRate> {
        self.pace.lock().expect("pace lock")
    }
}

/// How long the host's event stream must have stayed open to count as
/// healthy: several of its keepalive lines (one about every 15 seconds).
const STREAM_HEALTHY: Duration = Duration::from_secs(60);

/// After the host's event stream ends (or never opened, `lived` `None`):
/// the new failure count and the wait before reading again. Only a stream
/// that stayed open a while resets the backoff, so a host that accepts and
/// at once closes is retried ever more slowly, up to 32 seconds apart.
fn reconnect_wait(failures: u32, lived: Option<Duration>) -> (u32, Duration) {
    let failures = match lived {
        Some(lived) if lived >= STREAM_HEALTHY => 1,
        _ => failures.saturating_add(1),
    };
    (failures, Duration::from_millis(500u64 << failures.min(6)))
}

/// A reply body: `{re, <ok>: value}` or `{re, error}`.
fn reply(re: &str, ok: &str, outcome: Result<Value, Value>) -> Option<jcs::Value> {
    let body = match outcome {
        Ok(v) => json!({"re": re, ok: v}),
        Err(e) => json!({"re": re, "error": e}),
    };
    from_json(&body)
}

/// The section 10 error object in a host answer: `error`, `message` and
/// `details` only (the host adds an HTTP `status`, which a frame does not
/// carry).
fn refusal_of(answer: &Value) -> Value {
    let mut out = serde_json::Map::new();
    out.insert(
        "error".into(),
        answer
            .get("error")
            .cloned()
            .unwrap_or_else(|| json!("bad_request")),
    );
    out.insert(
        "message".into(),
        answer
            .get("message")
            .cloned()
            .filter(Value::is_string)
            .unwrap_or_else(|| json!("refused")),
    );
    if let Some(d) = answer.get("details").filter(|d| d.is_object()) {
        out.insert("details".into(), d.clone());
    }
    Value::Object(out)
}

/// What the host said went wrong, for the log.
fn host_error(answer: &Value) -> String {
    match answer.get("host_error").and_then(Value::as_str) {
        Some(e) => format!("the host failed: {e}"),
        None => "the host's answer is neither a result nor an error".into(),
    }
}

fn wrong_board(board: &str) -> Value {
    json!({"error": "wrong_board", "message": format!("this machine holds no home record for board {board}")})
}

/// The host failed or could not be reached: the caller may retry.
pub fn unreachable_error() -> Value {
    json!({
        "error": "home_unreachable",
        "message": "the home could not serve the call; retry with the same bytes",
        "details": {"retry_after_ms": HOST_RETRY_MS},
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_that_closes_at_once_backs_off_further_each_time() {
        let quick = Some(Duration::from_millis(10));
        let mut failures = 0;
        let waits: Vec<Duration> = (0..7)
            .map(|_| {
                let wait;
                (failures, wait) = reconnect_wait(failures, quick);
                wait
            })
            .collect();
        let secs: Vec<f64> = waits.iter().map(Duration::as_secs_f64).collect();
        assert_eq!(secs, [1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 32.0]);
        // A connect that fails grows it the same way.
        assert_eq!(reconnect_wait(3, None), (4, Duration::from_secs(8)));
        // A stream that stayed up starts over.
        assert_eq!(
            reconnect_wait(6, Some(STREAM_HEALTHY)),
            (1, Duration::from_secs(1))
        );
    }

    #[test]
    fn one_message_a_minute_passes_and_counts_the_rest() {
        let t = Throttle::default();
        let start = Instant::now();
        assert_eq!(t.ask(start), Some(0));
        for i in 0..100 {
            assert_eq!(t.ask(start + Duration::from_millis(i)), None);
        }
        assert_eq!(t.ask(start + WARN_EVERY), Some(100));
        assert_eq!(t.ask(start + WARN_EVERY), None);
    }

    /// A listener that answers one request with what `answer` makes of its
    /// authorization header, and hands back all it was sent.
    async fn listener(
        answer: impl FnOnce(&str) -> Vec<u8> + Send + 'static,
    ) -> (HostClient, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!("cv-link-{}", ulid::Ulid::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("federation.secret");
        std::fs::write(&file, format!("{}\n", secret())).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut sent = Vec::new();
            // Headers, and a body whose length is given.
            loop {
                let mut chunk = [0u8; 4096];
                let n = stream.read(&mut chunk).await.unwrap();
                sent.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&sent).to_lowercase();
                let Some((head, body)) = text.split_once("\r\n\r\n") else {
                    continue;
                };
                let length = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .map_or(0, |v| v.parse().unwrap());
                if body.len() >= length || n == 0 {
                    break;
                }
            }
            let sent = String::from_utf8(sent).unwrap();
            let authorization = sent
                .lines()
                .find_map(|l| l.strip_prefix("authorization: "))
                .unwrap()
                .to_owned();
            stream.write_all(&answer(&authorization)).await.unwrap();
            stream.shutdown().await.unwrap();
            sent
        });
        (HostClient::new(&base, file).unwrap(), task)
    }

    fn secret() -> String {
        "0123456789abcdef".repeat(4)
    }

    fn nonce_of(authorization: &str) -> String {
        authorization.split('.').nth(1).unwrap().to_owned()
    }

    fn http(status: u16, mac: Option<&str>, body: &str) -> Vec<u8> {
        let mac = mac.map_or(String::new(), |m| {
            format!("{}: {m}\r\n", link::RESPONSE_HEADER)
        });
        format!("HTTP/1.1 {status} X\r\n{mac}connection: close\r\n\r\n{body}").into_bytes()
    }

    #[tokio::test]
    async fn whoever_listens_on_the_hosts_port_never_gets_the_secret() {
        let (host, sent) = listener(|_| http(200, None, r#"{"ok":{"record":"{}"}}"#)).await;
        let request = json!({"op": "home", "board": "B"});
        // Nor is its answer taken for the host's.
        let e = host.call(&request).await.unwrap_err();
        assert!(e.contains("does not verify"), "{e}");
        let sent = sent.await.unwrap();
        assert!(!sent.contains(&secret()), "{sent}");
        assert!(sent.ends_with(&request.to_string()));
        // It is authenticated as the host will check it.
        let auth = sent
            .lines()
            .find_map(|l| l.strip_prefix("authorization: "))
            .unwrap();
        let time: i64 = auth
            .strip_prefix("Caravanserai ")
            .and_then(|a| a.split('.').next())
            .unwrap()
            .parse()
            .unwrap();
        assert!((crate::now_ms() - time).abs() < 10_000);
        assert_eq!(
            auth,
            link::authorization(
                &secret(),
                "POST",
                "/federation",
                time,
                &nonce_of(auth),
                request.to_string().as_bytes()
            )
        );
    }

    #[tokio::test]
    async fn an_answer_counts_only_with_its_own_mac() {
        const BODY: &str = r#"{"ok":1}"#;
        let call = async |answer: fn(&str) -> Vec<u8>| {
            let (host, task) = listener(move |a| answer(&nonce_of(a))).await;
            let out = host.call(&json!({})).await;
            task.await.unwrap();
            out
        };
        fn mac(nonce: &str, status: u16, body: &str) -> String {
            link::response_mac(&secret(), nonce, status, body.as_bytes())
        }
        assert_eq!(
            call(|n| http(200, Some(&mac(n, 200, BODY)), BODY)).await,
            Ok(json!({"ok": 1}))
        );
        // The host's own refusal of a request is told apart.
        let e = call(|n| http(400, Some(&mac(n, 400, BODY)), BODY)).await;
        assert!(e.as_ref().unwrap_err().contains("HTTP 400"), "{e:?}");
        assert!(!e.unwrap_err().contains("verify"));
        // Another request's answer, another status, and another body.
        let wrong: [fn(&str) -> Vec<u8>; 3] = [
            |_| http(200, Some(&mac(&"0".repeat(32), 200, BODY)), BODY),
            |n| http(200, Some(&mac(n, 400, BODY)), BODY),
            |n| http(200, Some(&mac(n, 200, BODY)), r#"{"ok":2}"#),
        ];
        for answer in wrong {
            let e = call(answer).await.unwrap_err();
            assert!(e.contains("does not verify"), "{e}");
        }
    }

    #[tokio::test]
    async fn an_event_line_that_is_changed_repeated_or_left_out_ends_the_stream() {
        /// The stream's lines as `(number signed, line signed, line sent)`.
        type Lines = &'static [(u64, &'static str, &'static str)];
        let read = async |lines: Lines| {
            let (host, task) = listener(move |a| {
                let nonce = nonce_of(a);
                let body: String = lines
                    .iter()
                    .map(|(n, signed, sent)| {
                        let mac = link::line_mac(&secret(), &nonce, *n, signed.as_bytes());
                        format!("{mac} {sent}\n")
                    })
                    .collect();
                http(200, None, &body)
            })
            .await;
            let mut stream = host.events().await.unwrap();
            let mut got = Vec::new();
            let end = loop {
                match stream.next().await {
                    Ok(line) => got.push(String::from_utf8(line).unwrap()),
                    Err(e) => break e,
                }
            };
            task.await.unwrap();
            (got, end)
        };
        let (got, end) = read(&[(0, "", ""), (1, "{}", "{}"), (2, "", "")]).await;
        assert_eq!(got, ["", "{}", ""]);
        assert!(end.contains("ended"), "{end}");
        let changed: Lines = &[(0, "", ""), (1, "{}", "[]")];
        let repeated: Lines = &[(0, "", ""), (0, "", "")];
        let left_out: Lines = &[(0, "", ""), (2, "{}", "{}")];
        for lines in [changed, repeated, left_out] {
            let (got, end) = read(lines).await;
            assert_eq!(got, [""]);
            assert!(
                end.contains("line 1 ") && end.contains("does not verify"),
                "{end}"
            );
        }
    }

    /// Keeps the events it gets.
    #[derive(Default)]
    struct Events(Mutex<Vec<Value>>);

    impl super::super::transport::Handler for Events {
        fn request(&self, _: Frame) -> crate::BoxFut<'_, Option<jcs::Value>> {
            Box::pin(async { None })
        }

        fn event(&self, frame: Frame) -> crate::BoxFut<'_, ()> {
            Box::pin(async move { self.0.lock().unwrap().push(to_json(&frame.body).unwrap()) })
        }
    }

    #[tokio::test]
    async fn readers_that_cannot_be_reached_hold_up_neither_the_home_nor_another() {
        use super::super::Machine;
        use super::super::transport::BindOptions;
        const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
        const DEAD: usize = 20;
        let bind = async |seed: u8| {
            let machine = Arc::new(Machine::from_seed([seed; 32]));
            let off = BindOptions { relay: false };
            Federation::bind(machine, off).await.unwrap()
        };
        let (home, live) = (bind(1).await, bind(2).await);
        live.set_limits(super::super::admit::Limits {
            unknown_burst: 1e6,
            unknown_open: 1_000,
            ..Default::default()
        });
        // It takes twice what the home sends, as by default. Both are low, so
        // that a home which sends without a limit is over it on any system.
        live.set_frame_rate(FrameRate::new(20.0, 20.0, 200));
        let got = Arc::new(Events::default());
        let _serve = live.serve(got.clone());
        home.learn(live.addr());
        // Twenty machines behind a port that answers nothing.
        let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut readers = vec![live.key_id().to_owned()];
        for seed in 0..DEAD as u8 {
            let machine = Machine::from_seed([100 + seed; 32]);
            let mut addr = iroh::EndpointAddr::new(machine.iroh_secret().public());
            addr.addrs
                .insert(iroh::TransportAddr::Ip(silent.local_addr().unwrap()));
            home.learn(addr);
            readers.push(machine.key_id().to_owned());
        }
        let mut service = HomeService::new(None);
        service.pace = Mutex::new(FrameRate::new(10.0, 10.0, 1));
        let service = Arc::new(service);
        let agents = ["a", "b", "c", "d", "e"];
        for agent in agents {
            for machine in &readers {
                service
                    .readers
                    .ask(BOARD, agent, machine, service.elapsed_ms())
                    .allowed();
            }
        }
        let tasks = || {
            tokio::runtime::Handle::current()
                .metrics()
                .num_alive_tasks()
        };
        let before = tasks();
        for dseq in 1..=100 {
            for agent in agents {
                let event = json!({
                    "v": 1, "board": BOARD, "recipient": agent, "epoch": BOARD,
                    "dseq": dseq, "seq": dseq, "kind": "message"
                });
                service.send_event(&home, event.to_string().as_bytes());
            }
            tokio::task::yield_now().await;
        }
        // One each, and what iroh starts to reach them. Not one per event.
        let started = tasks() - before;
        assert!(started <= 10 * (DEAD + 1), "{started}");
        // Before a dial is given up, after 30 seconds, the other has the
        // newest event for each agent.
        let newest = || {
            let got = got.0.lock().unwrap();
            got.iter().filter(|e| e["dseq"] == 100).count()
        };
        let end = Instant::now() + Duration::from_secs(25);
        while newest() < agents.len() && Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(newest(), agents.len());

        // What waits for a machine that was refused meanwhile is not sent.
        for (agent, dseq) in [("refused", 101), ("a", 102)] {
            let body = from_json(&json!({
                "v": 1, "board": BOARD, "recipient": agent, "epoch": BOARD,
                "dseq": dseq, "seq": dseq, "kind": "message"
            }));
            let event = Event {
                board: BOARD.into(),
                agent: agent.into(),
                body: Arc::new(body.unwrap()),
            };
            // The task from before may still be there, and sends it then.
            if service.outbox.push(live.key_id(), event) {
                let to = live.key_id().to_owned();
                service.clone().send_to(home.clone(), to).await;
            }
        }
        let has = |dseq| got.0.lock().unwrap().iter().any(|e| e["dseq"] == dseq);
        for _ in 0..1_500 {
            if has(102) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(has(102) && !has(101));
    }

    #[tokio::test]
    async fn a_machine_gets_no_more_events_at_once_than_the_burst() {
        use super::super::Machine;
        use super::super::transport::BindOptions;
        const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
        let bind = async |seed: u8| {
            let machine = Arc::new(Machine::from_seed([seed; 32]));
            let off = BindOptions { relay: false };
            Federation::bind(machine, off).await.unwrap()
        };
        let (home, live) = (bind(1).await, bind(2).await);
        let got = Arc::new(Events::default());
        let _serve = live.serve(got.clone());
        home.learn(live.addr());
        let mut service = HomeService::new(None);
        // Three at once, and in effect none after that.
        service.pace = Mutex::new(FrameRate::new(1e-6, 3.0, 1));
        let service = Arc::new(service);
        let send = |agent: &str, dseq: i64| {
            let to = live.key_id();
            service
                .readers
                .ask(BOARD, agent, to, service.elapsed_ms())
                .allowed();
            let event = json!({
                "v": 1, "board": BOARD, "recipient": agent, "epoch": BOARD,
                "dseq": dseq, "seq": dseq, "kind": "message"
            });
            service.send_event(&home, event.to_string().as_bytes());
        };
        let events = async |count: usize| {
            for _ in 0..1_500 {
                if got.0.lock().unwrap().len() >= count {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            // Any more would be here soon after.
            tokio::time::sleep(Duration::from_millis(300)).await;
            let got = got.0.lock().unwrap();
            let seen = got
                .iter()
                .map(|e| (e["recipient"].clone(), e["dseq"].clone()));
            let mut seen: Vec<_> = seen.map(|(a, d)| format!("{a}{d}")).collect();
            seen.sort();
            seen.join(" ").replace('"', "")
        };
        // A task that finds nothing more to send does not use up the burst.
        send("a", 1);
        assert_eq!(events(1).await, "a1");
        for agent in ["b", "c", "d", "e"] {
            send(agent, 1);
        }
        assert_eq!(events(3).await, "a1 b1 c1");
        // The others still wait, so a newer event takes the place of one.
        send("d", 2);
        *service.pace() = FrameRate::new(1e3, 1e3, 1);
        assert_eq!(events(5).await, "a1 b1 c1 d2 e1");

        // And once it is quiet, nothing is kept for the machine.
        assert_eq!(service.pace().len(), 1);
        service.sweep();
        assert!(service.pace().is_empty());
    }

    #[tokio::test]
    async fn a_machine_that_cannot_be_reached_is_dialed_once_for_all_that_waits() {
        use super::super::Machine;
        use super::super::transport::BindOptions;
        const BOARD: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
        const DIAL: Duration = Duration::from_secs(2);
        let off = BindOptions { relay: false };
        let home = Federation::bind(Arc::new(Machine::from_seed([1; 32])), off)
            .await
            .unwrap()
            .with_timeout(DIAL);
        // A machine behind a port that answers nothing.
        let silent = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let machine = Machine::from_seed([100; 32]);
        let mut addr = iroh::EndpointAddr::new(machine.iroh_secret().public());
        addr.addrs
            .insert(iroh::TransportAddr::Ip(silent.local_addr().unwrap()));
        home.learn(addr);
        // It reads for twenty agents, and an event for each waits.
        let to = machine.key_id().to_owned();
        let service = Arc::new(HomeService::new(None));
        for i in 0..20 {
            let agent = format!("a{i}");
            service
                .readers
                .ask(BOARD, &agent, &to, service.elapsed_ms())
                .allowed();
            let event = Event {
                board: BOARD.into(),
                agent,
                body: Arc::new(jcs::Value::Null),
            };
            assert_eq!(service.outbox.push(&to, event), i == 0);
        }
        // A dial for each would take 20 times that.
        let start = Instant::now();
        service.send_to(home, to).await;
        let took = start.elapsed();
        assert!(took >= DIAL && took < 10 * DIAL, "{took:?}");
    }

    #[test]
    fn a_reader_ends_ten_minutes_after_its_last_query_whatever_the_wall_clock_says() {
        use super::super::readers::READER_MS;
        let mut service = HomeService::new(None);
        let ask = |s: &HomeService| {
            s.readers.ask("B", "bob", "m", s.elapsed_ms()).allowed();
        };
        ask(&service);
        assert_eq!(service.readers("B", "bob"), ["m"]);
        // Ten minutes pass, and the wall clock shows the same time as before.
        service.started -= Duration::from_millis(READER_MS as u64);
        assert!(service.readers("B", "bob").is_empty());
        ask(&service);
        assert_eq!(service.readers("B", "bob"), ["m"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_secret_other_users_can_read_is_made_private_when_it_is_used() {
        use std::os::unix::fs::PermissionsExt;
        let (host, task) = listener(|_| Vec::new()).await;
        let open = std::fs::Permissions::from_mode(0o644);
        std::fs::set_permissions(&host.secret, open).unwrap();
        assert_eq!(host.secret().unwrap(), secret());
        let mode = std::fs::metadata(&host.secret).unwrap().permissions();
        assert_eq!(mode.mode() & 0o777, 0o600);
        task.abort();
    }

    #[tokio::test]
    async fn a_short_secret_is_not_used() {
        let (host, task) = listener(|_| Vec::new()).await;
        std::fs::write(&host.secret, "\n").unwrap();
        let e = host.call(&json!({})).await.unwrap_err();
        assert!(e.contains("shorter than 32"), "{e}");
        task.abort();
    }

    #[test]
    fn a_refusal_keeps_only_the_error_object() {
        let r = refusal_of(
            &json!({"error": "moved", "message": "gone", "details": {"home": "h"}, "status": 409}),
        );
        assert_eq!(
            r,
            json!({"error": "moved", "message": "gone", "details": {"home": "h"}})
        );
    }
}
