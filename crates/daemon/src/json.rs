//! Reading JSON that someone else wrote.
//!
//! An agent may give a payload any member names. serde_json reads two of them
//! its own way when it is built with `raw_value`, which partyline turns on, or
//! `arbitrary_precision`: a [`Value`] read from an object whose first member
//! has such a name is the JSON inside that member, not the object, or an error
//! when it holds none. A message read like that is not the one that was sent,
//! and its receipt then fails a check. So whatever may carry another party's
//! object becomes a [`Value`] here, or through
//! [`crate::federation::to_json`], and never by deserializing a `Value`, nor
//! a type that holds one.

use caravanserai_core::jcs;
use serde::de::{Deserialize, Deserializer, Error, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Number, Value};

use crate::federation::to_json;

/// How deep a home's answer may nest: an envelope at its own limit, inside a
/// batch, a message, `result`, `structuredContent`, `items` and an item.
const ANSWER_DEPTH: usize = jcs::MAX_DEPTH + 6;

/// A home's answer, or a page in it, read by the core's own parser: JSON that
/// every parser reads the same way, or `None`.
pub fn plain(bytes: &[u8]) -> Option<Value> {
    to_json(&jcs::parse_plain_within(bytes, ANSWER_DEPTH).ok()?)
}

/// Any JSON, plain or not, with every object as it is written.
pub fn from_slice(bytes: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice::<AsWritten>(bytes).map(|v| v.0)
}

/// [`from_slice`], of text.
pub fn from_str(text: &str) -> serde_json::Result<Value> {
    from_slice(text.as_bytes())
}

/// A [`Value`] whose `Deserialize` knows no special member names.
struct AsWritten(Value);

impl<'de> Deserialize<'de> for AsWritten {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(AsWrittenVisitor).map(AsWritten)
    }
}

struct AsWrittenVisitor;

impl<'de> Visitor<'de> for AsWrittenVisitor {
    type Value = Value;

    fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("any JSON value")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }

    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_f64<E: Error>(self, v: f64) -> Result<Value, E> {
        Number::from_f64(v)
            .map(Value::Number)
            .ok_or_else(|| E::custom("a number that is not finite"))
    }

    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_string<E>(self, v: String) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(AsWritten(v)) = seq.next_element()? {
            items.push(v);
        }
        Ok(Value::Array(items))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut members = Map::new();
        while let Some((name, AsWritten(v))) = map.next_entry::<String, _>()? {
            members.insert(name, v);
        }
        Ok(Value::Object(members))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The names serde_json uses itself.
    const NAMES: [&str; 2] = [
        "$serde_json::private::RawValue",
        "$serde_json::private::Number",
    ];

    #[test]
    fn every_object_is_read_as_it_is_written() {
        for name in NAMES {
            for inner in ["[1,2]", "not json", "1"] {
                for text in [
                    format!(r#"{{"{name}":"{inner}"}}"#),
                    format!(r#"{{"a":[{{"{name}":"{inner}","b":1}}]}}"#),
                    format!(r#"{{"{name}":{{"{name}":"{inner}"}}}}"#),
                ] {
                    for v in [plain(text.as_bytes()).unwrap(), from_str(&text).unwrap()] {
                        assert_eq!(v.to_string(), text);
                    }
                }
            }
        }
    }

    /// The same as serde_json for everything else. This also fails if some
    /// dependency turns on `arbitrary_precision`, under which serde_json hands
    /// out numbers as objects.
    #[test]
    fn everything_else_is_read_as_serde_json_does() {
        for text in [
            r#"[null,true,-1,0,1.5,-0.0,1e300,18446744073709551615,99999999999999999999]"#,
            r#"{"a":1,"b":{"c":["é😀\n\u0000",{}]},"a":2}"#,
            r#""x""#,
            "[1,2",
            "{} {}",
            "1e999",
            "",
        ] {
            let theirs = serde_json::from_str::<Value>(text);
            assert_eq!(from_str(text).ok(), theirs.ok(), "{text}");
        }
        assert!(from_str("1.5").unwrap().is_f64());
        assert!(plain(b"1.5").unwrap().is_f64());
        assert!(plain(b"[1.0,2]").unwrap()[0].is_i64());
    }

    #[test]
    fn an_answer_is_read_only_as_plain_json() {
        for text in [r#"{"a":1,"a":2}"#, "9007199254740993", "{} {}", "[1,2"] {
            assert_eq!(plain(text.as_bytes()), None, "{text}");
        }
        let nested = |n: usize| [vec![b'['; n], vec![b']'; n]].concat();
        assert!(plain(&nested(ANSWER_DEPTH)).is_some());
        assert!(plain(&nested(ANSWER_DEPTH + 1)).is_none());
    }
}
