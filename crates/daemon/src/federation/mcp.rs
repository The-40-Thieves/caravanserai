//! The board's MCP server, answered by the daemon for an agent whose board's
//! home is a machine reached over iroh (spec/v1.md sections 11 and 12.5).
//!
//! An HTTPS home serves its own MCP endpoint, and the daemon's proxy only
//! swaps a session's secret for the agent's token. An iroh home has no
//! endpoint this machine can reach, and the agent has no token there, so the
//! daemon terminates MCP itself. [`IrohMcp`] answers `initialize`, `ping`,
//! `tools/list` and `tools/call` for one agent on one board, with the same
//! eight tools, schemas and results as `packages/core/src/tools.ts`:
//!
//! * `send` and the card tools (`claim`, `heartbeat`, `transition`, `link`)
//!   are `forward` frames carrying the envelope the home's tool would build.
//! * `inbox`, `ack` and `ready` are `query` frames.
//!
//! The home checks peer policy for this machine and the agent instead of a
//! token. A call naming another board is refused with `wrong_board`. A home
//! that does not answer gives the refusal `home_unreachable` (section 12.5):
//! nothing is stored or queued, and the agent retries with the same bytes.

use std::sync::OnceLock;

use caravanserai_core::federation::QueryTool;
use serde_json::{Map, Value, json};

use super::client::IrohBoardApi;
use super::from_json;
use crate::BoxFut;
use crate::api::ApiError;

/// MCP protocol versions this server speaks, newest first. A client asking
/// for another gets the newest, as the MCP SDK does.
pub const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// The tool names, in the order `tools.ts` lists them.
pub const TOOL_NAMES: [&str; 8] = [
    "send",
    "inbox",
    "ack",
    "ready",
    "claim",
    "heartbeat",
    "transition",
    "link",
];

/// The same descriptions as `tools.ts`.
fn description(tool: &str) -> &'static str {
    match tool {
        "send" => {
            "Send an envelope through the board's write path. The envelope names its own board. Returns the signed receipt; resending the same envelope returns the same receipt."
        }
        "inbox" => {
            "Read your deliveries after your stored cursor, without moving it. Call it when a wake event arrives."
        }
        "ack" => {
            "Move your cursor to `through`, the highest dseq you have handled. `epoch` must be the current one."
        }
        "ready" => "List ready cards you may claim, sorted by card id.",
        "claim" => {
            "Claim a ready card at its current generation. Returns a receipt with your lease epoch."
        }
        "heartbeat" => {
            "Extend your lease on a card you hold. Send one about every third of lease_ms."
        }
        "transition" => {
            "Move a card to another state, at its current generation (and your lease epoch if you hold it)."
        }
        "link" => "Make a card depend on a prerequisite card, at the card's current generation.",
        _ => "",
    }
}

/// Required and optional argument names, as `tools.ts` checks them.
fn keys(tool: &str) -> (&'static [&'static str], &'static [&'static str]) {
    match tool {
        "send" => (&["envelope"], &[]),
        "inbox" | "ready" => (&["board"], &["limit"]),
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

const SCHEMA_FILES: [(&str, &str); 5] = [
    (
        "common.schema.json",
        include_str!("../../../../spec/schemas/common.schema.json"),
    ),
    (
        "envelope.schema.json",
        include_str!("../../../../spec/schemas/envelope.schema.json"),
    ),
    (
        "error.schema.json",
        include_str!("../../../../spec/schemas/error.schema.json"),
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
    let error = inline(&schema_file("error.schema.json")?, "error.schema.json", &[])?;
    let defs = tools.get("$defs").ok_or("tools.schema.json has no $defs")?;
    let mut out = Vec::new();
    for name in TOOL_NAMES {
        let def = |suffix: &str| {
            let key = format!("{name}_{suffix}");
            let schema = defs
                .get(&key)
                .ok_or_else(|| format!("tools.schema.json has no {key}"))?;
            inline(schema, "tools.schema.json", &[])
        };
        out.push(json!({
            "name": name,
            "description": description(name),
            "inputSchema": def("input")?,
            // A refusal is structuredContent too, and clients check every
            // structuredContent against outputSchema.
            "outputSchema": {"type": "object", "anyOf": [def("output")?, error.clone()]},
        }));
    }
    Ok(Value::Array(out))
}

/// The eight tool definitions, with the spec's schemas inlined.
pub fn tool_definitions() -> &'static Value {
    static TOOLS: OnceLock<Value> = OnceLock::new();
    TOOLS.get_or_init(|| {
        // The schemas are compiled in, so this fails only on a broken build;
        // the unit tests build them.
        build_tools().expect("the spec's tool schemas inline")
    })
}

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

fn is_int(v: &Value) -> bool {
    // A safe integer, as `Number.isSafeInteger`.
    const MAX: i64 = (1 << 53) - 1;
    v.as_i64().is_some_and(|i| (-MAX..=MAX).contains(&i))
        || v.as_u64().is_some_and(|u| u <= MAX as u64)
        || v.as_f64()
            .is_some_and(|f| f.fract() == 0.0 && f.abs() <= MAX as f64)
}

/// Copy only the members that were given: the spec never fills a default.
fn pick(args: &Map<String, Value>, names: &[&str]) -> Map<String, Value> {
    names
        .iter()
        .filter_map(|n| args.get(*n).map(|v| ((*n).to_owned(), v.clone())))
        .collect()
}

impl IrohMcp {
    pub fn new(api: IrohBoardApi) -> Self {
        IrohMcp { api }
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

    /// The refusal for envelope text that is not plain JSON, with the
    /// parser's reason, as the home gives it.
    fn not_plain(&self, text: &str) -> Outcome {
        let reason = caravanserai_core::jcs::parse_plain(text.as_bytes())
            .err()
            .map_or("syntax", |r| r.as_str());
        refusal(
            "not_plain_json",
            "envelope is not plain JSON",
            Some(json!({"reason": reason})),
        )
    }

    async fn forward(&self, envelope: Value) -> Outcome {
        let Some(envelope) = from_json(&envelope) else {
            return refusal(
                "bad_envelope",
                "the envelope is not plain JSON",
                Some(json!({"path": ""})),
            );
        };
        Self::result(self.api.forward(envelope).await)
    }

    async fn query(&self, tool: QueryTool, args: Map<String, Value>) -> Outcome {
        Self::result(self.api.query(tool, args).await)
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
        let (required, optional) = keys(name);
        for key in args.keys() {
            if !required.contains(&key.as_str()) && !optional.contains(&key.as_str()) {
                return bad_request(key, format!("unknown argument {key}"));
            }
        }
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
            "send" => {
                let mut envelope = args["envelope"].clone();
                // Envelope JSON text is taken too, as the home's MCP does. It
                // is read with the plain-JSON parser, which refuses what a
                // lenient parse would hide, such as a repeated member name.
                if let Value::String(text) = &envelope {
                    let parsed = caravanserai_core::jcs::parse_plain(text.as_bytes());
                    match parsed.ok().as_ref().map(super::to_json) {
                        Some(Some(v)) => envelope = v,
                        _ => return self.not_plain(text),
                    }
                }
                match envelope.get("board").and_then(Value::as_str) {
                    Some(b) if b == self.api.board() => self.forward(envelope).await,
                    Some(b) => self.wrong_board(b),
                    None => refusal(
                        "bad_envelope",
                        "the envelope names no board",
                        Some(json!({"path": "board"})),
                    ),
                }
            }
            "inbox" => self.query(QueryTool::Inbox, pick(args, &["limit"])).await,
            "ready" => self.query(QueryTool::Ready, pick(args, &["limit"])).await,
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
                self.forward(build("card.claim", card, pick(args, &["lease_ms"])))
                    .await
            }
            "heartbeat" => {
                let card = json!({"id": args["card_id"], "lease_epoch": args["lease_epoch"]});
                self.forward(build("card.heartbeat", card, pick(args, &["lease_ms"])))
                    .await
            }
            "transition" => {
                let card = card(&["generation", "lease_epoch"]);
                let payload = pick(args, &["to", "awaiting", "reason"]);
                self.forward(build("card.transition", card, payload)).await
            }
            "link" => {
                let card = card(&["generation"]);
                let payload = pick(args, &["prerequisite", "on_failure"]);
                self.forward(build("card.link", card, payload)).await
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
                // structuredContent for clients that read it; the same JSON
                // as text for those that do not.
                let mut result = json!({
                    "structuredContent": structured,
                    "content": [{"type": "text", "text": structured.to_string()}],
                });
                if is_error {
                    result["isError"] = json!(true);
                }
                Ok(result)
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
            let outcome = self.answer(method, obj.get("params")).await;
            // A notification (no id) gets no answer.
            let id = obj.get("id")?.clone();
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
    fn the_eight_tools_inline_the_spec_schemas() {
        let tools = tool_definitions().as_array().unwrap();
        let names: Vec<&str> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
        assert_eq!(names, TOOL_NAMES);
        let text = serde_json::to_string(tools).unwrap();
        assert!(!text.contains("$ref"), "a $ref is left");
        assert!(!text.contains("$defs"));
        for t in tools {
            assert_eq!(t["inputSchema"]["type"], "object", "{}", t["name"]);
            assert!(!t["description"].as_str().unwrap().is_empty());
            assert_eq!(t["outputSchema"]["anyOf"].as_array().unwrap().len(), 2);
        }
        let claim = &tools[4]["inputSchema"]["required"];
        assert_eq!(
            claim,
            &json!(["board", "message_id", "card_id", "generation"])
        );
    }

    /// The home serves these definitions from `packages/core/src/tools.ts`.
    /// Both test suites hash the RFC 8785 form and compare it with one
    /// committed digest, so the two copies cannot drift apart.
    #[test]
    fn the_tool_definitions_match_the_home_digest() {
        use sha2::{Digest, Sha256};
        let canonical = from_json(tool_definitions())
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
