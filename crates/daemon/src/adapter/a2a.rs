//! `adapter = "a2a"`: send the wake prompt to an A2A 1.0 agent.
//!
//! One JSON-RPC `SendMessage` per wake, with `A2A-Version: 1.0`. The text
//! part is the wake prompt; the message's `metadata.caravanserai` carries
//! the board, agent, card, epoch and highest dseq. The wake has reached the
//! agent once the endpoint answers without a JSON-RPC error. The run ends
//! at once: the daemon does not follow the task the agent may create.
//!
//! Hermes Agent's A2A gateway platform takes this message.

use std::time::Duration;

use serde_json::{Value, json};

use super::{Adapter, Run, Wake};
use crate::BoxFut;
use crate::config::A2aWake;

/// The largest answer read. A `SendMessage` answer is a task or a message.
const ANSWER_LIMIT: usize = 1024 * 1024;

/// Sends wakes as A2A messages.
#[derive(Debug, Clone)]
pub struct A2aAdapter {
    cfg: A2aWake,
    client: reqwest::Client,
    /// The endpoint as logs and errors show it: scheme, host and port. The
    /// path and query may carry a secret, so no message prints them.
    origin: String,
}

impl A2aAdapter {
    pub fn new(cfg: A2aWake) -> Result<Self, String> {
        crate::install_crypto();
        let client = reqwest::Client::builder()
            .timeout(cfg.timeout)
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        let origin = redacted_origin(&cfg.url);
        Ok(A2aAdapter {
            cfg,
            client,
            origin,
        })
    }

    /// The message ID for a wake. It is derived from the deliveries the wake
    /// names, so a retry of the same wake (say, after its answer was lost)
    /// carries the same ID and the agent can recognise the duplicate.
    pub fn message_id(wake: &Wake) -> String {
        let first = wake.items.first().map_or(0, |p| p.dseq);
        format!(
            "caravanserai:{}:{}:{}:{}-{}",
            wake.board,
            wake.agent,
            wake.epoch,
            first,
            wake.highest()
        )
    }

    /// The JSON-RPC request for a wake.
    pub fn request(wake: &Wake) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": crate::pickup::message_id(),
            "method": "SendMessage",
            "params": {
                "message": {
                    "messageId": A2aAdapter::message_id(wake),
                    "role": "ROLE_USER",
                    "parts": [{ "text": wake.prompt() }],
                    "metadata": {
                        "caravanserai": {
                            "board": wake.board,
                            "agent": wake.agent,
                            "card": wake.card,
                            "epoch": wake.epoch,
                            "dseq": wake.highest(),
                        }
                    }
                }
            }
        })
    }
}

impl Adapter for A2aAdapter {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            let url = &self.cfg.url;
            // Every message below names `origin`, never `url`.
            let origin = &self.origin;
            let request = A2aAdapter::request(wake);
            let id = request["id"].clone();
            let body = serde_json::to_vec(&request).map_err(|e| e.to_string())?;
            let mut req = self
                .client
                .post(url)
                .header("content-type", "application/json")
                .header("accept", "application/json")
                .header("a2a-version", "1.0")
                .body(body);
            if let Some(source) = &self.cfg.token {
                let token = source.read()?;
                req = req.bearer_auth(token.secret());
            }
            let response = req
                .send()
                .await
                .map_err(|e| format!("POST {origin}: {}", e.without_url()))?;
            let status = response.status();
            if !status.is_success() {
                return Err(format!("POST {origin}: HTTP {status}"));
            }
            // Read in chunks and stop past the limit, so a large (or
            // endless chunked) answer is never buffered whole.
            let mut response = response;
            let mut bytes = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|e| format!("POST {origin}: {}", e.without_url()))?
            {
                if bytes.len().saturating_add(chunk.len()) > ANSWER_LIMIT {
                    // Too large to parse: look at the start for which of
                    // `error` and a non-null `result` the answer carries.
                    // Only a result counts as reached, as for a small
                    // answer; an error, a null result, or a start that is
                    // not a JSON-RPC object (a large login or index page)
                    // fails the wake.
                    let room = ANSWER_LIMIT.saturating_sub(bytes.len());
                    bytes.extend_from_slice(&chunk[..room.min(chunk.len())]);
                    let glimpse = top_level_glimpse(&bytes);
                    match glimpse.outcome {
                        // A result counts only as the answer to this request.
                        Some(Outcome::Result) if glimpse.id.as_ref() != Some(&id) => {
                            return Err(format!(
                                "POST {origin}: the answer's id does not match the request's (or is not in its first {ANSWER_LIMIT} bytes)"
                            ));
                        }
                        Some(Outcome::Result) => {}
                        Some(Outcome::Error) => {
                            return Err(format!(
                                "POST {origin}: A2A error (the answer is too large to read)"
                            ));
                        }
                        None => {
                            return Err(format!(
                                "POST {origin}: the answer is too large to read and shows no result in its first {ANSWER_LIMIT} bytes"
                            ));
                        }
                    }
                    tracing::warn!(
                        agent = %wake.agent,
                        card = wake.card.as_deref().unwrap_or("none"),
                        through = wake.highest(),
                        %origin,
                        limit = ANSWER_LIMIT,
                        "sent an A2A wake; its answer is too large to read, so it counts as reached"
                    );
                    return Ok(Box::pin(async {}) as Run);
                }
                bytes.extend_from_slice(&chunk);
            }
            // An empty 202 Accepted or 204 No Content took the request and
            // says nothing more: the wake reached the agent. Any other
            // answer must be JSON-RPC, so an empty 200 (a catch-all handler)
            // or a body that is not JSON (a login or index page at a wrong
            // URL) fails the wake rather than losing it.
            if bytes.is_empty() && matches!(status.as_u16(), 202 | 204) {
                tracing::info!(
                    agent = %wake.agent,
                    card = wake.card.as_deref().unwrap_or("none"),
                    through = wake.highest(),
                    %origin,
                    %status,
                    "sent an A2A wake; the endpoint accepted it with an empty answer"
                );
                return Ok(Box::pin(async {}) as Run);
            }
            let answer: Value = serde_json::from_slice(&bytes)
                .map_err(|_| format!("POST {origin}: the answer is not JSON"))?;
            // Some servers send `"error": null` beside a result.
            if let Some(err) = answer.get("error").filter(|e| !e.is_null()) {
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("no message");
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(0);
                return Err(format!("POST {origin}: A2A error {code}: {message}"));
            }
            if answer.get("result").is_none_or(Value::is_null) {
                return Err(format!("POST {origin}: the answer has no result"));
            }
            // A result counts only as the answer to this request.
            if answer.get("id") != Some(&id) {
                return Err(format!(
                    "POST {origin}: the answer's id does not match the request's"
                ));
            }
            tracing::info!(
                agent = %wake.agent,
                card = wake.card.as_deref().unwrap_or("none"),
                through = wake.highest(),
                %origin,
                "sent an A2A wake"
            );
            Ok(Box::pin(async {}) as Run)
        })
    }
}

/// `scheme://host[:port]` of `url`, for logs and errors. Anything that does
/// not parse shows as `the A2A endpoint`, so a malformed URL is never echoed.
pub fn redacted_origin(url: &str) -> String {
    match reqwest::Url::parse(url) {
        Ok(u) if u.host_str().is_some() => {
            let host = u.host_str().unwrap_or_default();
            match u.port() {
                Some(port) => format!("{}://{host}:{port}", u.scheme()),
                None => format!("{}://{host}", u.scheme()),
            }
        }
        _ => "the A2A endpoint".to_owned(),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Result,
    Error,
}

/// What the start of a large answer shows: which of a non-null `result` or
/// `error` its top-level JSON object carries first (a key counts once its
/// value starts), and the top-level `id`, if it is in `prefix` whole.
#[derive(Debug, Default, PartialEq)]
struct Glimpse {
    outcome: Option<Outcome>,
    id: Option<Value>,
}

/// Read the top level of the JSON object at the start of `prefix` (an answer
/// possibly cut off) without parsing the whole.
fn top_level_glimpse(prefix: &[u8]) -> Glimpse {
    let mut seen = Glimpse::default();
    // Only an answer that is itself a JSON object counts: a page with an
    // object somewhere inside it (an inline script, say) does not.
    if prefix.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return seen;
    }
    let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
    let mut expect_key = false;
    let (mut start, mut key): (usize, Option<&[u8]>) = (0, None);
    let mut after_colon = false;
    let mut id_start: Option<usize> = None;
    for (i, &b) in prefix.iter().enumerate() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
                if depth == 1 && expect_key {
                    key = Some(&prefix[start..i]);
                    expect_key = false;
                }
            }
            continue;
        }
        if after_colon && !b.is_ascii_whitespace() {
            after_colon = false;
            let value_null = b == b'n';
            match key.take() {
                Some(b"error") if !value_null => {
                    seen.outcome = Some(Outcome::Error);
                    return seen;
                }
                Some(b"result") if !value_null && seen.outcome.is_none() => {
                    seen.outcome = Some(Outcome::Result);
                }
                Some(b"id") => id_start = Some(i),
                _ => {}
            }
        }
        let ends_value = depth == 1 && (b == b',' || b == b'}');
        if ends_value && let Some(s) = id_start.take() {
            seen.id = serde_json::from_slice(prefix[s..i].trim_ascii()).ok();
        }
        if seen.outcome == Some(Outcome::Result) && seen.id.is_some() {
            return seen;
        }
        match b {
            b'"' => {
                in_string = true;
                start = i + 1;
            }
            b'{' | b'[' => {
                depth += 1;
                expect_key = depth == 1 && b == b'{';
            }
            b'}' | b']' => depth = depth.saturating_sub(1),
            b',' if depth == 1 => expect_key = true,
            b':' if depth == 1 => after_colon = true,
            _ => {}
        }
    }
    seen
}

/// Which of `result` and `error` the start of a large answer shows.
#[cfg(test)]
fn top_level_outcome(prefix: &[u8]) -> Option<Outcome> {
    top_level_glimpse(prefix).outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_start_of_a_large_answer_shows_an_error_or_a_result() {
        let big = "x".repeat(100);
        let err = format!(r#"{{"jsonrpc":"2.0","id":"m","error":{{"code":1,"data":"{big}"#);
        assert_eq!(top_level_outcome(err.as_bytes()), Some(Outcome::Error));
        let ok = format!(r#"{{"jsonrpc":"2.0","error":null,"result":{{"error":1,"s":"{big}"#);
        assert_eq!(top_level_outcome(ok.as_bytes()), Some(Outcome::Result));
        let tricky = format!(r#"{{"id":"\"error\":1","result":{{"x":"{big}"#);
        assert_eq!(top_level_outcome(tricky.as_bytes()), Some(Outcome::Result));
        assert_eq!(top_level_outcome(br#"{"jsonrpc":"2.0","id":"m"#), None);
        // A null result, or a page that is not a JSON-RPC object, shows none.
        let null = format!(r#"{{"id":"m","result":null,"pad":"{big}"#);
        assert_eq!(top_level_outcome(null.as_bytes()), None);
        let page = format!("<!doctype html><html><body>{big}");
        assert_eq!(top_level_outcome(page.as_bytes()), None);
        let script = format!(r#"<html><script>var x = {{"result":{{"ok":1}}}}</script>{big}"#);
        assert_eq!(top_level_outcome(script.as_bytes()), None);
        // The top-level id is read, not one nested in the result.
        let with_id = format!(r#"{{"jsonrpc":"2.0","id":"m-1","result":{{"id":"x","s":"{big}"#);
        assert_eq!(
            top_level_glimpse(with_id.as_bytes()),
            Glimpse {
                outcome: Some(Outcome::Result),
                id: Some(json!("m-1"))
            }
        );
        let late_id = format!(r#"{{"result":{{"s":"{big}"}},"id":7}}"#);
        assert_eq!(top_level_glimpse(late_id.as_bytes()).id, Some(json!(7)));
    }
}
