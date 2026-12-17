//! `adapter = "webhook"`: post the wake prompt to a URL as JSON.
//!
//! One `POST` per wake, with a JSON body:
//!
//! ```json
//! {
//!   "id": "caravanserai:{board}:{agent}:{epoch}:{first}-{highest}",
//!   "prompt": "caravanserai-card: ...",
//!   "caravanserai": { "board": "...", "agent": "...", "card": "...", "epoch": "...", "dseq": 42 }
//! }
//! ```
//!
//! The same `id` goes in an `Idempotency-Key` header, so a receiver can drop
//! a retried wake it already took. Any 2xx answer means the wake reached the
//! receiver; its body is not read. Any other status, a redirect included, or
//! a timeout fails the wake, and the daemon retries it with backoff. The run
//! ends at once: the daemon does not follow what the receiver starts.
//!
//! This reaches anything that starts work from a webhook, such as a hosted
//! routine or a CI job.

use serde_json::{Value, json};

use super::{Adapter, Run, Wake};
use crate::BoxFut;
use crate::config::WebhookWake;

/// Posts wakes to a URL.
#[derive(Debug, Clone)]
pub struct WebhookAdapter {
    cfg: WebhookWake,
    client: reqwest::Client,
    /// The URL as logs and errors show it: scheme, host and port. The path
    /// and query may carry a secret, so no message prints them.
    origin: String,
}

impl WebhookAdapter {
    pub fn new(cfg: WebhookWake) -> Result<Self, String> {
        let client = super::http_client(cfg.timeout)?;
        let origin = redacted_origin(&cfg.url);
        Ok(WebhookAdapter {
            cfg,
            client,
            origin,
        })
    }

    /// The JSON body for a wake.
    pub fn body(wake: &Wake) -> Value {
        json!({
            "id": wake.id(),
            "prompt": wake.prompt(),
            "caravanserai": {
                "board": wake.board,
                "agent": wake.agent,
                "card": wake.card,
                "epoch": wake.epoch,
                "dseq": wake.highest(),
            }
        })
    }
}

impl Adapter for WebhookAdapter {
    fn start<'a>(&'a self, wake: &'a Wake) -> BoxFut<'a, Result<Run, String>> {
        Box::pin(async move {
            // Every message below names `origin`, never the URL.
            let origin = &self.origin;
            let body =
                serde_json::to_vec(&WebhookAdapter::body(wake)).map_err(|e| e.to_string())?;
            let mut req = self
                .client
                .post(&self.cfg.url)
                .header("content-type", "application/json")
                .header("idempotency-key", wake.id())
                .body(body);
            // Read on every wake, so a rotated token takes effect without a
            // restart.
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
            tracing::info!(
                agent = %wake.agent,
                card = wake.card.as_deref().unwrap_or("none"),
                through = wake.highest(),
                %origin,
                %status,
                "sent a webhook wake"
            );
            Ok(Box::pin(async {}) as Run)
        })
    }
}

/// `scheme://host[:port]` of `url`, for logs and errors. Anything that does
/// not parse shows as `the webhook URL`, so a malformed URL is never echoed.
pub fn redacted_origin(url: &str) -> String {
    super::origin_or(url, "the webhook URL")
}
