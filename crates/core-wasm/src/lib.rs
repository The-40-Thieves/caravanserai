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
    Approval, Board, Committed, Ed25519Signer, Error, Host, HostError, Refusal, Sent, Signer, Sql,
    ready_value,
};
use std::cell::RefCell;

thread_local! {
    static BOARD: RefCell<Option<Board<Ed25519Signer>>> = const { RefCell::new(None) };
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

    fn admit(&mut self, sender: &str, kind: &str) -> Result<(), u64> {
        let v = self
            .ask(o(vec![("admit", Value::Array(vec![st(sender), st(kind)]))]))
            .map_err(|_| 1_000u64)?;
        // `{}` admits; `{"retry_after_ms": n}` limits. A retry_after_ms that
        // is present but not a non-negative integer is a broken reply: the
        // call fails (host_error) rather than letting the request through.
        match field(&v, "retry_after_ms") {
            None => Ok(()),
            Some(_) => match field_int(&v, "retry_after_ms") {
                Some(ms) if ms >= 0 => Err(ms as u64),
                _ => {
                    self.failed
                        .get_or_insert_with(|| "host sent a malformed retry_after_ms".to_owned());
                    Err(1_000)
                }
            },
        }
    }

    fn approve(&mut self, stored: &Value) -> Approval {
        match self.ask(o(vec![("approve", stored.clone())])) {
            Ok(v) => match field_str(&v, "approval") {
                Some("allow") => Approval::Allow,
                Some("hold") => Approval::Hold {
                    approval: field_str(&v, "ref").unwrap_or_default().to_owned(),
                },
                _ => Approval::Deny,
            },
            // A broken gate fails closed.
            Err(_) => Approval::Deny,
        }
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
        let (Some(board), Some(seed)) = (field_str(&req, "board"), field_str(&req, "seed")) else {
            return to_text(&bad_request("open", "open needs board and seed"));
        };
        let Some(seed) = hex32(seed) else {
            return to_text(&bad_request("seed", "seed must be 64 hex digits"));
        };
        return match Board::new(board, Ed25519Signer::from_seed(&seed)) {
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
            "send" => {
                // The envelope travels as its raw JSON text, so duplicate
                // names are still visible and its depth limit is its own,
                // not shared with this request's wrapper.
                let Some(text) = field_str(&req, "envelope") else {
                    return to_text(&bad_request(
                        "envelope",
                        "send needs the envelope as JSON text",
                    ));
                };
                let parsed = match jcs::parse(text.as_bytes()) {
                    Ok(v) => v,
                    Err(e) => {
                        return to_text(&refused(
                            &Refusal::new("not_plain_json", "envelope is not plain JSON")
                                .detail("reason", e.as_str()),
                        ));
                    }
                };
                let envelope = &parsed;
                return match board.send(host, agent, envelope) {
                    Ok(Sent::Committed(c)) => to_text(&ok(committed(c, &id))),
                    Ok(Sent::Duplicate(r)) => to_text(&o(vec![("duplicate", st(&r))])),
                    Ok(Sent::ExpireFirst(card)) => to_text(&o(vec![("expire_first", st(&card))])),
                    Err(e) => error_text(e),
                };
            }
            "expire" => board
                .expire(host, field_str(&req, "card").unwrap_or_default())
                .map(|c| c.map_or(Value::Null, |c| committed(c, &id))),
            "cascade_next" => board
                .cascade_next(host)
                .map(|c| c.map_or(Value::Null, |c| committed(c, &id))),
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
