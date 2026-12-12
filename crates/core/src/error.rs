//! Refusals: the error object of spec/v1.md section 10.

use crate::json::{canonical, obj};
use caravanserai_jcs::Value;

/// A refused call. `code` is a section 10 error code.
#[derive(Debug, Clone, PartialEq)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
    pub details: Vec<(String, Value)>,
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Refusal {
            code,
            message: message.into(),
            details: Vec::new(),
        }
    }

    pub fn detail(mut self, name: &str, value: impl IntoDetail) -> Self {
        self.details.push((name.to_owned(), value.into_detail()));
        self
    }

    /// The HTTP-style status of section 10.
    pub fn status(&self) -> u16 {
        match self.code {
            "unauthenticated" => 401,
            "too_large" => 413,
            "sender_mismatch" | "no_edge" | "approval_denied" | "role_denied" | "not_holder" => 403,
            "approval_pending" => 202,
            "unknown_card" | "undeclared_prerequisite" => 404,
            "rate_limited" => 429,
            "reentrant_write" => 500,
            "conflict"
            | "invalid_reply"
            | "illegal_transition"
            | "card_exists"
            | "prerequisite_failed"
            | "duplicate_prerequisite"
            | "stale_generation"
            | "stale_lease"
            | "not_ready"
            | "cycle"
            | "stale_epoch" => 409,
            _ => 400,
        }
    }

    /// `{ "error", "message", "details"? }`.
    pub fn to_value(&self) -> Value {
        let details = (!self.details.is_empty()).then(|| Value::Object(self.details.clone()));
        obj([
            ("error", Some(Value::String(self.code.to_owned()))),
            ("message", Some(Value::String(self.message.clone()))),
            ("details", details),
        ])
    }

    pub fn to_json(&self) -> String {
        canonical(&self.to_value())
    }

    pub fn bad_envelope(path: &str, message: impl Into<String>) -> Self {
        Refusal::new("bad_envelope", message).detail("path", path)
    }
}

pub trait IntoDetail {
    fn into_detail(self) -> Value;
}
impl IntoDetail for &str {
    fn into_detail(self) -> Value {
        Value::String(self.to_owned())
    }
}
impl IntoDetail for String {
    fn into_detail(self) -> Value {
        Value::String(self)
    }
}
impl IntoDetail for i64 {
    fn into_detail(self) -> Value {
        Value::Number(self as f64)
    }
}
impl IntoDetail for u64 {
    fn into_detail(self) -> Value {
        Value::Number(self as f64)
    }
}
impl IntoDetail for Value {
    fn into_detail(self) -> Value {
        self
    }
}
impl IntoDetail for Vec<String> {
    fn into_detail(self) -> Value {
        Value::Array(self.into_iter().map(Value::String).collect())
    }
}
