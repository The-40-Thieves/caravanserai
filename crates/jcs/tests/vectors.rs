//! Runs the shared vectors in spec/vectors (THE-1932).

use caravanserai_jcs::{
    Bounded, canonicalize, check_plain, format_number, parse, parse_bounded, parse_plain,
};
use serde_json::Value as J;
use sha2::{Digest, Sha256};

fn load(name: &str) -> Vec<J> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spec/vectors/").to_owned() + name;
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{path}: {e}"));
    let doc: J = serde_json::from_str(&text).unwrap();
    doc["vectors"].as_array().unwrap().clone()
}

fn s<'a>(v: &'a J, k: &str) -> &'a str {
    v[k].as_str()
        .unwrap_or_else(|| panic!("missing {k} in {v}"))
}

fn sha(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[test]
fn canonical() {
    let vectors = load("canonical.json");
    assert!(!vectors.is_empty());
    for v in &vectors {
        let id = s(v, "id");
        let value =
            parse(s(v, "input").as_bytes()).unwrap_or_else(|e| panic!("{id}: parse refused: {e}"));
        let out = canonicalize(&value).unwrap();
        assert_eq!(out, s(v, "canonical"), "{id}");
        assert_eq!(sha(&out), s(v, "sha256"), "{id}");
        assert_eq!(
            check_plain(&value).is_ok(),
            v["plain"].as_bool().unwrap(),
            "{id}: plain"
        );
        // A bounded parse takes the text at exactly its canonical length.
        let text = s(v, "input").as_bytes();
        assert_eq!(parse_bounded(text, out.len()), Ok(value), "{id}: bounded");
        assert!(parse_bounded(text, out.len() - 1).is_err(), "{id}: short");
    }
}

#[test]
fn numbers() {
    let vectors = load("numbers.json");
    assert!(vectors.len() > 3000);
    for v in &vectors {
        let bits = s(v, "bits");
        let x = f64::from_bits(u64::from_str_radix(bits, 16).unwrap());
        match v.get("canonical") {
            Some(c) => assert_eq!(format_number(x).as_deref(), c.as_str(), "{bits}"),
            None => assert_eq!(format_number(x), None, "{bits}"),
        }
    }
}

#[test]
fn plain() {
    let vectors = load("plain.json");
    assert!(!vectors.is_empty());
    for v in &vectors {
        let id = s(v, "id");
        let bytes = match v.get("input_hex") {
            Some(h) => {
                let h = h.as_str().unwrap();
                (0..h.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&h[i..i + 2], 16).unwrap())
                    .collect()
            }
            None => s(v, "input").as_bytes().to_vec(),
        };
        let got = parse_plain(&bytes);
        // Without reaching its bound, a bounded parse answers as `parse` does.
        assert_eq!(
            parse_bounded(&bytes, usize::MAX),
            parse(&bytes).map_err(Bounded::NotPlain),
            "{id}: bounded"
        );
        match v.get("refuse") {
            Some(reason) => match got {
                Err(e) => assert_eq!(e.as_str(), reason.as_str().unwrap(), "{id}"),
                Ok(_) => panic!("{id}: accepted, want refusal {reason}"),
            },
            None => {
                let value = got.unwrap_or_else(|e| panic!("{id}: refused with {e}"));
                let out = canonicalize(&value).unwrap();
                assert_eq!(out, s(v, "canonical"), "{id}");
                assert_eq!(sha(&out), s(v, "sha256"), "{id}");
            }
        }
    }
}
