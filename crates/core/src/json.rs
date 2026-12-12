//! Small helpers over [`jcs::Value`].

use caravanserai_jcs::{self as jcs, Value};

pub type Obj = Vec<(String, Value)>;

/// Build an object from `(name, value)` pairs, skipping `None` values so
/// optional members are absent, never null (section 3.4).
pub fn obj<I, K>(members: I) -> Value
where
    I: IntoIterator<Item = (K, Option<Value>)>,
    K: Into<String>,
{
    Value::Object(
        members
            .into_iter()
            .filter_map(|(k, v)| v.map(|v| (k.into(), v)))
            .collect(),
    )
}

pub fn s(v: &str) -> Option<Value> {
    Some(Value::String(v.to_owned()))
}

/// An integer as a JSON number. Every integer the core emits (seq, dseq,
/// cursor, generation, lease epoch, ms times) is a counter from 0 or comes
/// from validated input, so it stays within plain JSON's 2^53 - 1; the
/// assert catches a violation in tests. It is not a panic in release: a
/// panic would trap the wasm instance mid-call.
pub fn n(v: i64) -> Option<Value> {
    debug_assert!(
        v.unsigned_abs() <= jcs::MAX_SAFE_INTEGER as u64,
        "integer {v} is outside plain JSON range"
    );
    Some(Value::Number(v as f64))
}

pub fn get<'a>(v: &'a Value, name: &str) -> Option<&'a Value> {
    match v {
        Value::Object(m) => m.iter().find(|(k, _)| k == name).map(|(_, v)| v),
        _ => None,
    }
}

pub fn get_str<'a>(v: &'a Value, name: &str) -> Option<&'a str> {
    match get(v, name) {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

/// An integer-valued number as i64, if it is one.
pub fn as_int(v: &Value) -> Option<i64> {
    match v {
        Value::Number(x) if x.fract() == 0.0 && x.abs() <= jcs::MAX_SAFE_INTEGER => Some(*x as i64),
        _ => None,
    }
}

pub fn canonical(v: &Value) -> String {
    // Every value the core builds or accepts is finite and has unique names.
    jcs::canonicalize(v).unwrap_or_default()
}

pub fn sha_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in d {
        out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0'));
        out.push(char::from_digit((b & 15) as u32, 16).unwrap_or('0'));
    }
    out
}

/// `H(x)`: `"sha256:"` + hex SHA-256 of the canonical bytes (section 3.3).
pub fn hash(v: &Value) -> String {
    format!("sha256:{}", sha_hex(canonical(v).as_bytes()))
}

/// Parse JSON text the core itself stored. Text that does not parse means
/// the store is corrupt: that is a host failure, never a silent null.
pub fn parse_stored(text: &str) -> crate::Result<Value> {
    jcs::parse(text.as_bytes())
        .map_err(|e| crate::HostError(format!("stored JSON is corrupt: {}", e.as_str())).into())
}

#[cfg(test)]
mod tests {
    use super::jcs;
    #[test]
    fn n_keeps_safe_integers_exact() {
        let max = jcs::MAX_SAFE_INTEGER as i64;
        assert_eq!(super::n(max), Some(jcs::Value::Number(max as f64)));
        assert_eq!(super::n(-max), Some(jcs::Value::Number(-max as f64)));
    }

    #[test]
    #[should_panic(expected = "outside plain JSON range")]
    fn n_rejects_an_integer_json_cannot_hold() {
        let _ = super::n(jcs::MAX_SAFE_INTEGER as i64 + 1);
    }
}
