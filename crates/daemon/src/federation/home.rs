//! The home side of federation: frames for boards this machine's Bun host
//! serves (spec/v1.md section 12.5).
//!
//! The daemon has checked the frame (checks 1 to 6). It hands the work to
//! the host's loopback federation endpoint (`@caravanserai/core/
//! federation-endpoint`), authenticated by the secret file both read. The
//! host runs peer policy and the board half of check 7: a board it never
//! served comes back `wrong_board`, and the frame is dropped; a board that
//! moved comes back `moved`, which is the reply.
//!
//! **Wake events** (filling a gap in section 12.5, which names the `event`
//! frame but not who gets one). A machine whose `inbox`, `ack` or `ready`
//! query for an agent passed peer policy is that agent's reader for the
//! next [`READER_MS`]; the client side asks again well within that. Each
//! wake event the host emits goes, as an `event` frame, to the agent's
//! current readers. A refused query ends the machine's reading at once, so
//! a peer policy change stops events within [`READER_MS`] at most. Events
//! are hints: they carry no envelope, and a reader acts on one only by
//! querying the inbox, which peer policy checks again.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use caravanserai_core::federation::{Frame, FrameType, QueryTool};
use caravanserai_core::jcs;
use serde_json::{Value, json};

use super::transport::Federation;
use super::{from_json, to_json};

/// How long a machine stays an agent's reader after its last allowed query.
pub const READER_MS: i64 = 10 * 60 * 1000;

/// The retry hint sent with `home_unreachable` when the host fails.
const HOST_RETRY_MS: i64 = 1_000;

/// The most bytes one event line may take.
const EVENT_LINE_LIMIT: usize = 64 * 1024;

/// The Bun host's loopback federation endpoint.
#[derive(Debug, Clone)]
pub struct HostClient {
    base: String,
    secret: PathBuf,
    client: reqwest::Client,
}

impl HostClient {
    /// `base` is the endpoint's origin (`http://127.0.0.1:7466`); `secret`
    /// the file `federationSecret()` keeps. The secret is read again on
    /// every call, and never logged.
    pub fn new(base: &str, secret: PathBuf) -> Result<Self, String> {
        crate::install_crypto();
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        Ok(HostClient {
            base: base.trim_end_matches('/').to_owned(),
            secret,
            client,
        })
    }

    fn secret(&self) -> Result<String, String> {
        let text = std::fs::read_to_string(&self.secret).map_err(|e| {
            format!(
                "cannot read the federation secret {}: {e}",
                self.secret.display()
            )
        })?;
        Ok(text.trim().to_owned())
    }

    /// One request to `POST /federation`; the board's answer.
    pub async fn call(&self, request: &Value) -> Result<Value, String> {
        let secret = self.secret()?;
        let response = self
            .client
            .post(format!("{}/federation", self.base))
            .bearer_auth(secret)
            .header("content-type", "application/json")
            .body(request.to_string())
            .timeout(Duration::from_secs(30))
            .send()
            .await
            .map_err(|e| format!("the host's federation endpoint: {e}"))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| format!("the host's federation endpoint: {e}"))?;
        if !status.is_success() {
            return Err(format!(
                "the host's federation endpoint answered HTTP {status}"
            ));
        }
        serde_json::from_str(&text).map_err(|e| format!("the host's answer is not JSON: {e}"))
    }

    /// Open `GET /federation/events`.
    async fn events(&self) -> Result<reqwest::Response, String> {
        let secret = self.secret()?;
        let response = self
            .client
            .get(format!("{}/federation/events", self.base))
            .bearer_auth(secret)
            .send()
            .await
            .map_err(|e| format!("the host's event stream: {e}"))?;
        if !response.status().is_success() {
            return Err(format!(
                "the host's event stream answered HTTP {}",
                response.status()
            ));
        }
        Ok(response)
    }
}

/// The machines reading each `(board, agent)`, until when.
type Readers = HashMap<(String, String), HashMap<String, i64>>;

/// Answers `forward` and `query` frames for this machine's host, and sends
/// its wake events out.
pub struct HomeService {
    /// `None` on a machine that is no board's home: it answers a `home`
    /// query with `wrong_board` and drops the rest (check 7).
    host: Option<HostClient>,
    readers: Mutex<Readers>,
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
            readers: Mutex::new(HashMap::new()),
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
                return match answer {
                    Ok(a) => match a.pointer("/ok/record").and_then(Value::as_str) {
                        Some(text) => match jcs::parse_plain(text.as_bytes()) {
                            Ok(record) => reply(re, "result", Ok(to_json(&record)?)),
                            Err(_) => reply(re, "result", Err(unreachable_error())),
                        },
                        None => reply(re, "result", Err(refusal_of(&a))),
                    },
                    Err(e) => {
                        tracing::warn!(board = %frame.board, error = %e, "the host did not answer a home query");
                        reply(re, "result", Err(unreachable_error()))
                    }
                };
            }
            (FrameType::Query, Some(tool)) => (
                "result",
                json!({
                    "op": "query",
                    "board": frame.board,
                    "machine": frame.from,
                    "agent": frame.agent()?,
                    "tool": tool.as_str(),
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
        let answer = match host.call(&request).await {
            Ok(a) => a,
            Err(e) => {
                tracing::warn!(board = %frame.board, from = %frame.from, error = %e, "the host did not answer a federated call");
                return reply(re, ok, Err(unreachable_error()));
            }
        };
        let agent = frame.agent().unwrap_or_default();
        if let Some(code) = answer.get("error").and_then(Value::as_str) {
            if frame.kind == FrameType::Query && code == "unauthenticated" {
                self.forget(&frame.board, agent, &frame.from);
            }
            // Check 7: a board this host never served. No reply.
            if code == "wrong_board" {
                tracing::debug!(board = %frame.board, from = %frame.from, "dropped a frame for a board this host does not serve");
                return None;
            }
            return reply(re, ok, Err(refusal_of(&answer)));
        }
        if answer.get("host_error").is_some() {
            tracing::warn!(board = %frame.board, from = %frame.from, "the host failed a federated call");
            return reply(re, ok, Err(unreachable_error()));
        }
        let value = match frame.kind {
            FrameType::Forward => {
                // `{"ok": {"receipt": text, ...}}` or `{"duplicate": text}`.
                let text = answer
                    .pointer("/ok/receipt")
                    .or_else(|| answer.get("duplicate"))
                    .and_then(Value::as_str)?;
                serde_json::from_str(text).ok()?
            }
            _ => {
                self.note_reader(&frame.board, agent, &frame.from);
                answer.get("ok")?.clone()
            }
        };
        reply(re, ok, Ok(value))
    }

    fn note_reader(&self, board: &str, agent: &str, machine: &str) {
        let until = crate::now_ms() + READER_MS;
        self.readers
            .lock()
            .expect("readers lock")
            .entry((board.to_owned(), agent.to_owned()))
            .or_default()
            .insert(machine.to_owned(), until);
    }

    fn forget(&self, board: &str, agent: &str, machine: &str) {
        if let Some(m) = self
            .readers
            .lock()
            .expect("readers lock")
            .get_mut(&(board.to_owned(), agent.to_owned()))
        {
            m.remove(machine);
        }
    }

    /// The machines reading `(board, agent)` now. Expired ones are removed.
    pub fn readers(&self, board: &str, agent: &str) -> Vec<String> {
        let now = crate::now_ms();
        let mut all = self.readers.lock().expect("readers lock");
        let key = (board.to_owned(), agent.to_owned());
        let Some(m) = all.get_mut(&key) else {
            return Vec::new();
        };
        m.retain(|_, until| *until > now);
        let out: Vec<String> = m.keys().cloned().collect();
        if m.is_empty() {
            all.remove(&key);
        }
        out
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
                let mut response = host.events().await?;
                opened = Some(tokio::time::Instant::now());
                let mut line: Vec<u8> = Vec::new();
                while let Some(chunk) = response
                    .chunk()
                    .await
                    .map_err(|e| format!("the host's event stream: {e}"))?
                {
                    for &b in chunk.iter() {
                        if b != b'\n' {
                            if line.len() < EVENT_LINE_LIMIT {
                                line.push(b);
                            }
                            continue;
                        }
                        if !line.is_empty() && line.len() < EVENT_LINE_LIMIT {
                            self.send_event(&federation, &line).await;
                        }
                        line.clear();
                    }
                }
                Err::<(), String>("the host's event stream ended".into())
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

    async fn send_event(&self, federation: &Arc<Federation>, line: &[u8]) {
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
        for machine in self.readers(board, agent) {
            let federation = federation.clone();
            let (board, body) = (board.to_owned(), event.clone());
            // One slow machine must not hold up the others.
            tokio::spawn(async move {
                if let Err(e) = federation.event(&machine, &board, body).await {
                    tracing::debug!(%machine, %board, error = %e, "could not send a wake event");
                }
            });
        }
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
    fn readers_expire_and_can_be_forgotten() {
        let home = HomeService::new(None);
        home.note_reader("B", "bob", "m1");
        home.note_reader("B", "bob", "m2");
        let mut r = home.readers("B", "bob");
        r.sort();
        assert_eq!(r, ["m1", "m2"]);
        home.forget("B", "bob", "m1");
        assert_eq!(home.readers("B", "bob"), ["m2"]);
        home.readers
            .lock()
            .unwrap()
            .get_mut(&("B".into(), "bob".into()))
            .unwrap()
            .insert("m2".into(), 0);
        assert!(home.readers("B", "bob").is_empty());
        assert!(home.readers.lock().unwrap().is_empty());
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
