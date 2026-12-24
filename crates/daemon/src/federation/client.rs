//! The client side of federation: a board whose home is `iroh:<key_id>`
//! (spec/v1.md section 12.5).
//!
//! [`IrohBoardApi`] is the [`BoardApi`] for one agent on such a board. Its
//! reads (`inbox`, `ack`, `ready`) are `query` frames and its writes
//! (`claim`, `heartbeat`) are `forward` frames carrying the envelope the
//! home's MCP tool would have built. The home runs peer policy for this
//! machine and the agent, in place of a token.
//!
//! A home that cannot be reached is a transport error: nothing is stored or
//! queued (section 12.5, "Unreachable home"), and the caller retries with
//! the same bytes.
//!
//! [`EventRouter`] turns the `event` frames a home sends into wakes for the
//! agent's syncer, accepting them only from the board's current home.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use caravanserai_core::federation::{
    Frame, FrameType, QueryTool, forward_body, home_query_body, query_body,
};
use caravanserai_core::{hash, jcs};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::Notify;

use super::transport::{Federation, RequestError};
use super::{from_json, to_json};
use crate::BoxFut;
use crate::api::{AckOutput, ApiError, BoardApi, InboxPage, ReadyCard, Receipt, Refusal};
use crate::home::HomeFetcher;

/// One agent on a board whose home is a machine reached over iroh.
#[derive(Debug, Clone)]
pub struct IrohBoardApi {
    federation: Arc<Federation>,
    /// The home machine's `key_id`.
    home: String,
    board: String,
    /// The board key from the ticket, for check 8.
    board_key: String,
    agent: String,
}

impl IrohBoardApi {
    pub fn new(
        federation: Arc<Federation>,
        home: &str,
        board: &str,
        board_key: &str,
        agent: &str,
    ) -> Self {
        IrohBoardApi {
            federation,
            home: home.to_owned(),
            board: board.to_owned(),
            board_key: board_key.to_owned(),
            agent: agent.to_owned(),
        }
    }

    async fn send(&self, kind: FrameType, body: jcs::Value) -> Result<Value, ApiError> {
        let frame = self
            .federation
            .request(&self.home, &self.board, kind, body, &self.board_key)
            .await
            .map_err(|e| match e {
                RequestError::Unreachable(e) => {
                    ApiError::Transport(format!("home unreachable: {e}"))
                }
                RequestError::Dropped(e) => ApiError::Protocol(e),
            })?;
        match frame.reply() {
            Some(Ok(v)) => to_json(v).ok_or_else(|| ApiError::Protocol("reply is not JSON".into())),
            Some(Err(e)) => {
                let e = to_json(e).unwrap_or_default();
                Err(ApiError::Refused(Refusal::from_value(&e).unwrap_or_else(
                    || Refusal {
                        code: "unknown".into(),
                        message: "the home refused without an error object".into(),
                        details: None,
                    },
                )))
            }
            None => Err(ApiError::Protocol("the reply carries nothing".into())),
        }
    }

    /// The board this API reaches.
    pub fn board(&self) -> &str {
        &self.board
    }

    /// The board key its receipts are checked against.
    pub(crate) fn board_key(&self) -> &str {
        &self.board_key
    }

    /// The agent this API speaks for.
    pub(crate) fn agent(&self) -> &str {
        &self.agent
    }

    /// Forward `envelope` (plain JSON) for this agent: the home's receipt as
    /// JSON, or its refusal. The receipt has to be for this envelope: the
    /// board key signs one for every write, so its signature alone would let
    /// a home answer with another's.
    pub(crate) async fn forward(&self, envelope: jcs::Value) -> Result<Value, ApiError> {
        let envelope = stored(envelope, &self.agent);
        let hash = hash(&envelope);
        let receipt = self
            .send(FrameType::Forward, forward_body(&self.agent, envelope))
            .await?;
        if receipt["envelope"] != hash.as_str() || receipt["sender"] != self.agent.as_str() {
            return Err(ApiError::Protocol(
                "the receipt is for another envelope".into(),
            ));
        }
        Ok(receipt)
    }

    /// Run `tool` at the home for this agent: its output as JSON, or its
    /// refusal.
    pub(crate) async fn query(
        &self,
        tool: QueryTool,
        args: Map<String, Value>,
    ) -> Result<Value, ApiError> {
        let args = from_json(&Value::Object(args))
            .ok_or_else(|| ApiError::Protocol("arguments are not plain JSON".into()))?;
        self.send(FrameType::Query, query_body(&self.agent, tool, args))
            .await
    }

    /// A card write, as the home's MCP tool builds it (section 11).
    async fn card_write(
        &self,
        kind: &str,
        message_id: &str,
        card: Value,
        lease_ms: Option<u64>,
    ) -> Result<Receipt, ApiError> {
        let mut payload = Map::new();
        if let Some(l) = lease_ms {
            payload.insert("lease_ms".into(), json!(l));
        }
        let envelope = json!({
            "v": 1,
            "board": self.board,
            "message_id": message_id,
            "recipient": "@board",
            "kind": kind,
            "card": card,
            "payload": payload,
        });
        let envelope = from_json(&envelope)
            .ok_or_else(|| ApiError::Protocol("envelope is not plain JSON".into()))?;
        let receipt = self.forward(envelope).await?;
        Receipt::from_value(&receipt)
    }
}

/// The envelope as the home stores and hashes it: with its `sender`
/// (section 4). One that names another sender is left as it is, for the home
/// to refuse.
fn stored(envelope: jcs::Value, agent: &str) -> jcs::Value {
    match envelope {
        jcs::Value::Object(mut members) => {
            if !members.iter().any(|(k, _)| k == "sender") {
                members.push(("sender".into(), jcs::Value::String(agent.into())));
            }
            jcs::Value::Object(members)
        }
        other => other,
    }
}

fn parse<T: serde::de::DeserializeOwned>(tool: &str, v: Value) -> Result<T, ApiError> {
    serde_json::from_value(v).map_err(|e| ApiError::Protocol(format!("{tool} output: {e}")))
}

fn limit_args(limit: Option<u32>) -> Map<String, Value> {
    let mut m = Map::new();
    if let Some(l) = limit {
        m.insert("limit".into(), json!(l));
    }
    m
}

impl BoardApi for IrohBoardApi {
    fn inbox(&self, limit: Option<u32>) -> BoxFut<'_, Result<InboxPage, ApiError>> {
        Box::pin(async move {
            let v = self.query(QueryTool::Inbox, limit_args(limit)).await?;
            InboxPage::from_value(v).map_err(|e| ApiError::Protocol(format!("inbox output: {e}")))
        })
    }

    fn ack<'a>(&'a self, epoch: &'a str, through: i64) -> BoxFut<'a, Result<AckOutput, ApiError>> {
        Box::pin(async move {
            let mut args = Map::new();
            args.insert("epoch".into(), json!(epoch));
            args.insert("through".into(), json!(through));
            let v = self.query(QueryTool::Ack, args).await?;
            parse("ack", v)
        })
    }

    fn ready(&self, limit: Option<u32>) -> BoxFut<'_, Result<Vec<ReadyCard>, ApiError>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Ready {
                cards: Vec<ReadyCard>,
            }
            let v = self.query(QueryTool::Ready, limit_args(limit)).await?;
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
            self.card_write(
                "card.claim",
                message_id,
                json!({"id": card_id, "generation": generation}),
                lease_ms,
            )
            .await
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
            self.card_write(
                "card.heartbeat",
                message_id,
                json!({"id": card_id, "lease_epoch": lease_epoch}),
                lease_ms,
            )
            .await
        })
    }
}

/// Ask machine `home` for the newest home record it holds for `board`:
/// a `query` for `home`. The record has passed check 8 (it verifies against
/// `board_key`); its canonical text is returned.
pub async fn home_record(
    federation: &Federation,
    home: &str,
    board: &str,
    board_key: &str,
) -> Result<String, String> {
    let frame = federation
        .request(home, board, FrameType::Query, home_query_body(), board_key)
        .await
        .map_err(|e| e.to_string())?;
    match frame.reply() {
        Some(Ok(record)) => jcs::canonicalize(record).map_err(|e| e.to_string()),
        Some(Err(e)) => Err(format!(
            "the home refused: {}",
            to_json(e).map(|v| v.to_string()).unwrap_or_default()
        )),
        None => Err("the reply carries nothing".into()),
    }
}

/// A [`HomeFetcher`] that asks an iroh home over iroh (a `query` for
/// `home`) and hands every other home to `inner`.
pub struct FederatedFetcher {
    pub inner: Arc<dyn HomeFetcher>,
    /// Started on the first iroh home it is asked about.
    pub federation: crate::daemon::FederationSlot,
}

impl HomeFetcher for FederatedFetcher {
    fn fetch_record<'a>(
        &'a self,
        home: &'a str,
        board: &'a str,
        board_key: &'a str,
    ) -> BoxFut<'a, Result<String, String>> {
        Box::pin(async move {
            match super::iroh_home(home) {
                Some(key) => match self.federation.get().await {
                    Some(f) => home_record(&f.federation, key, board, board_key).await,
                    None => Err("an iroh home, and this daemon has no iroh endpoint".into()),
                },
                None => self.inner.fetch_record(home, board, board_key).await,
            }
        })
    }
}

/// A `(board, agent)` pair.
type Route = (String, String);

/// Where `event` frames go: one wake per `(board, agent)`, accepted only
/// from the machine registered as that board's home.
#[derive(Debug, Default)]
pub struct EventRouter {
    routes: Mutex<HashMap<Route, (String, Arc<Notify>)>>,
}

impl EventRouter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Wake `wake` on events for `agent` on `board` sent by machine `home`.
    /// Replaces an earlier registration for the pair.
    pub fn register(&self, board: &str, agent: &str, home: &str, wake: Arc<Notify>) {
        self.routes.lock().expect("routes lock").insert(
            (board.to_owned(), agent.to_owned()),
            (home.to_owned(), wake),
        );
    }

    pub fn unregister(&self, board: &str, agent: &str) {
        self.routes
            .lock()
            .expect("routes lock")
            .remove(&(board.to_owned(), agent.to_owned()));
    }

    /// Route one checked `event` frame. `false` when nobody takes it.
    pub fn deliver(&self, frame: &Frame) -> bool {
        let recipient = match &frame.body {
            jcs::Value::Object(m) => {
                m.iter()
                    .find(|(k, _)| k == "recipient")
                    .and_then(|(_, v)| match v {
                        jcs::Value::String(s) => Some(s.clone()),
                        _ => None,
                    })
            }
            _ => None,
        };
        let Some(agent) = recipient else { return false };
        let routes = self.routes.lock().expect("routes lock");
        match routes.get(&(frame.board.clone(), agent)) {
            Some((home, wake)) if *home == frame.from => {
                wake.notify_one();
                true
            }
            _ => false,
        }
    }
}

/// Both sides in one [`super::transport::Handler`]: requests go to the
/// home service, events to the router.
pub struct Node {
    pub home: Arc<super::home::HomeService>,
    pub events: Arc<EventRouter>,
}

impl super::transport::Handler for Node {
    fn request(&self, frame: Frame) -> BoxFut<'_, Option<jcs::Value>> {
        Box::pin(async move { self.home.request(&frame).await })
    }

    fn event(&self, frame: Frame) -> BoxFut<'_, ()> {
        Box::pin(async move {
            if !self.events.deliver(&frame) {
                tracing::debug!(board = %frame.board, from = %frame.from, "dropped a wake event nobody here reads");
            }
        })
    }

    fn sweep(&self) {
        self.home.sweep();
    }
}
