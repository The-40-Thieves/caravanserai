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

/// Sends wakes as A2A messages.
#[derive(Debug, Clone)]
pub struct A2aAdapter {
    cfg: A2aWake,
    client: reqwest::Client,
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
        Ok(A2aAdapter { cfg, client })
    }

    /// The JSON-RPC request for a wake.
    pub fn request(wake: &Wake) -> Value {
        json!({
            "jsonrpc": "2.0",
            "id": crate::pickup::message_id(),
            "method": "SendMessage",
            "params": {
                "message": {
                    "messageId": crate::pickup::message_id(),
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
            let body = serde_json::to_vec(&A2aAdapter::request(wake)).map_err(|e| e.to_string())?;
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
            let response = req.send().await.map_err(|e| format!("POST {url}: {e}"))?;
            let status = response.status();
            let bytes = response
                .bytes()
                .await
                .map_err(|e| format!("POST {url}: {e}"))?;
            if !status.is_success() {
                return Err(format!("POST {url}: HTTP {status}"));
            }
            let answer: Value = serde_json::from_slice(&bytes)
                .map_err(|_| format!("POST {url}: the answer is not JSON"))?;
            // Some servers send `"error": null` beside a result.
            if let Some(err) = answer.get("error").filter(|e| !e.is_null()) {
                let message = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("no message");
                let code = err.get("code").and_then(Value::as_i64).unwrap_or(0);
                return Err(format!("POST {url}: A2A error {code}: {message}"));
            }
            if answer.get("result").is_none_or(Value::is_null) {
                return Err(format!("POST {url}: the answer has no result"));
            }
            tracing::info!(
                agent = %wake.agent,
                card = wake.card.as_deref().unwrap_or("none"),
                through = wake.highest(),
                %url,
                "sent an A2A wake"
            );
            Ok(Box::pin(async {}) as Run)
        })
    }
}
