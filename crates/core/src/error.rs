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

/// Section 10's error table: every code and its HTTP-style status.
pub const CODES: [(&str, u16); 30] = [
    ("unauthenticated", 401),
    ("moved", 409),
    ("home_unreachable", 503),
    ("not_plain_json", 400),
    ("unsupported_version", 400),
    ("too_large", 413),
    ("bad_envelope", 400),
    ("wrong_board", 400),
    ("sender_mismatch", 403),
    ("conflict", 409),
    ("rate_limited", 429),
    ("no_edge", 403),
    ("approval_denied", 403),
    ("approval_pending", 202),
    ("invalid_reply", 409),
    ("unknown_card", 404),
    ("illegal_transition", 409),
    ("card_exists", 409),
    ("undeclared_prerequisite", 404),
    ("prerequisite_failed", 409),
    ("duplicate_prerequisite", 409),
    ("role_denied", 403),
    ("not_holder", 403),
    ("stale_generation", 409),
    ("stale_lease", 409),
    ("not_ready", 409),
    ("cycle", 409),
    ("stale_epoch", 409),
    ("bad_request", 400),
    ("reentrant_write", 500),
];

fn status_of(code: &str) -> Option<u16> {
    CODES.iter().find(|(c, _)| *c == code).map(|(_, s)| *s)
}

impl Refusal {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        debug_assert!(
            status_of(code).is_some(),
            "refusal code {code} is not in section 10"
        );
        Refusal {
            code,
            message: message.into(),
            details: Vec::new(),
        }
    }

    /// Set a detail. A name already present is replaced, so the error
    /// object never carries a duplicate member.
    pub fn detail(mut self, name: &str, value: impl IntoDetail) -> Self {
        let value = value.into_detail();
        match self.details.iter_mut().find(|(n, _)| n == name) {
            Some((_, v)) => *v = value,
            None => self.details.push((name.to_owned(), value)),
        }
        self
    }

    /// The HTTP-style status of section 10. Every code the core uses is in
    /// [`CODES`]; `Refusal::new` rejects any other in debug builds, and an
    /// unknown code in a release build reports 500, never a quiet 400.
    pub fn status(&self) -> u16 {
        status_of(self.code).unwrap_or(500)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_section_10_code_has_its_status() {
        assert_eq!(Refusal::new("stale_lease", "x").status(), 409);
        assert_eq!(Refusal::new("approval_pending", "x").status(), 202);
        assert_eq!(Refusal::new("bad_request", "x").status(), 400);
        let mut names: Vec<_> = CODES.iter().map(|(c, _)| *c).collect();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), CODES.len());
    }

    #[test]
    fn a_repeated_detail_replaces_the_first() {
        let r = Refusal::bad_envelope("/a", "x").detail("path", "/b");
        assert_eq!(r.details.len(), 1);
        assert_eq!(
            r.to_json(),
            r#"{"details":{"path":"/b"},"error":"bad_envelope","message":"x"}"#
        );
    }

    #[test]
    #[should_panic(expected = "not in section 10")]
    fn a_misspelled_code_is_caught() {
        let _ = Refusal::new("stale_generaton", "typo");
    }
}
