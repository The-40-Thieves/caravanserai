//! The board core as one wasm module with a hand-rolled JSON ABI (THE-1919).
//!
//! The same module loads in a Durable Object and in Bun. No wasm-bindgen.
//!
//! **Exports**
//!
//! * `alloc(len) -> ptr` and `dealloc(ptr, len)`: buffers in the module's memory.
//! * `call(ptr, len) -> packed`: one request in, one response out, both UTF-8
//!   JSON. `packed` is `ptr << 32 | len` of the response; the shell reads it
//!   and frees it with `dealloc`.
//!
//! **Import** (module `env`)
//!
//! * `host(ptr, len) -> packed`: one host request in, one host response out.
//!   The shell writes its response into a buffer from `alloc`; the core frees it.
//!
//! The shell owns transactions: it runs every `call` that may write inside
//! one transaction, commits on a response without `host_error`, and rolls
//! back otherwise. See `README.md` in this crate for every message.

use caravanserai_core::jcs::{self, Value};
use caravanserai_core::{
    Admission, Approval, Board, CardListQuery, CardQuery, Cascade, Committed, Ed25519Signer, Edge,
    EdgeList, Error, Host, HostError, HostSigner, Limited, Refusal, Sent, Signer, Sql, b64url,
    b64url_decode, parse_envelope, ready_value,
};
use std::cell::RefCell;

thread_local! {
    static BOARD: RefCell<Option<Board<BoardSigner>>> = const { RefCell::new(None) };
}

/// The board key: a seed given at `open` (the standalone default), or a key
/// the host holds, reached through the `sign` host request.
pub enum BoardSigner {
    Seed(Ed25519Signer),
    Host(HostSigner),
}

impl Signer for BoardSigner {
    fn key_id(&self) -> String {
        match self {
            BoardSigner::Seed(s) => s.key_id(),
            BoardSigner::Host(s) => s.key_id(),
        }
    }
    fn sign(&self, host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError> {
        match self {
            BoardSigner::Seed(s) => s.sign(host, message),
            BoardSigner::Host(s) => s.sign(host, message),
        }
    }
}

// ---------- JSON helpers ----------

fn o(members: Vec<(&str, Value)>) -> Value {
    Value::Object(
        members
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v))
            .collect(),
    )
}
fn st(s: &str) -> Value {
    Value::String(s.to_owned())
}
fn num(n: i64) -> Value {
    Value::Number(n as f64)
}
fn field<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.iter().find(|(k, _)| k == name).map(|(_, v)| v),
        _ => None,
    }
}
fn field_str<'a>(v: &'a Value, name: &str) -> Option<&'a str> {
    match field(v, name) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}
fn field_int(v: &Value, name: &str) -> Option<i64> {
    match field(v, name) {
        Some(Value::Number(x)) if x.fract() == 0.0 && x.abs() <= jcs::MAX_SAFE_INTEGER => {
            Some(*x as i64)
        }
        _ => None,
    }
}
/// The name of a limit, in an answer of `admit` or `approve`.
fn limit_name(v: &Value) -> Option<String> {
    match v {
        Value::String(name) if !name.is_empty() && name.len() <= 64 => Some(name.clone()),
        _ => None,
    }
}
fn to_text(v: &Value) -> String {
    jcs::canonicalize(v)
        .unwrap_or_else(|_| r#"{"host_error":"unserializable response"}"#.to_owned())
}

// ---------- the host side: JSON over one import ----------

/// A [`Host`] that sends each request through `call` as JSON.
pub struct JsonHost<F: FnMut(&str) -> String> {
    pub call: F,
    /// The first host failure of this call. Any failure, even one the core
    /// absorbed (a clock read, an edge lookup), turns the response into
    /// `host_error` so the shell rolls back.
    pub failed: Option<String>,
}

impl<F: FnMut(&str) -> String> JsonHost<F> {
    pub fn new(call: F) -> Self {
        Self { call, failed: None }
    }

    /// Handle one request; any host failure during it yields `host_error`.
    pub fn run(&mut self, request: &str) -> String {
        let out = dispatch(self, request);
        match self.failed.take() {
            Some(msg) => to_text(&o(vec![("host_error", st(&msg))])),
            None => out,
        }
    }
}

impl<F: FnMut(&str) -> String> JsonHost<F> {
    fn ask(&mut self, req: Value) -> Result<Value, HostError> {
        let text = (self.call)(&to_text(&req));
        let result = match jcs::parse(text.as_bytes()) {
            Err(e) => Err(HostError(format!("host sent bad JSON: {e}"))),
            Ok(v) => match field_str(&v, "error") {
                Some(msg) => Err(HostError(msg.to_owned())),
                None => Ok(v),
            },
        };
        if let Err(e) = &result {
            self.failed.get_or_insert_with(|| e.0.clone());
        }
        result
    }

    /// An admission answer that cannot be read: record it, so the call ends
    /// in `host_error`, and refuse.
    fn malformed(&mut self, what: &str) -> Result<(), Limited> {
        self.failed
            .get_or_insert_with(|| format!("host sent a malformed {what}"));
        Err(Limited::from(1_000))
    }
}

impl<F: FnMut(&str) -> String> Host for JsonHost<F> {
    fn sql(&mut self, statement: &str, params: &[Sql]) -> Result<Vec<Vec<Sql>>, HostError> {
        let params = params
            .iter()
            .map(|p| match p {
                Sql::Null => Value::Null,
                Sql::Int(n) => num(*n),
                Sql::Text(s) => st(s),
            })
            .collect();
        let v = self.ask(o(vec![
            ("sql", st(statement)),
            ("params", Value::Array(params)),
        ]))?;
        let Some(Value::Array(rows)) = field(&v, "rows") else {
            return Err(HostError("sql response has no rows".into()));
        };
        rows.iter()
            .map(|row| match row {
                Value::Array(cells) => cells
                    .iter()
                    .map(|c| match c {
                        Value::Null => Ok(Sql::Null),
                        Value::String(s) => Ok(Sql::Text(s.clone())),
                        Value::Number(x) if x.fract() == 0.0 => Ok(Sql::Int(*x as i64)),
                        other => Err(HostError(format!("unsupported SQL value {other:?}"))),
                    })
                    .collect(),
                _ => Err(HostError("sql row is not an array".into())),
            })
            .collect()
    }

    fn now(&mut self) -> i64 {
        let Ok(v) = self.ask(o(vec![("now", Value::Bool(true))])) else {
            return 0; // `ask` recorded the failure; the call ends in host_error
        };
        match field_int(&v, "now") {
            Some(ms) if ms >= 0 => ms,
            _ => {
                // A reply without a usable time must not become 1970: record
                // it so the whole call rolls back.
                self.failed
                    .get_or_insert_with(|| "host sent no integer now".to_owned());
                0
            }
        }
    }

    fn edge(&mut self, sender: &str, recipient: &str, action: &str) -> bool {
        let req = o(vec![(
            "edge",
            Value::Array(vec![st(sender), st(recipient), st(action)]),
        )]);
        self.ask(req).ok().and_then(|v| field(&v, "allow").cloned()) == Some(Value::Bool(true))
    }

    fn edges(&mut self, agent: &str) -> Result<EdgeList, HostError> {
        let v = self.ask(o(vec![("edges", st(agent))]))?;
        // Exactly `{"edges": [...], "complete": bool}`: a list that lost a
        // member on the way must not pass for a short one.
        let edge = |e: &Value| match e {
            Value::Object(m) if m.len() == 2 => Some(Edge {
                action: field_str(e, "action")?.to_owned(),
                resource: field_str(e, "resource")?.to_owned(),
            }),
            _ => None,
        };
        let list = match (&v, field(&v, "edges"), field(&v, "complete")) {
            (Value::Object(m), Some(Value::Array(rows)), Some(Value::Bool(complete)))
                if m.len() == 2 =>
            {
                rows.iter()
                    .map(edge)
                    .collect::<Option<Vec<_>>>()
                    .map(|edges| EdgeList {
                        edges,
                        complete: *complete,
                    })
            }
            _ => None,
        };
        list.ok_or_else(|| {
            let msg = "host sent a malformed edge list";
            self.failed.get_or_insert_with(|| msg.to_owned());
            HostError(msg.to_owned())
        })
    }

    fn peer(&mut self, machine: &str, agent: &str) -> bool {
        // Deny unless the host answers exactly `{"allow": true}`.
        let req = o(vec![("peer", Value::Array(vec![st(machine), st(agent)]))]);
        self.ask(req).ok().and_then(|v| field(&v, "allow").cloned()) == Some(Value::Bool(true))
    }

    fn admit(&mut self, a: &Admission) -> Result<(), Limited> {
        let opt = |v: Option<i64>| v.map_or(Value::Null, num);
        let request = o(vec![
            ("board", st(&a.board)),
            ("sender", st(&a.sender)),
            ("kind", st(&a.kind)),
            ("recipient", st(&a.recipient)),
            ("card", a.card.as_deref().map_or(Value::Null, st)),
            ("bytes", num(a.bytes)),
            ("lease_ms", opt(a.lease_ms)),
            ("waiting", opt(a.waiting)),
            ("stored_bytes", num(a.stored_bytes)),
            ("sender_stored_bytes", num(a.sender_stored_bytes)),
            ("renewed_at", opt(a.renewed_at)),
            ("held_lease_ms", opt(a.held_lease_ms)),
            ("finishing", Value::Bool(a.finishing)),
        ]);
        let v = self
            .ask(o(vec![("admit", request)]))
            .map_err(|_| Limited::from(1_000))?;
        // Exactly `{"admit": true}` admits; `{"retry_after_ms": n}` limits,
        // with an optional `limit` naming which. Anything else (a refusal
        // whose delay went missing, say) is a broken reply: the call fails
        // (host_error) rather than letting the write through.
        let known = |names: &[&str]| match &v {
            Value::Object(m) => m.iter().all(|(k, _)| names.contains(&k.as_str())),
            _ => false,
        };
        match (field(&v, "admit"), field(&v, "retry_after_ms")) {
            (Some(Value::Bool(true)), None) if known(&["admit"]) => Ok(()),
            (None, Some(_)) if known(&["retry_after_ms", "limit"]) => {
                match (field_int(&v, "retry_after_ms"), field(&v, "limit")) {
                    (Some(ms), None) if ms >= 0 => Err(Limited::from(ms as u64)),
                    (Some(ms), Some(limit)) if ms >= 0 && limit_name(limit).is_some() => {
                        Err(Limited {
                            retry_after_ms: ms as u64,
                            limit: limit_name(limit),
                        })
                    }
                    (Some(ms), _) if ms >= 0 => self.malformed("limit"),
                    _ => self.malformed("retry_after_ms"),
                }
            }
            _ => self.malformed("admission answer"),
        }
    }

    fn approve(&mut self, stored: &Value) -> Approval {
        match self.ask(o(vec![("approve", stored.clone())])) {
            Ok(v) => match field_str(&v, "approval") {
                Some("allow") => Approval::Allow,
                Some("hold") => Approval::Hold {
                    approval: field_str(&v, "ref").unwrap_or_default().to_owned(),
                },
                // A name that is not well formed still denies, without it.
                Some("deny") => Approval::Deny {
                    limit: field(&v, "limit").and_then(limit_name),
                },
                _ => Approval::Deny { limit: None },
            },
            // A broken gate fails closed.
            Err(_) => Approval::Deny { limit: None },
        }
    }

    fn sign(&mut self, message: &[u8]) -> Result<[u8; 64], HostError> {
        let v = self.ask(o(vec![("sign", st(&b64url(message)))]))?;
        let sig = field_str(&v, "sig")
            .and_then(b64url_decode)
            .and_then(|b| <[u8; 64]>::try_from(b).ok());
        sig.ok_or_else(|| {
            let msg = "host sent no 64-byte base64url sig";
            self.failed.get_or_insert_with(|| msg.to_owned());
            HostError(msg.to_owned())
        })
    }
}

// ---------- requests ----------

fn committed(c: Committed, board: &str) -> Value {
    o(vec![
        ("receipt", st(&c.receipt)),
        ("seq", num(c.seq)),
        (
            "wake",
            Value::Array(c.wake.iter().map(|w| w.to_value(board)).collect()),
        ),
        ("cascades", Value::Bool(c.cascades)),
    ])
}

fn ok(v: Value) -> Value {
    o(vec![("ok", v)])
}

/// The spec's error body (section 9) plus the HTTP status the shell should use.
fn refused(r: &Refusal) -> Value {
    let mut v = r.to_value();
    if let Value::Object(m) = &mut v {
        m.push(("status".to_owned(), num(i64::from(r.status()))));
    }
    v
}

fn bad_request(path: &str, message: &str) -> Value {
    refused(&Refusal::new("bad_request", message).detail("path", path))
}

/// Handle one request against `host`. Never panics on bad input.
pub fn dispatch(host: &mut dyn Host, request: &str) -> String {
    let req = match jcs::parse(request.as_bytes()) {
        Ok(v) => v,
        Err(e) => {
            return to_text(&refused(
                &Refusal::new("not_plain_json", "request is not plain JSON")
                    .detail("reason", e.as_str()),
            ));
        }
    };
    let op = field_str(&req, "op").unwrap_or_default();

    if op == "open" {
        let Some(board) = field_str(&req, "board") else {
            return to_text(&bad_request(
                "open",
                "open needs board and one of seed or key",
            ));
        };
        let signer = match (field(&req, "seed"), field(&req, "key")) {
            (Some(seed), None) => {
                let Some(seed) = (match seed {
                    Value::String(s) => hex32(s),
                    _ => None,
                }) else {
                    return to_text(&bad_request("seed", "seed must be 64 hex digits"));
                };
                BoardSigner::Seed(Ed25519Signer::from_seed(&seed))
            }
            (None, Some(key)) => {
                let Some(signer) = (match key {
                    Value::String(s) => HostSigner::from_key_id(s),
                    _ => None,
                }) else {
                    return to_text(&bad_request(
                        "key",
                        "key must be ed25519: and the base64url of a 32-byte public key",
                    ));
                };
                BoardSigner::Host(signer)
            }
            _ => {
                return to_text(&bad_request(
                    "open",
                    "open needs board and exactly one of seed or key",
                ));
            }
        };
        return match Board::new(board, signer) {
            Ok(b) => {
                let key = b.signer().key_id();
                BOARD.with(|cell| *cell.borrow_mut() = Some(b));
                to_text(&ok(o(vec![("key", st(&key))])))
            }
            Err(r) => to_text(&refused(&r)),
        };
    }

    BOARD.with(|cell| {
        let guard = cell.borrow();
        let Some(board) = guard.as_ref() else {
            return to_text(&bad_request("op", "call open first"));
        };
        let id = board.id().to_owned();
        let agent = field_str(&req, "agent").unwrap_or_default();
        let result: Result<Value, Error> = match op {
            "init" => {
                let Some(nonce) = field_str(&req, "nonce").and_then(hex16) else {
                    return to_text(&bad_request(
                        "nonce",
                        "init needs 16 random bytes as 32 hex digits",
                    ));
                };
                board.init(host, &nonce).map(|_| o(vec![]))
            }
            "send" | "forward" => {
                // The envelope travels as its raw JSON text, so duplicate
                // names are still visible and its depth limit is its own,
                // not shared with this request's wrapper.
                let Some(text) = field_str(&req, "envelope") else {
                    return to_text(&bad_request(
                        "envelope",
                        "send needs the envelope as JSON text",
                    ));
                };
                // `forward` (section 12.5): a machine speaks for the agent,
                // and peer policy takes the place of the token check.
                let machine = match op {
                    "forward" => match field_str(&req, "machine") {
                        Some(m) => Some(m),
                        None => {
                            return to_text(&bad_request(
                                "machine",
                                "forward needs the machine's key_id",
                            ));
                        }
                    },
                    _ => None,
                };
                let parsed = match parse_envelope(text) {
                    Ok(v) => v,
                    Err(r) => return to_text(&refused(&r)),
                };
                let envelope = &parsed;
                let sent = match machine {
                    Some(machine) => board.forward(host, machine, agent, envelope),
                    None => board.send(host, agent, envelope),
                };
                return match sent {
                    Ok(Sent::Committed(c)) => to_text(&ok(committed(c, &id))),
                    Ok(Sent::Duplicate(r)) => to_text(&o(vec![("duplicate", st(&r))])),
                    Ok(Sent::ExpireFirst(card)) => to_text(&o(vec![("expire_first", st(&card))])),
                    Err(e) => error_text(e),
                };
            }
            "query" => {
                let Some(machine) = field_str(&req, "machine") else {
                    return to_text(&bad_request("machine", "query needs the machine's key_id"));
                };
                // The board says which tools there are, after peer policy.
                let tool = field_str(&req, "tool").unwrap_or_default();
                let args = field(&req, "args").cloned().unwrap_or(o(vec![]));
                board.query(host, machine, agent, tool, &args)
            }
            "expire" => board
                .expire(host, field_str(&req, "card").unwrap_or_default())
                .map(|c| c.map_or(Value::Null, |c| committed(c, &id))),
            "cascade_next" => board.cascade_next(host).map(|c| match c {
                Cascade::Committed(c) => committed(c, &id),
                Cascade::Dropped => o(vec![("dropped", Value::Bool(true))]),
                Cascade::Empty => Value::Null,
            }),
            "cascades_queued" => board.cascades_queued(host).map(Value::Bool),
            "next_expiry" => board.next_expiry(host).map(|t| {
                t.map_or(Value::Null, |(at, card)| {
                    o(vec![("at", num(at)), ("card", st(&card))])
                })
            }),
            "inbox" => board
                .inbox(host, agent, field_int(&req, "limit"))
                .and_then(|i| i.to_value()),
            "ack" => {
                let (Some(epoch), Some(through)) =
                    (field_str(&req, "epoch"), field_int(&req, "through"))
                else {
                    return to_text(&bad_request("ack", "ack needs epoch and through"));
                };
                board.ack(host, agent, epoch, through).map(|a| a.to_value())
            }
            "ready" => board
                .ready(host, agent, field_int(&req, "limit"))
                .map(|c| ready_value(&c)),
            "get_card" => board
                .get_card(host, agent, field_str(&req, "card_id").unwrap_or_default())
                .and_then(|c| c.to_value()),
            "list_cards" => CardListQuery::from_args(&req)
                .and_then(|query| board.list_cards(host, agent, query))
                .map(|c| c.to_value()),
            "whoami" => board.whoami(host, agent).map(|w| w.to_value()),
            "cards" => board
                .cards(
                    host,
                    agent,
                    CardQuery {
                        card: field_str(&req, "card"),
                        state: field_str(&req, "state"),
                        after_updated: field_int(&req, "after_updated"),
                        after: field_str(&req, "after"),
                        limit: field_int(&req, "limit"),
                    },
                )
                .map(|c| c.to_value()),
            "moved" => board.moved(host).map(|m| m.map_or(Value::Null, |h| st(&h))),
            "home" => board
                .home_record(host, field_str(&req, "locator").unwrap_or_default())
                .map(|r| o(vec![("record", st(&r))])),
            "move" => board
                .move_to(
                    host,
                    field_str(&req, "locator").unwrap_or_default(),
                    field_str(&req, "from"),
                )
                .map(|(c, record)| {
                    let mut v = committed(c, &id);
                    if let Value::Object(m) = &mut v {
                        m.push(("record".to_owned(), st(&record)));
                    }
                    v
                }),
            "export" => board.export(host),
            "import" => {
                // The export travels as JSON text, like an envelope.
                let Some(text) = field_str(&req, "export") else {
                    return to_text(&bad_request(
                        "export",
                        "import needs the export as JSON text",
                    ));
                };
                let dump = match jcs::parse(text.as_bytes()) {
                    Ok(v) => v,
                    Err(e) => {
                        return to_text(&refused(
                            &Refusal::new("not_plain_json", "export is not plain JSON")
                                .detail("reason", e.as_str()),
                        ));
                    }
                };
                board
                    .import(host, &dump, field_str(&req, "locator").unwrap_or_default())
                    .map(|r| o(vec![("record", st(&r))]))
            }
            other => return to_text(&bad_request("op", &format!("unknown op {other}"))),
        };
        match result {
            Ok(v) => to_text(&ok(v)),
            Err(e) => error_text(e),
        }
    })
}

fn error_text(e: Error) -> String {
    match e {
        Error::Refused(r) => to_text(&refused(&r)),
        Error::Host(h) => to_text(&o(vec![("host_error", st(&h.0))])),
    }
}

fn hex16(s: &str) -> Option<[u8; 16]> {
    let wide = hex32(&format!("{s}{}", "0".repeat(32)))?;
    (s.len() == 32)
        .then(|| wide[..16].try_into().ok())
        .flatten()
}

fn hex32(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(s.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(out)
}

// ---------- wasm exports ----------

#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;

    #[link(wasm_import_module = "env")]
    unsafe extern "C" {
        fn host(ptr: u32, len: u32) -> u64;
    }

    fn take(ptr: u32, len: u32) -> String {
        // SAFETY: the buffer was produced by `alloc` with exactly `len` bytes
        // and ownership passes to us here.
        let bytes = unsafe { Vec::from_raw_parts(ptr as *mut u8, len as usize, len as usize) };
        String::from_utf8(bytes).unwrap_or_default()
    }

    fn give(s: String) -> u64 {
        let mut b = s.into_bytes().into_boxed_slice();
        let (ptr, len) = (b.as_mut_ptr() as u64, b.len() as u64);
        std::mem::forget(b);
        ptr << 32 | len
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn alloc(len: u32) -> u32 {
        let mut b = vec![0u8; len as usize].into_boxed_slice();
        let ptr = b.as_mut_ptr() as u32;
        std::mem::forget(b);
        ptr
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn dealloc(ptr: u32, len: u32) {
        drop(take(ptr, len));
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn call(ptr: u32, len: u32) -> u64 {
        let request = take(ptr, len);
        let mut h = JsonHost::new(|req: &str| {
            let out = give(req.to_owned());
            // SAFETY: `host` is the shell's import; it reads our buffer and
            // returns one of its own, allocated with `alloc`.
            let packed = unsafe { host((out >> 32) as u32, out as u32) };
            dealloc((out >> 32) as u32, out as u32);
            take((packed >> 32) as u32, packed as u32)
        });
        give(h.run(&request))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOARD_ID: &str = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
    const SEED: &str = "0707070707070707070707070707070707070707070707070707070707070707";

    fn no_host() -> JsonHost<impl FnMut(&str) -> String> {
        JsonHost::new(|_: &str| r#"{"error":"no host"}"#.to_owned())
    }

    fn open(members: &str) -> Value {
        let req = format!(r#"{{"op":"open","board":"{BOARD_ID}"{members}}}"#);
        jcs::parse(no_host().run(&req).as_bytes()).unwrap()
    }

    fn seed_key() -> String {
        Ed25519Signer::from_seed(&[7; 32]).key_id()
    }

    fn refusal_path(v: &Value) -> Option<&str> {
        assert_eq!(field_str(v, "error"), Some("bad_request"), "{v:?}");
        field(v, "details").and_then(|d| field_str(d, "path"))
    }

    #[test]
    fn open_with_seed_or_key_reports_the_same_key() {
        let by_seed = open(&format!(r#","seed":"{SEED}""#));
        let key = seed_key();
        assert_eq!(
            field(&by_seed, "ok").and_then(|v| field_str(v, "key")),
            Some(key.as_str())
        );
        let by_key = open(&format!(r#","key":"{key}""#));
        assert_eq!(
            field(&by_key, "ok").and_then(|v| field_str(v, "key")),
            Some(key.as_str())
        );
    }

    #[test]
    fn open_needs_exactly_one_of_seed_or_key() {
        let key = seed_key();
        assert_eq!(refusal_path(&open("")), Some("open"));
        assert_eq!(
            refusal_path(&open(&format!(r#","seed":"{SEED}","key":"{key}""#))),
            Some("open")
        );
        let no_board = jcs::parse(
            no_host()
                .run(&format!(r#"{{"op":"open","key":"{key}"}}"#))
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(refusal_path(&no_board), Some("open"));
    }

    #[test]
    fn open_refuses_a_malformed_seed_or_key() {
        assert_eq!(refusal_path(&open(r#","seed":"07""#)), Some("seed"));
        assert_eq!(refusal_path(&open(r#","seed":7"#)), Some("seed"));
        let key = seed_key();
        for bad in [
            format!(r#","key":"{}""#, &key["ed25519:".len()..]),
            format!(r#","key":"{key}A""#),
            r#","key":"ed25519:AAAA""#.to_owned(),
            r#","key":7"#.to_owned(),
        ] {
            assert_eq!(refusal_path(&open(&bad)), Some("key"), "{bad}");
        }
    }

    #[test]
    fn sign_sends_the_message_and_reads_the_signature() {
        let mut seen = Vec::new();
        let sig = b64url(&[3; 64]);
        let mut h = JsonHost::new(|req: &str| {
            seen.push(req.to_owned());
            format!(r#"{{"sig":"{sig}"}}"#)
        });
        assert_eq!(Host::sign(&mut h, b"hello\n"), Ok([3; 64]));
        assert!(h.failed.is_none());
        drop(h);
        assert_eq!(seen, [format!(r#"{{"sign":"{}"}}"#, b64url(b"hello\n"))]);
    }

    #[test]
    fn only_an_exact_admission_answer_admits() {
        let ask = |answer: &str| {
            let mut h = JsonHost::new(|_: &str| answer.to_owned());
            let out = Host::admit(&mut h, &Admission::default());
            (out, h.failed)
        };
        assert_eq!(ask(r#"{"admit":true}"#), (Ok(()), None));
        assert_eq!(
            ask(r#"{"retry_after_ms":5}"#),
            (Err(Limited::from(5)), None)
        );
        let named = Limited {
            retry_after_ms: 5,
            limit: Some("x".to_owned()),
        };
        assert_eq!(
            ask(r#"{"retry_after_ms":5,"limit":"x"}"#),
            (Err(named), None)
        );
        for bad in [
            "{}",
            "null",
            "[]",
            "true",
            r#"{"limit":"x"}"#,
            r#"{"admit":false}"#,
            r#"{"admit":1}"#,
            r#"{"admit":true,"retry_after_ms":5}"#,
            r#"{"admit":true,"limit":"x"}"#,
            r#"{"retry_after_ms":null}"#,
            r#"{"retry_after_ms":-1}"#,
            r#"{"retry_after_ms":1.5}"#,
            r#"{"retry_after_ms":"5"}"#,
            r#"{"retry_after_ms":5,"limit":null}"#,
            r#"{"retry_after_ms":5,"limit":""}"#,
            r#"{"retry_after_ms":5,"extra":1}"#,
        ] {
            let (out, failed) = ask(bad);
            assert!(out.is_err(), "{bad}");
            assert!(failed.is_some(), "{bad}");
        }
    }

    #[test]
    fn a_denial_keeps_a_limit_that_is_well_formed() {
        let ask = |answer: &str| {
            let mut h = JsonHost::new(|_: &str| answer.to_owned());
            let out = Host::approve(&mut h, &Value::Null);
            (out, h.failed)
        };
        let deny = |limit: Option<&str>| {
            let limit = limit.map(str::to_owned);
            (Approval::Deny { limit }, None)
        };
        assert_eq!(ask(r#"{"approval":"allow"}"#), (Approval::Allow, None));
        assert_eq!(ask(r#"{"approval":"deny"}"#), deny(None));
        let longest = "x".repeat(64);
        for name in ["open_approvals", "x", longest.as_str()] {
            let answer = format!(r#"{{"approval":"deny","limit":"{name}"}}"#);
            assert_eq!(ask(&answer), deny(Some(name)));
        }
        // The limit is 64 bytes, not characters.
        for limit in [
            r#""""#.to_owned(),
            format!(r#""{longest}x""#),
            format!(r#""{}""#, "\u{20ac}".repeat(22)),
            "null".to_owned(),
            "7".to_owned(),
            "true".to_owned(),
            r#"["x"]"#.to_owned(),
            r#"{"limit":"x"}"#.to_owned(),
        ] {
            let answer = format!(r#"{{"approval":"deny","limit":{limit}}}"#);
            assert_eq!(ask(&answer), deny(None), "{answer}");
        }
        // No answer of the gate, so it names no limit either.
        for bad in [
            "{}",
            "null",
            "[]",
            r#"{"limit":"x"}"#,
            r#"{"approval":null,"limit":"x"}"#,
            r#"{"approval":"no","limit":"x"}"#,
        ] {
            assert_eq!(ask(bad), deny(None), "{bad}");
        }
        for broken in ["", r#"{"error":"the gate is down","limit":"x"}"#] {
            let (out, failed) = ask(broken);
            assert_eq!(out, Approval::Deny { limit: None }, "{broken}");
            assert!(failed.is_some(), "{broken}");
        }
    }

    #[test]
    fn only_an_exact_edge_list_is_read() {
        let ask = |answer: &str| {
            let mut seen = Vec::new();
            let mut h = JsonHost::new(|req: &str| {
                seen.push(req.to_owned());
                answer.to_owned()
            });
            let out = Host::edges(&mut h, "alice");
            let failed = h.failed.take();
            drop(h);
            assert_eq!(seen, [r#"{"edges":"alice"}"#]);
            (out, failed)
        };
        let list = |edges: Vec<Edge>, complete| Ok(EdgeList { edges, complete });
        assert_eq!(
            ask(r#"{"edges":[],"complete":false}"#),
            (list(vec![], false), None)
        );
        let edge = Edge {
            action: "send:message".to_owned(),
            resource: "bob".to_owned(),
        };
        assert_eq!(
            ask(r#"{"edges":[{"action":"send:message","resource":"bob"}],"complete":true}"#),
            (list(vec![edge], true), None)
        );
        for bad in [
            "{}",
            "null",
            "[]",
            r#"{"edges":[]}"#,
            r#"{"complete":true}"#,
            r#"{"edges":null,"complete":false}"#,
            r#"{"edges":{},"complete":false}"#,
            r#"{"edges":[],"complete":1}"#,
            r#"{"edges":[],"complete":true,"more":1}"#,
            r#"{"edges":[null],"complete":true}"#,
            r#"{"edges":[{"action":"send:message"}],"complete":true}"#,
            r#"{"edges":[{"action":"send:message","resource":1}],"complete":true}"#,
            r#"{"edges":[{"action":"send:message","resource":"bob","subject":"alice"}],"complete":true}"#,
        ] {
            let (out, failed) = ask(bad);
            let text = "host sent a malformed edge list".to_owned();
            assert_eq!(out, Err(HostError(text.clone())), "{bad}");
            assert_eq!(failed, Some(text), "{bad}");
        }
        let (out, failed) = ask(r#"{"error":"no roster"}"#);
        assert!(out.is_err());
        assert_eq!(failed.as_deref(), Some("no roster"));
    }

    #[test]
    fn an_oversized_envelope_text_is_refused_as_documented() {
        let send = |envelope: &str| {
            open(&format!(r#","seed":"{SEED}""#));
            let request = o(vec![
                ("op", st("send")),
                ("agent", st("alice")),
                ("envelope", st(envelope)),
            ]);
            jcs::parse(no_host().run(&to_text(&request)).as_bytes()).unwrap()
        };
        let big = format!("[{}1]", "1,".repeat(200_000));
        let v = send(&big);
        assert_eq!(field_str(&v, "error"), Some("too_large"));
        assert_eq!(field_int(&v, "status"), Some(413));
        assert_eq!(
            field(&v, "details").and_then(|d| field_int(d, "limit")),
            Some(262_144)
        );
        let v = send(&format!(r#"{{"a":1,"a":{big}}}"#));
        assert_eq!(field_str(&v, "error"), Some("not_plain_json"));
        assert_eq!(
            field(&v, "details").and_then(|d| field_str(d, "reason")),
            Some("duplicate_name")
        );
    }

    #[test]
    fn a_bad_sign_answer_fails_the_call() {
        for answer in [
            r#"{"error":"hsm offline"}"#.to_owned(),
            "{}".to_owned(),
            r#"{"sig":7}"#.to_owned(),
            format!(r#"{{"sig":"{}"}}"#, b64url(&[3; 63])),
            format!(r#"{{"sig":"{}"}}"#, b64url(&[3; 65])),
            format!(r#"{{"sig":"{}="}}"#, b64url(&[3; 64])),
            "not json".to_owned(),
        ] {
            let mut h = JsonHost::new(|_: &str| answer.clone());
            assert!(Host::sign(&mut h, b"m").is_err(), "{answer}");
            assert!(h.failed.is_some(), "{answer}");
        }
    }
}
