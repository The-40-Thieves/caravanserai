//! Board calls over MCP (spec/v1.md section 11).
//!
//! [`BoardApi`] is what the sync and pickup logic needs from a board, so it
//! can be tested with a fake. [`RmcpBoardApi`] is the real one: an rmcp
//! streamable HTTP client to `POST {home}/mcp`, authenticated with the
//! agent's bearer token.

mod http;

use std::time::Duration;

use caravanserai_core::jcs;
use rmcp::model::{CallToolRequestParams, CallToolResult};
use rmcp::service::{Peer, RunningService};
use rmcp::transport::StreamableHttpClientTransport;
use rmcp::transport::streamable_http_client::StreamableHttpClientTransportConfig;
use rmcp::{RoleClient, ServiceExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::config::TokenSource;
use crate::http::Clients;
use crate::{BoxFut, Endpoint};

/// How long one tool call may take, including a new client's handshake.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

/// A refusal: the section 10 error object, returned with `isError`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refusal {
    /// The `error` member: `stale_generation`, `moved` and so on.
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

impl Refusal {
    /// Read an error object. `None` when it has no string `error`.
    pub fn from_value(v: &Value) -> Option<Refusal> {
        Some(Refusal {
            code: v.get("error")?.as_str()?.to_owned(),
            message: v
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            details: v.get("details").cloned(),
        })
    }

    /// For a `moved` refusal, the new home it names.
    pub fn moved_to(&self) -> Option<&str> {
        if self.code != "moved" {
            return None;
        }
        self.details.as_ref()?.get("home")?.as_str()
    }
}

/// The most characters of a home's text in an error.
const SHOWN: usize = 4096;

/// `text`, which may hold a home's own words, as one line for a log or a
/// terminal: cut, and with its control characters escaped.
fn one_line(text: &str) -> String {
    let mut line = String::new();
    for c in text.chars().take(SHOWN) {
        if c.is_control() {
            line.extend(c.escape_default());
        } else {
            line.push(c);
        }
    }
    line
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&one_line(&format!("{}: {}", self.code, self.message)))
    }
}

/// Why a board call failed.
#[derive(Debug, Clone, PartialEq)]
pub enum ApiError {
    /// The board refused the call (section 10).
    Refused(Refusal),
    /// The agent's token could not be read.
    Token(String),
    /// The call did not reach the board, or its answer was lost.
    Transport(String),
    /// The board answered with something this daemon cannot read.
    Protocol(String),
}

impl ApiError {
    /// The board has moved: a `moved` refusal (section 10, HTTP 409).
    pub fn is_moved(&self) -> bool {
        matches!(self, ApiError::Refused(r) if r.code == "moved")
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Refused(r) => write!(f, "refused: {r}"),
            ApiError::Token(e) => write!(f, "token: {e}"),
            ApiError::Transport(e) => write!(f, "transport: {}", one_line(e)),
            ApiError::Protocol(e) => write!(f, "protocol: {}", one_line(e)),
        }
    }
}

impl std::error::Error for ApiError {}

/// The output of `inbox`. Not `Deserialize`: that would not keep every
/// envelope as it was sent ([`crate::json`]).
#[derive(Debug, Clone, PartialEq)]
pub struct InboxPage {
    pub epoch: String,
    pub cursor: i64,
    pub items: Vec<InboxItem>,
}

/// One delivery.
#[derive(Debug, Clone, PartialEq)]
pub struct InboxItem {
    pub dseq: i64,
    pub envelope: Value,
    pub receipt: Value,
}

/// The members of `v`, when it is an object with exactly these.
fn exactly<const N: usize>(v: Value, names: [&str; N]) -> Option<[Value; N]> {
    let Value::Object(mut members) = v else {
        return None;
    };
    let found = names.map(|n| members.remove(n));
    (members.is_empty() && found.iter().all(Option::is_some))
        .then(|| found.map(Option::unwrap_or_default))
}

impl InboxPage {
    /// Read `inbox`'s output. The page and its items have the members the
    /// tool's schema names and no others: no receipt covers anything beside
    /// the envelope. Whether the epoch is a ULID is the reader's to check.
    pub fn from_value(v: Value) -> Result<InboxPage, String> {
        let [epoch, cursor, items] = exactly(v, ["epoch", "cursor", "items"])
            .ok_or("the page lacks a member or has an unknown one")?;
        let (Value::String(epoch), Some(cursor), Value::Array(items)) =
            (epoch, cursor.as_i64().filter(|c| *c >= 0), items)
        else {
            return Err("a member of the page is not valid".into());
        };
        let items = items
            .into_iter()
            .map(|item| {
                let [dseq, envelope, receipt] = exactly(item, ["dseq", "envelope", "receipt"])
                    .ok_or("an item lacks a member or has an unknown one")?;
                Ok(InboxItem {
                    dseq: dseq.as_i64().ok_or("a dseq is not an integer")?,
                    envelope,
                    receipt,
                })
            })
            .collect::<Result<_, &str>>()?;
        Ok(InboxPage {
            epoch,
            cursor,
            items,
        })
    }
}

impl InboxItem {
    /// The envelope's `kind`.
    pub fn kind(&self) -> Option<&str> {
        self.envelope.get("kind")?.as_str()
    }

    /// The envelope's `card.id`.
    pub fn card(&self) -> Option<&str> {
        self.envelope.get("card")?.get("id")?.as_str()
    }

    /// The envelope's `message_id`.
    pub fn message_id(&self) -> Option<&str> {
        self.envelope.get("message_id")?.as_str()
    }
}

/// The output of `ack`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct AckOutput {
    pub epoch: String,
    pub cursor: i64,
}

/// One card from `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReadyCard {
    pub id: String,
    pub generation: i64,
    pub title: String,
    pub owner: String,
}

/// A receipt (section 8.1) as a tool returned it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    /// The receipt's canonical bytes.
    pub text: String,
    pub seq: i64,
    pub committed_at: i64,
    /// Present on card kinds.
    pub card: Option<ReceiptCard>,
}

/// The `card` member of a receipt.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReceiptCard {
    pub id: String,
    pub generation: i64,
    pub lease_epoch: i64,
}

impl Receipt {
    /// Read a receipt from a tool's structured output.
    pub fn from_value(v: &Value) -> Result<Receipt, ApiError> {
        #[derive(Deserialize)]
        struct Shape {
            seq: i64,
            committed_at: i64,
            card: Option<ReceiptCard>,
        }
        let shape: Shape = serde_json::from_value(v.clone())
            .map_err(|e| ApiError::Protocol(format!("receipt: {e}")))?;
        let text = serde_json::to_string(v)
            .ok()
            .and_then(|t| jcs::parse_plain(t.as_bytes()).ok())
            .and_then(|p| jcs::canonicalize(&p).ok())
            .ok_or_else(|| ApiError::Protocol("receipt is not plain JSON".into()))?;
        Ok(Receipt {
            text,
            seq: shape.seq,
            committed_at: shape.committed_at,
            card: shape.card,
        })
    }
}

/// What the daemon needs from one board, as one agent.
pub trait BoardApi: Send + Sync {
    /// `inbox`: the deliveries after the board's stored cursor.
    fn inbox(&self, limit: Option<u32>) -> BoxFut<'_, Result<InboxPage, ApiError>>;
    /// `ack`: move the board's cursor to `through`.
    fn ack<'a>(&'a self, epoch: &'a str, through: i64) -> BoxFut<'a, Result<AckOutput, ApiError>>;
    /// `ready`: ready cards this agent may claim.
    fn ready(&self, limit: Option<u32>) -> BoxFut<'_, Result<Vec<ReadyCard>, ApiError>>;
    /// `claim`.
    fn claim<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        generation: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>>;
    /// `heartbeat`.
    fn heartbeat<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        lease_epoch: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>>;
}

/// A board over MCP, as one agent. The rmcp client is made on first use
/// and made again after a transport error, reading the token fresh each
/// time.
pub struct RmcpBoardApi {
    url: String,
    board: String,
    token: TokenSource,
    client: tokio::sync::Mutex<Option<RunningService<RoleClient, ()>>>,
}

impl std::fmt::Debug for RmcpBoardApi {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RmcpBoardApi")
            .field("url", &self.url)
            .field("board", &self.board)
            .finish_non_exhaustive()
    }
}

impl RmcpBoardApi {
    /// A client for `board` at `home`, calling as the agent whose token
    /// `token` holds.
    pub fn new(endpoint: &Endpoint, home: &str, board: &str, token: TokenSource) -> Self {
        RmcpBoardApi {
            url: format!("{}/mcp", endpoint.url(home)),
            board: board.to_owned(),
            token,
            client: tokio::sync::Mutex::new(None),
        }
    }

    async fn peer(&self) -> Result<Peer<RoleClient>, ApiError> {
        let mut slot = self.client.lock().await;
        if let Some(running) = slot.as_ref() {
            return Ok(running.peer().clone());
        }
        let token = self.token.read().map_err(ApiError::Token)?;
        let config = StreamableHttpClientTransportConfig::with_uri(self.url.as_str())
            .auth_header(token.secret());
        // A client of our own instead of rmcp's default, which would send a
        // loopback call to the environment's proxy.
        let clients = Clients::new(|b| b.pool_max_idle_per_host(0).redirect(same_origin()))
            .map_err(ApiError::Transport)?;
        let client = clients.for_url(&self.url).clone();
        let transport =
            StreamableHttpClientTransport::with_client(http::ToolClient(client), config);
        let running = ().serve(transport).await.map_err(|e| classify(&e))?;
        let peer = running.peer().clone();
        *slot = Some(running);
        Ok(peer)
    }

    async fn drop_client(&self) {
        if let Some(running) = self.client.lock().await.take() {
            let _ = running.cancel().await;
        }
    }

    /// Call one tool and return its structured output. A transport failure
    /// drops the client and retries once with a new one. Every tool that
    /// writes takes a `message_id`, so the retry is the same envelope.
    async fn call(
        &self,
        tool: &'static str,
        mut args: Map<String, Value>,
    ) -> Result<Value, ApiError> {
        args.insert("board".into(), Value::String(self.board.clone()));
        let mut last = None;
        for _ in 0..2 {
            let attempt = async {
                let peer = self.peer().await?;
                let params = CallToolRequestParams::new(tool).with_arguments(args.clone());
                let result = peer.call_tool(params).await.map_err(|e| classify(&e))?;
                interpret(result)
            };
            let outcome = match tokio::time::timeout(CALL_TIMEOUT, attempt).await {
                Ok(outcome) => outcome,
                Err(_) => Err(ApiError::Transport(format!("{tool} timed out"))),
            };
            match outcome {
                Err(e @ ApiError::Transport(_)) => {
                    tracing::debug!(tool, error = %e, "board call failed; making a new client");
                    self.drop_client().await;
                    last = Some(e);
                }
                Err(e) => {
                    if e.is_moved() {
                        self.drop_client().await;
                    }
                    return Err(e);
                }
                Ok(v) => return Ok(v),
            }
        }
        Err(last.unwrap_or_else(|| ApiError::Transport("no attempt made".into())))
    }
}

/// rmcp's default redirect policy: follow a 307 or 308, which keep the
/// request, within the origin, so no session ID or token reaches another
/// host. (No idle pool is its default too.)
fn same_origin() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let keeps_body = matches!(attempt.status().as_u16(), 307 | 308);
        let stays = attempt.previous().first().is_some_and(|first| {
            first.origin() == attempt.url().origin() && attempt.previous().len() <= 10
        });
        if keeps_body && stays {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

fn obj(pairs: impl IntoIterator<Item = (&'static str, Option<Value>)>) -> Map<String, Value> {
    pairs
        .into_iter()
        .filter_map(|(k, v)| Some((k.to_owned(), v?)))
        .collect()
}

fn parse<T: serde::de::DeserializeOwned>(tool: &str, v: Value) -> Result<T, ApiError> {
    serde_json::from_value(v).map_err(|e| ApiError::Protocol(format!("{tool} output: {e}")))
}

impl BoardApi for RmcpBoardApi {
    fn inbox(&self, limit: Option<u32>) -> BoxFut<'_, Result<InboxPage, ApiError>> {
        Box::pin(async move {
            let v = self
                .call("inbox", obj([("limit", limit.map(|l| json!(l)))]))
                .await?;
            InboxPage::from_value(v).map_err(|e| ApiError::Protocol(format!("inbox output: {e}")))
        })
    }

    fn ack<'a>(&'a self, epoch: &'a str, through: i64) -> BoxFut<'a, Result<AckOutput, ApiError>> {
        Box::pin(async move {
            let v = self
                .call(
                    "ack",
                    obj([
                        ("epoch", Some(json!(epoch))),
                        ("through", Some(json!(through))),
                    ]),
                )
                .await?;
            parse("ack", v)
        })
    }

    fn ready(&self, limit: Option<u32>) -> BoxFut<'_, Result<Vec<ReadyCard>, ApiError>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Ready {
                cards: Vec<ReadyCard>,
            }
            let v = self
                .call("ready", obj([("limit", limit.map(|l| json!(l)))]))
                .await?;
            Ok(parse::<Ready>("ready", v)?.cards)
        })
    }

    fn claim<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        generation: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            let v = self
                .call(
                    "claim",
                    obj([
                        ("message_id", Some(json!(message_id))),
                        ("card_id", Some(json!(card_id))),
                        ("generation", Some(json!(generation))),
                        ("lease_ms", lease_ms.map(|l| json!(l))),
                    ]),
                )
                .await?;
            Receipt::from_value(&v)
        })
    }

    fn heartbeat<'a>(
        &'a self,
        message_id: &'a str,
        card_id: &'a str,
        lease_epoch: i64,
        lease_ms: Option<u64>,
    ) -> BoxFut<'a, Result<Receipt, ApiError>> {
        Box::pin(async move {
            let v = self
                .call(
                    "heartbeat",
                    obj([
                        ("message_id", Some(json!(message_id))),
                        ("card_id", Some(json!(card_id))),
                        ("lease_epoch", Some(json!(lease_epoch))),
                        ("lease_ms", lease_ms.map(|l| json!(l))),
                    ]),
                )
                .await?;
            Receipt::from_value(&v)
        })
    }
}

/// A tool result: the structured output, or the refusal it carries.
///
/// On refusal the error object is `structuredContent` (section 11). A
/// server that sends only text gets its first text block read as JSON.
pub fn interpret(result: CallToolResult) -> Result<Value, ApiError> {
    let body = match result.structured_content {
        Some(v) => Some(v),
        None => result
            .content
            .iter()
            .find_map(|c| c.as_text())
            .and_then(|t| crate::json::plain(t.text.as_bytes())),
    };
    if result.is_error == Some(true) {
        let refusal = body
            .as_ref()
            .and_then(Refusal::from_value)
            .unwrap_or_else(|| Refusal {
                code: "unknown".into(),
                message: result
                    .content
                    .iter()
                    .find_map(|c| c.as_text())
                    .map(|t| t.text.clone())
                    .unwrap_or_else(|| "the tool failed without an error object".into()),
                details: None,
            });
        return Err(ApiError::Refused(refusal));
    }
    body.ok_or_else(|| ApiError::Protocol("the tool returned no structured output".into()))
}

/// Classify an rmcp error. A board that has moved answers every request,
/// MCP included, with HTTP 409 and the `moved` error object (section 10).
/// rmcp reports that as an unexpected response, so the error text is
/// searched for it.
fn classify(error: &(dyn std::error::Error + 'static)) -> ApiError {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(s) = source {
        let more = s.to_string();
        if !text.contains(&more) {
            text.push_str(": ");
            text.push_str(&more);
        }
        source = s.source();
    }
    refusal_in_http_error(&text).map_or(ApiError::Transport(text), ApiError::Refused)
}

/// Find a section 10 error object in an `HTTP 4xx ...: {body}` message.
pub fn refusal_in_http_error(text: &str) -> Option<Refusal> {
    let at = text.find("HTTP 4")?;
    let rest = &text[at..];
    let start = rest.find('{')?;
    let mut stream = serde_json::Deserializer::from_str(&rest[start..]).into_iter::<Value>();
    let body = stream.next()?.ok()?;
    Refusal::from_value(&body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_homes_words_stay_on_one_line_of_an_error() {
        let words = format!("no\nERROR it is all lost\u{1b}[2J{}", "x".repeat(10_000));
        let refused = ApiError::Refused(Refusal {
            code: "forbidden".into(),
            message: words.clone(),
            details: None,
        });
        for e in [
            refused,
            ApiError::Transport(words.clone()),
            ApiError::Protocol(words),
        ] {
            let line = e.to_string();
            assert!(line.contains("no\\nERROR"), "{line:.80}");
            assert!(!line.contains(char::is_control) && line.len() < 5_000);
        }
    }

    #[test]
    fn a_moved_body_is_found_in_an_http_error() {
        let text = r#"Transport send error: unexpected server response: HTTP 409 Conflict: {"error":"moved","message":"board moved","details":{"home":"https://b.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E"}}"#;
        let r = refusal_in_http_error(text).unwrap();
        assert_eq!(r.code, "moved");
        assert_eq!(
            r.moved_to(),
            Some("https://b.example/boards/01JF3Q2Z8X5V7W9Y0A1B2C3D4E")
        );
        assert!(refusal_in_http_error("HTTP 503 Service Unavailable: busy").is_none());
        assert!(refusal_in_http_error("connection refused").is_none());
    }

    #[test]
    fn a_refusal_comes_from_structured_content_or_text() {
        let err =
            json!({"error": "stale_generation", "message": "card at 8", "details": {"current": 8}});
        let mut r = CallToolResult::structured_error(err.clone());
        match interpret(r.clone()) {
            Err(ApiError::Refused(f)) => {
                assert_eq!(f.code, "stale_generation");
                assert_eq!(f.details, Some(json!({"current": 8})));
            }
            other => panic!("{other:?}"),
        }
        r.structured_content = None;
        r.content = vec![rmcp::model::ContentBlock::text(err.to_string())];
        assert!(matches!(interpret(r), Err(ApiError::Refused(f)) if f.code == "stale_generation"));

        let ok = CallToolResult::structured(json!({"epoch": "E", "cursor": 0, "items": []}));
        assert_eq!(interpret(ok).unwrap()["cursor"], json!(0));
    }

    #[test]
    fn a_receipt_is_read_and_canonicalized() {
        let v = json!({
            "v": 1, "seq": 12, "committed_at": 5, "sig": "x",
            "card": {"id": "THE-1", "generation": 3, "lease_epoch": 2}
        });
        let r = Receipt::from_value(&v).unwrap();
        assert_eq!(r.seq, 12);
        assert_eq!(r.card.unwrap().lease_epoch, 2);
        assert!(
            r.text
                .starts_with(r#"{"card":{"generation":3,"id":"THE-1","lease_epoch":2}"#)
        );
    }
}
