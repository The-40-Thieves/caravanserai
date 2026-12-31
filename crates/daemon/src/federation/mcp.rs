//! The board's MCP server, answered by the daemon for an agent whose board's
//! home is a machine reached over iroh (spec/v1.md sections 11 and 12.5).
//!
//! An HTTPS home serves its own MCP endpoint, and the daemon's proxy only
//! swaps a session's secret for the agent's token. An iroh home has no
//! endpoint this machine can reach, and the agent has no token there, so the
//! daemon terminates MCP itself. [`IrohMcp`] answers `initialize`, `ping`,
//! `tools/list` and `tools/call` for one agent on one board, with the same
//! eleven tools, schemas and results as `packages/core/src/tools.ts`:
//!
//! * `send` and the card tools (`claim`, `heartbeat`, `transition`, `link`)
//!   are `forward` frames carrying the envelope the home's tool would build.
//! * `inbox`, `ack`, `ready`, `get_card`, `list_cards` and `whoami` are
//!   `query` frames.
//!
//! The home checks peer policy for this machine and the agent instead of a
//! token. A call naming another board is refused with `wrong_board`. A home
//! that does not answer gives the refusal `home_unreachable` (section 12.5):
//! nothing is stored or queued, and the agent retries with the same bytes.
//!
//! The agent acts on what `inbox` returns, so each delivery's receipt is
//! checked as for the daemon's own reads ([`crate::receipts`]) before the
//! agent gets the page. One bad receipt fails the call.

use std::sync::OnceLock;

use caravanserai_core::federation::QueryTool;
use caravanserai_core::{is_card_role, is_card_state, is_id, jcs};
use serde_json::{Map, Value, json};

use super::client::IrohBoardApi;
use crate::BoxFut;
use crate::api::ApiError;
use crate::store::Store;

/// MCP protocol versions this server speaks, newest first. A client asking
/// for another gets the newest, as the MCP SDK does.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// The tool names, in the order `tools.ts` lists them.
pub const TOOL_NAMES: [&str; 11] = [
    "send",
    "inbox",
    "ack",
    "ready",
    "get_card",
    "list_cards",
    "claim",
    "heartbeat",
    "transition",
    "link",
    "whoami",
];

/// The server instructions, and each tool's description and annotations: the
/// file `tools.ts` reads too.
const TOOL_TEXT: &str = include_str!("../../../../spec/tool-text.json");

/// What `initialize` tells a session's model: how to work on a board, then
/// who it is, as `serverInstructions` in `tools.ts` builds it. Both ids were
/// checked against the spec's grammar when the config was read.
fn instructions(agent: &str, board: &str) -> Result<String, String> {
    let text: Value =
        serde_json::from_str(TOOL_TEXT).map_err(|e| format!("tool-text.json: {e}"))?;
    let lines = text["instructions"]
        .as_array()
        .and_then(|lines| lines.iter().map(Value::as_str).collect::<Option<Vec<_>>>())
        .ok_or("tool-text.json has no instructions")?;
    let identity = text["identity_on_board"]
        .as_str()
        .ok_or("tool-text.json has no identity_on_board")?
        .replace("{board}", board)
        .replace("{agent}", agent);
    Ok(format!("{}\n\n{identity}", lines.join("\n")))
}

/// Required and optional argument names, as `tools.ts` checks them.
fn keys(tool: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match tool {
        "send" => (&["envelope"], &[]),
        "inbox" => (&["board"], &["limit", "wait_ms", "seen"]),
        "ready" => (&["board"], &["limit"]),
        "get_card" => (&["board", "card_id"], &[]),
        "list_cards" => (&["board"], &["role", "state", "after", "limit"]),
        "whoami" => (&["board"], &[]),
        "ack" => (&["board", "epoch", "through"], &[]),
        "claim" => (
            &["board", "message_id", "card_id", "generation"],
            &["lease_ms"],
        ),
        "heartbeat" => (
            &["board", "message_id", "card_id", "lease_epoch"],
            &["lease_ms"],
        ),
        "transition" => (
            &["board", "message_id", "card_id", "generation", "to"],
            &["lease_epoch", "awaiting", "reason"],
        ),
        "link" => (
            &[
                "board",
                "message_id",
                "card_id",
                "generation",
                "prerequisite",
            ],
            &["on_failure"],
        ),
        _ => (&[], &[]),
    }
}

/// The refusal for the first of `args` that `tool` does not take, if any.
pub(crate) fn unknown_argument(tool: &str, args: &Map<String, Value>) -> Option<Value> {
    let (required, optional) = keys(tool);
    let known = |k: &str| required.contains(&k) || optional.contains(&k);
    let key = args.keys().find(|k| !known(k))?;
    Some(json!({
        "error": "bad_request",
        "message": format!("unknown argument {key}"),
        "details": {"path": key},
    }))
}

/// What an agent does after each refusal: the file `tools.ts` reads too.
const ERROR_RETRY: &str = include_str!("../../../../spec/error-retry.json");

/// The three classes: repeat the call, correct it first, or not send it again.
const RETRIES: [&str; 3] = ["same", "changed", "no"];

/// The class of a refusal (spec section 10), or `None` for a code that the
/// section does not have. As `retryClass` in `tools.ts`.
fn retry_class(code: &str, details: Option<&Map<String, Value>>) -> Option<&'static str> {
    static TABLE: OnceLock<Value> = OnceLock::new();
    // Compiled in, so this fails only on a broken build; the unit tests read it.
    let table = TABLE
        .get_or_init(|| serde_json::from_str(ERROR_RETRY).expect("the table of retries is JSON"));
    let unless = table["unless"].get(code).and_then(Value::as_object);
    let other = unless.into_iter().flatten().find_map(|(member, values)| {
        let value = details?.get(member)?.as_str()?;
        values.get(value)?.as_str()
    });
    other.or_else(|| table["codes"].get(code)?.as_str())
}

/// Set `details.retry` of a refusal. One of the three classes that is there
/// already stays, as the home knows its own refusal best.
fn mark_retry(refusal: &mut Value) {
    let Some(refusal) = refusal.as_object_mut() else {
        return;
    };
    let details = match refusal.get("details") {
        None => None,
        Some(Value::Object(details)) => Some(details),
        Some(_) => return,
    };
    let given = details.and_then(|d| d.get("retry")).and_then(Value::as_str);
    if given.is_some_and(|r| RETRIES.contains(&r)) {
        return;
    }
    let code = refusal.get("error").and_then(Value::as_str);
    let Some(class) = code.and_then(|code| retry_class(code, details)) else {
        return;
    };
    let details = refusal.entry("details").or_insert_with(|| json!({}));
    if let Some(details) = details.as_object_mut() {
        details.insert("retry".into(), json!(class));
    }
}

/// A tool call's result. structuredContent is for clients that read it; the
/// same JSON as text for those that do not. Every refusal that the daemon
/// gives an agent goes through here, whether its own or one from a frame, and
/// gets its `details.retry`. An HTTPS home's own answers do not: they are
/// passed on as they are.
pub(crate) fn tool_result(mut structured: Value, is_error: bool) -> Value {
    if is_error {
        mark_retry(&mut structured);
    }
    let mut result = json!({
        "content": [{"type": "text", "text": structured.to_string()}],
        "structuredContent": structured,
    });
    if is_error {
        result["isError"] = json!(true);
    }
    result
}

const SCHEMA_FILES: [(&str, &str); 3] = [
    (
        "common.schema.json",
        include_str!("../../../../spec/schemas/common.schema.json"),
    ),
    (
        "receipt.schema.json",
        include_str!("../../../../spec/schemas/receipt.schema.json"),
    ),
    (
        "tools.schema.json",
        include_str!("../../../../spec/schemas/tools.schema.json"),
    ),
];

fn schema_file(name: &str) -> Result<Value, String> {
    let (_, text) = SCHEMA_FILES
        .iter()
        .find(|(n, _)| *n == name)
        .ok_or_else(|| format!("unknown schema file {name}"))?;
    serde_json::from_str(text).map_err(|e| format!("{name}: {e}"))
}

fn pointer(doc: &Value, path: &str) -> Result<Value, String> {
    let mut node = doc;
    for part in path.split('/').filter(|p| !p.is_empty()) {
        let part = part.replace("~1", "/").replace("~0", "~");
        node = node
            .get(&part)
            .ok_or_else(|| format!("unresolved $ref {path}"))?;
    }
    match node {
        Value::Object(_) => Ok(node.clone()),
        _ => Err(format!("unresolved $ref {path}")),
    }
}

/// Inline every `$ref`, so each tool schema stands alone, as `tools.ts`
/// does: MCP clients get one schema per tool and cannot fetch the spec's
/// other files.
fn inline(node: &Value, file: &str, seen: &[String]) -> Result<Value, String> {
    match node {
        Value::Array(items) => items
            .iter()
            .map(|n| inline(n, file, seen))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        Value::Object(obj) => {
            if let Some(Value::String(r)) = obj.get("$ref") {
                let (target, frag) = r.split_once('#').unwrap_or((r.as_str(), ""));
                let next = if target.is_empty() { file } else { target };
                let key = format!("{next}#{frag}");
                if seen.contains(&key) {
                    return Err(format!("recursive $ref {key}"));
                }
                let doc = schema_file(next)?;
                let target = if frag.is_empty() {
                    doc
                } else {
                    pointer(&doc, frag)?
                };
                let mut deeper = seen.to_vec();
                deeper.push(key);
                let Value::Object(mut out) = inline(&target, next, &deeper)? else {
                    return Err(format!("$ref {r} is not an object"));
                };
                let mut siblings = obj.clone();
                siblings.remove("$ref");
                if let Value::Object(s) = inline(&Value::Object(siblings), file, seen)? {
                    out.extend(s);
                }
                return Ok(Value::Object(out));
            }
            let mut out = Map::new();
            for (k, v) in obj {
                // Per-file identifiers make no sense once inlined.
                if matches!(k.as_str(), "$id" | "$schema" | "$defs") {
                    continue;
                }
                out.insert(k.clone(), inline(v, file, seen)?);
            }
            Ok(Value::Object(out))
        }
        other => Ok(other.clone()),
    }
}

fn build_tools() -> Result<Value, String> {
    let tools = schema_file("tools.schema.json")?;
    let text: Value =
        serde_json::from_str(TOOL_TEXT).map_err(|e| format!("tool-text.json: {e}"))?;
    let defs = tools.get("$defs").ok_or("tools.schema.json has no $defs")?;
    let refusal = defs
        .get("refusal")
        .ok_or("tools.schema.json has no refusal")?;
    let refusal = inline(refusal, "tools.schema.json", &[])?;
    let mut out = Vec::new();
    for name in TOOL_NAMES {
        let def = |suffix: &str| {
            let key = format!("{name}_{suffix}");
            let schema = defs
                .get(&key)
                .ok_or_else(|| format!("tools.schema.json has no {key}"))?;
            inline(schema, "tools.schema.json", &[])
        };
        let short = defs.get(format!("{name}_output_advertised")).is_some();
        let output = def(if short { "output_advertised" } else { "output" })?;
        out.push(json!({
            "name": name,
            "description": text["tools"][name]["description"],
            "annotations": text["tools"][name]["annotations"],
            "inputSchema": def("input")?,
            // A refusal is structuredContent too, and some clients check that
            // against outputSchema as well. Both are short forms where the
            // full schema is long, as in `tools.ts`.
            "outputSchema": {"type": "object", "anyOf": [output, refusal.clone()]},
        }));
    }
    Ok(Value::Array(out))
}

/// The eleven tool definitions, with the spec's schemas inlined.
pub fn tool_definitions() -> &'static Value {
    static TOOLS: OnceLock<Value> = OnceLock::new();
    TOOLS.get_or_init(|| {
        // The schemas are compiled in, so this fails only on a broken build;
        // the unit tests build them.
        build_tools().expect("the spec's tool schemas inline")
    })
}

/// The largest stored envelope, in canonical bytes (spec section 3.1).
const MAX_ENVELOPE_BYTES: usize = 262_144;

/// An MCP server answered in this process, one JSON-RPC message at a time.
pub trait LocalMcp: Send + Sync {
    /// The answer to one message, or `None` for a notification or a
    /// response.
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>>;
}

/// The board's MCP server for one agent on one board with an iroh home.
#[derive(Debug, Clone)]
pub struct IrohMcp {
    api: IrohBoardApi,
    /// Where the receipts seen before are, for the checks that compare them.
    store: Option<Store>,
}

/// A tool outcome: the structuredContent, and whether it is a refusal. `Err`
/// is a failure that is not a refusal (a JSON-RPC internal error).
type Outcome = Result<(Value, bool), String>;

fn refusal(code: &str, message: impl Into<String>, details: Option<Value>) -> Outcome {
    let mut body = json!({"error": code, "message": message.into()});
    if let Some(d) = details {
        body["details"] = d;
    }
    Ok((body, true))
}

fn bad_request(path: &str, message: impl Into<String>) -> Outcome {
    refusal("bad_request", message, Some(json!({"path": path})))
}

/// A value as plain JSON (spec 3.1), or why it is not.
fn plain(v: &Value) -> Result<jcs::Value, jcs::Refusal> {
    let text = serde_json::to_string(v).map_err(|_| jcs::Refusal::Syntax)?;
    jcs::parse_plain(text.as_bytes())
}

fn not_plain(reason: jcs::Refusal) -> Outcome {
    refusal(
        "not_plain_json",
        "envelope is not plain JSON",
        Some(json!({"reason": reason.as_str()})),
    )
}

/// The refusal for a plain JSON envelope that names no board, as
/// `refuseBoardless` in `board.ts`: no board can judge it, so what is wrong
/// before the board is looked for is said here.
fn refuse_boardless(envelope: &jcs::Value) -> Outcome {
    let v = match envelope {
        jcs::Value::Object(m) => m.iter().find(|(k, _)| k.as_str() == "v").map(|(_, v)| v),
        _ => None,
    };
    if !matches!(v, Some(jcs::Value::Number(n)) if *n == 1.0) {
        return refusal(
            "unsupported_version",
            "unsupported envelope version",
            Some(json!({"supported": [1]})),
        );
    }
    let canonical = match jcs::canonicalize(envelope) {
        Ok(text) => text,
        Err(reason) => return not_plain(reason),
    };
    if canonical.len() > MAX_ENVELOPE_BYTES {
        return refusal(
            "too_large",
            "stored envelope is too large",
            Some(json!({"limit": MAX_ENVELOPE_BYTES})),
        );
    }
    refusal(
        "bad_envelope",
        "the envelope names no board",
        Some(json!({"path": "board"})),
    )
}

fn is_int(v: &Value) -> bool {
    // A safe integer, as `Number.isSafeInteger`.
    const MAX: i64 = (1 << 53) - 1;
    v.as_i64().is_some_and(|i| (-MAX..=MAX).contains(&i))
        || v.as_u64().is_some_and(|u| u <= MAX as u64)
        || v.as_f64()
            .is_some_and(|f| f.fract() == 0.0 && f.abs() <= MAX as f64)
}

/// The longest wait an agent may ask `inbox` for, as `MAX_WAIT_MS` in `tools.ts`.
const MAX_WAIT_MS: f64 = 50_000.0;

/// Copy only the members that were given: the spec never fills a default.
fn pick(args: &Map<String, Value>, names: &[&str]) -> Map<String, Value> {
    names
        .iter()
        .filter_map(|n| args.get(*n).map(|v| ((*n).to_owned(), v.clone())))
        .collect()
}

impl IrohMcp {
    pub fn new(api: IrohBoardApi) -> Self {
        IrohMcp { api, store: None }
    }

    /// Also check the receipts in an inbox page against those `store` has
    /// seen.
    pub fn with_store(mut self, store: Option<Store>) -> Self {
        self.store = store;
        self
    }

    fn result(r: Result<Value, ApiError>) -> Outcome {
        match r {
            Ok(v) => Ok((v, false)),
            Err(ApiError::Refused(r)) => refusal(&r.code, r.message, r.details),
            Err(ApiError::Transport(e)) => {
                tracing::warn!(error = %e, "mcp: the board's iroh home did not answer");
                Ok((super::home::unreachable_error(), true))
            }
            Err(e) => Err(format!("the board's home did not answer properly: {e}")),
        }
    }

    /// Hand an envelope to the home, or refuse one that is not plain JSON
    /// (spec 3.1) with the parser's reason, as the home does.
    async fn forward(&self, envelope: &Value) -> Outcome {
        match plain(envelope) {
            Ok(envelope) => Self::result(self.api.forward(envelope).await),
            Err(reason) => not_plain(reason),
        }
    }

    /// The `send` tool: the board the envelope names is looked up first, then
    /// the checks run in the order of spec section 7 step 2.
    async fn send(&self, envelope: &Value) -> Outcome {
        // Envelope JSON text is taken too, as the home's MCP does. Any parse
        // will do to find the board it names; the plain-JSON parser then
        // refuses what a lenient one would hide, such as a repeated name.
        let text = envelope.as_str();
        let lenient: Option<Value> = text.and_then(|t| crate::json::from_str(t).ok());
        let named = lenient
            .as_ref()
            .unwrap_or(envelope)
            .get("board")
            .and_then(Value::as_str);
        if let Some(b) = named
            && b != self.api.board()
        {
            return self.wrong_board(b);
        }
        let parsed = match text {
            Some(t) => jcs::parse_plain(t.as_bytes()),
            None => plain(envelope),
        };
        match parsed {
            Err(reason) => not_plain(reason),
            Ok(envelope) if named.is_some() => Self::result(self.api.forward(envelope).await),
            Ok(envelope) => refuse_boardless(&envelope),
        }
    }

    async fn query(&self, tool: QueryTool, args: Map<String, Value>) -> Outcome {
        Self::result(self.api.query(tool, args).await)
    }

    async fn inbox(&self, args: Map<String, Value>) -> Outcome {
        let noted = match &self.store {
            Some(s) => crate::receipts::noted(s, self.api.board(), self.api.agent())
                .await
                .map_err(|e| e.to_string())?,
            None => None,
        };
        let page = match self.api.query(QueryTool::Inbox, args).await {
            Ok(v) => v,
            Err(e) => return Self::result(Err(e)),
        };
        crate::receipts::check_page(
            &page,
            self.store.as_ref(),
            noted,
            self.api.board(),
            self.api.board_key(),
            self.api.agent(),
        )
        .await
        .map_err(|e| {
            tracing::error!(board = %self.api.board(), agent = %self.api.agent(), error = %e, "mcp: kept an inbox page from the agent");
            format!("the board's home did not answer properly: {e}")
        })?;
        Ok((page, false))
    }

    fn wrong_board(&self, board: &str) -> Outcome {
        refusal(
            "wrong_board",
            format!(
                "this MCP server reaches board {} only, not {board}",
                self.api.board()
            ),
            None,
        )
    }

    /// One tool call, as `runTool` in `tools.ts`.
    pub async fn call(&self, name: &str, args: Option<&Value>) -> Outcome {
        if !TOOL_NAMES.contains(&name) {
            return bad_request("name", format!("unknown tool {name}"));
        }
        let empty = Value::Object(Map::new());
        let Some(args) = args.unwrap_or(&empty).as_object() else {
            return bad_request("", "tool arguments must be an object");
        };
        if let Some(refused) = unknown_argument(name, args) {
            return Ok((refused, true));
        }
        let (required, _) = keys(name);
        for key in required {
            if !args.contains_key(*key) {
                return bad_request(key, format!("missing argument {key}"));
            }
        }
        if name != "send" && !args.get("board").is_some_and(Value::is_string) {
            return bad_request("board", "board must be a string");
        }
        if let Some(limit) = args.get("limit")
            && !(is_int(limit) && limit.as_f64().is_some_and(|l| (1.0..=200.0).contains(&l)))
        {
            return bad_request("limit", "limit must be an integer from 1 to 200");
        }
        if name == "inbox" {
            if let Some(ms) = args.get("wait_ms")
                && !(is_int(ms)
                    && ms
                        .as_f64()
                        .is_some_and(|ms| (0.0..=MAX_WAIT_MS).contains(&ms)))
            {
                let message = format!("wait_ms must be an integer from 0 to {MAX_WAIT_MS}");
                return bad_request("wait_ms", message);
            }
            if let Some(seen) = args.get("seen")
                && !(is_int(seen) && seen.as_f64().is_some_and(|s| s >= 0.0))
            {
                return bad_request("seen", "seen must be a non-negative integer");
            }
        }
        // Checked here too: the home drops a frame that is too long, and would
        // leave this call without its bad_request. Before the board, as the
        // HTTP tools do it.
        if name == "get_card" && !args["card_id"].as_str().is_some_and(is_id) {
            return bad_request("card_id", "card_id is not a card ID");
        }
        if name == "list_cards" {
            let bad = |arg: &str, ok: fn(&str) -> bool| {
                args.get(arg).is_some_and(|v| !v.as_str().is_some_and(ok))
            };
            if bad("role", is_card_role) {
                return bad_request("role", "role must be owner, reviewer, holder or ready");
            }
            if bad("state", is_card_state) {
                return bad_request("state", "state must be a card state");
            }
            if bad("after", is_id) {
                return bad_request("after", "after is not a card ID");
            }
        }
        let board = args.get("board").and_then(Value::as_str).unwrap_or("");
        if name != "send" && board != self.api.board() {
            return self.wrong_board(board);
        }

        let build = |kind: &str, card: Value, payload: Map<String, Value>| {
            json!({
                "v": 1,
                "board": board,
                "message_id": args.get("message_id").cloned().unwrap_or(Value::Null),
                "recipient": "@board",
                "kind": kind,
                "card": card,
                "payload": payload,
            })
        };
        let card = |extra: &[&str]| {
            let mut c = Map::new();
            c.insert("id".into(), args["card_id"].clone());
            c.extend(pick(args, extra));
            Value::Object(c)
        };

        match name {
            "send" => self.send(&args["envelope"]).await,
            // `wait_ms` and `seen` stay here (section 12.5). The daemon woke
            // this session, and the agent's next wake starts only when it has
            // ended, so the call is not held. A home refuses them in a `query`.
            "inbox" => self.inbox(pick(args, &["limit"])).await,
            "ready" => self.query(QueryTool::Ready, pick(args, &["limit"])).await,
            "get_card" => {
                self.query(QueryTool::GetCard, pick(args, &["card_id"]))
                    .await
            }
            "list_cards" => {
                let query = pick(args, &["role", "state", "after", "limit"]);
                self.query(QueryTool::ListCards, query).await
            }
            "whoami" => self.query(QueryTool::Whoami, Map::new()).await,
            "ack" => {
                if !args["epoch"].is_string() {
                    return bad_request("epoch", "epoch must be a string");
                }
                let through = &args["through"];
                if !(is_int(through) && through.as_f64().is_some_and(|t| t >= 0.0)) {
                    return bad_request("through", "through must be a non-negative integer");
                }
                self.query(QueryTool::Ack, pick(args, &["epoch", "through"]))
                    .await
            }
            "claim" => {
                let card = json!({"id": args["card_id"], "generation": args["generation"]});
                self.forward(&build("card.claim", card, pick(args, &["lease_ms"])))
                    .await
            }
            "heartbeat" => {
                let card = json!({"id": args["card_id"], "lease_epoch": args["lease_epoch"]});
                self.forward(&build("card.heartbeat", card, pick(args, &["lease_ms"])))
                    .await
            }
            "transition" => {
                let card = card(&["generation", "lease_epoch"]);
                let payload = pick(args, &["to", "awaiting", "reason"]);
                self.forward(&build("card.transition", card, payload)).await
            }
            "link" => {
                let card = card(&["generation"]);
                let payload = pick(args, &["prerequisite", "on_failure"]);
                self.forward(&build("card.link", card, payload)).await
            }
            _ => bad_request("name", format!("unknown tool {name}")),
        }
    }

    async fn answer(&self, method: &str, params: Option<&Value>) -> Result<Value, (i64, String)> {
        match method {
            "initialize" => {
                let asked = params
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str);
                let version = asked
                    .filter(|v| PROTOCOL_VERSIONS.contains(v))
                    .unwrap_or(PROTOCOL_VERSIONS[0]);
                Ok(json!({
                    "protocolVersion": version,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "caravanserai", "version": "1"},
                    "instructions": instructions(self.api.agent(), self.api.board())
                        .map_err(|e| (-32603, e))?,
                }))
            }
            "ping" => Ok(json!({})),
            "tools/list" => Ok(json!({"tools": tool_definitions()})),
            "tools/call" => {
                let name = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .ok_or((-32602, "tools/call needs a tool name".to_owned()))?;
                let args = params.and_then(|p| p.get("arguments"));
                let (structured, is_error) = self
                    .call(name, args)
                    .await
                    .map_err(|e| (-32603, format!("board host failed: {e}")))?;
                Ok(tool_result(structured, is_error))
            }
            _ => Err((-32601, format!("method not found: {method}"))),
        }
    }
}

impl LocalMcp for IrohMcp {
    fn message(&self, message: Value) -> BoxFut<'_, Option<Value>> {
        Box::pin(async move {
            let Some(obj) = message.as_object() else {
                return Some(json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": {"code": -32600, "message": "a JSON-RPC message must be an object"},
                }));
            };
            // A response from the client, to a request this server never
            // makes: nothing to answer.
            let method = obj.get("method")?;
            let Some(method) = method.as_str() else {
                let id = obj.get("id").cloned().unwrap_or(Value::Null);
                return Some(json!({
                    "jsonrpc": "2.0", "id": id,
                    "error": {"code": -32600, "message": "method must be a string"},
                }));
            };
            // Before anything runs, as the homes do. A message without an id is
            // a notification: it gets no answer, and none of them does
            // anything here. Null is no request's id.
            let id = obj.get("id")?.clone();
            if id.is_null() {
                return Some(json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": {"code": -32600, "message": "id must not be null"},
                }));
            }
            let outcome = self.answer(method, obj.get("params")).await;
            Some(match outcome {
                Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
                Err((code, message)) => {
                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
                }
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_eleven_tools_inline_the_spec_schemas() {
        let tools = tool_definitions().as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, TOOL_NAMES);
        let text = serde_json::to_string(tools).unwrap();
        assert!(!text.contains("$ref"), "a $ref is left");
        assert!(!text.contains("$defs"));
        for t in tools {
            assert_eq!(t["inputSchema"]["type"], "object", "{}", t["name"]);
            assert!(!t["description"].as_str().unwrap().is_empty());
            assert!(
                t["annotations"]["readOnlyHint"].is_boolean(),
                "{}",
                t["name"]
            );
            assert_eq!(t["outputSchema"]["anyOf"].as_array().unwrap().len(), 2);
        }
        let claim =
            &tools.iter().find(|t| t["name"] == "claim").unwrap()["inputSchema"]["required"];
        assert_eq!(
            claim,
            &json!(["board", "message_id", "card_id", "generation"])
        );
    }

    #[test]
    fn the_longest_wait_is_the_one_the_schema_allows() {
        let tools = tool_definitions().as_array().unwrap();
        let inbox = tools.iter().find(|t| t["name"] == "inbox").unwrap();
        let wait = &inbox["inputSchema"]["properties"]["wait_ms"];
        assert_eq!(wait["maximum"].as_f64(), Some(MAX_WAIT_MS));
    }

    #[test]
    fn every_error_code_has_one_class_of_retry() {
        let table: Value = serde_json::from_str(ERROR_RETRY).unwrap();
        let schema: Value =
            serde_json::from_str(include_str!("../../../../spec/schemas/error.schema.json"))
                .unwrap();
        let codes = schema["properties"]["error"]["enum"].as_array().unwrap();
        assert_eq!(table["codes"].as_object().unwrap().len(), codes.len());
        for code in codes {
            let code = code.as_str().unwrap();
            let class = table["codes"][code].as_str();
            assert!(RETRIES.contains(&class.unwrap()), "{code}");
            assert_eq!(retry_class(code, None), class, "{code}");
            let other = json!({"added_later": 1});
            assert_eq!(retry_class(code, other.as_object()), class, "{code}");
        }
        for (code, members) in table["unless"].as_object().unwrap() {
            for (member, values) in members.as_object().unwrap() {
                for (value, class) in values.as_object().unwrap() {
                    let details = json!({ member: value });
                    let got = retry_class(code, details.as_object());
                    assert_eq!(got, class.as_str(), "{code} {value}");
                }
            }
        }
        // Beside the table, so that a mistake in it shows.
        assert_eq!(retry_class("home_unreachable", None), Some("same"));
        assert_eq!(retry_class("stale_lease", None), Some("no"));
        let full = json!({"retry_after_ms": 60_000, "limit": "stored_bytes"});
        assert_eq!(retry_class("rate_limited", full.as_object()), Some("no"));
        for limit in [json!("reads_per_agent"), json!(7), Value::Null] {
            let details = json!({ "limit": limit });
            let got = retry_class("rate_limited", details.as_object());
            assert_eq!(got, Some("same"), "{details}");
        }
        for (limit, class) in [
            (json!("open_approvals"), "same"),
            (json!("held_bytes"), "changed"),
            (json!("added_later"), "no"),
            (json!(7), "no"),
            (Value::Null, "no"),
        ] {
            let details = json!({ "limit": limit });
            let got = retry_class("approval_denied", details.as_object());
            assert_eq!(got, Some(class), "{details}");
        }
        assert_eq!(retry_class("new_code", None), None);
    }

    #[test]
    fn a_refusal_gets_a_retry_once() {
        let cases = [
            // None yet: added, with `details` if there is none.
            (json!(null), json!({"retry": "no"})),
            (json!({"extra": 1}), json!({"extra": 1, "retry": "no"})),
            // One of the three stays; any other value does not.
            (json!({"retry": "same"}), json!({"retry": "same"})),
            (json!({"retry": "later"}), json!({"retry": "no"})),
            (json!({"retry": null}), json!({"retry": "no"})),
            // Not an object: nothing to add it to.
            (json!("text"), json!("text")),
        ];
        for (given, expected) in cases {
            let mut refusal = json!({"error": "no_edge", "message": "m"});
            if !given.is_null() {
                refusal["details"] = given.clone();
            }
            let first = tool_result(refusal, true);
            let body = &first["structuredContent"];
            assert_eq!(body["details"], expected, "{given}");
            let text = first["content"][0]["text"].as_str().unwrap();
            assert_eq!(&serde_json::from_str::<Value>(text).unwrap(), body);
            assert_eq!(tool_result(body.clone(), true), first);
        }
        // A code that section 10 does not have, and a result that is no refusal.
        for (body, is_error) in [
            (json!({"error": "new_code", "message": "m"}), true),
            (json!({"error": "no_edge", "message": "m"}), false),
            (json!("no object"), true),
        ] {
            let said = tool_result(body.clone(), is_error);
            assert_eq!(said["structuredContent"], body);
        }
    }

    /// The home serves these definitions from `packages/core/src/tools.ts`.
    /// Both test suites hash the RFC 8785 form and compare it with one
    /// committed digest, so the two copies cannot drift apart.
    #[test]
    fn the_tool_definitions_match_the_home_digest() {
        use sha2::{Digest, Sha256};
        let canonical = crate::federation::from_json(tool_definitions())
            .and_then(|v| caravanserai_core::jcs::canonicalize(&v).ok())
            .expect("the definitions are plain JSON");
        let digest: String = Sha256::digest(canonical.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let committed = include_str!("../../../../packages/core/test/tool-definitions.sha256");
        assert_eq!(digest, committed.trim());
    }
}
