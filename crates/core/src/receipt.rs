//! Receipts (spec/v1.md section 8): build, sign inside the transaction, verify a chain.

use crate::json::{canonical, get, get_str, hash, n, obj, s};
use crate::{Host, HostError};
use caravanserai_jcs::Value;
use ed25519_dalek::{Signature, Signer as _, SigningKey, VerifyingKey};

/// Domain prefix for receipt signatures (section 8.3).
pub const RECEIPT_DOMAIN: &[u8] = b"caravanserai/1 receipt\n";

/// The receipt signer interface (section 14). Signing MUST be synchronous.
pub trait Signer {
    /// `ed25519:` + canonical base64url of the 32-byte public key.
    fn key_id(&self) -> String;
    /// Ed25519 signature over `message` with the board key. `host` is the
    /// host of the write being signed, for signers that delegate to it. An
    /// `Err` fails the write, so the host rolls the transaction back.
    fn sign(&self, host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError>;
}

/// A board key held in memory: the standalone default.
pub struct Ed25519Signer {
    key: SigningKey,
    key_id: String,
}

impl Ed25519Signer {
    /// From a 32-byte secret seed. The board key signs receipts only; it MUST
    /// NOT be an iroh endpoint key or an agent key (section 8.3).
    pub fn from_seed(seed: &[u8; 32]) -> Self {
        let key = SigningKey::from_bytes(seed);
        let key_id = format!("ed25519:{}", b64url(&key.verifying_key().to_bytes()));
        Ed25519Signer { key, key_id }
    }
}

impl Signer for Ed25519Signer {
    fn key_id(&self) -> String {
        self.key_id.clone()
    }
    fn sign(&self, _host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError> {
        Ok(self.key.sign(message).to_bytes())
    }
}

/// A board key the host holds (section 14 "Receipt signer"): each receipt is
/// signed through [`Host::sign`], and the core checks the signature against
/// the board's public key before it stores the receipt.
pub struct HostSigner {
    key: VerifyingKey,
    key_id: String,
}

impl HostSigner {
    /// From a board key id (`ed25519:` + canonical base64url of 32 bytes, as
    /// [`Signer::key_id`] returns). `None` if it is malformed, not a point on
    /// the curve, or a weak (small-order) key.
    pub fn from_key_id(key_id: &str) -> Option<Self> {
        let bytes: [u8; 32] = key_id
            .strip_prefix("ed25519:")
            .and_then(b64url_decode)
            .and_then(|b| b.try_into().ok())?;
        let key = VerifyingKey::from_bytes(&bytes).ok()?;
        if key.is_weak() {
            return None;
        }
        Some(HostSigner {
            key,
            key_id: key_id.to_owned(),
        })
    }
}

impl Signer for HostSigner {
    fn key_id(&self) -> String {
        self.key_id.clone()
    }
    fn sign(&self, host: &mut dyn Host, message: &[u8]) -> Result<[u8; 64], HostError> {
        let sig = host.sign(message)?;
        self.key
            .verify_strict(message, &Signature::from_bytes(&sig))
            .map_err(|_| HostError("host signature does not verify under the board key".into()))?;
        Ok(sig)
    }
}

/// RFC 4648 base64url without padding. Unused low bits are zero, so the
/// output is canonical.
pub fn b64url(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let v = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..=chunk.len() {
            out.push(A[((v >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// Decode canonical base64url; refuses padding, foreign characters and
/// non-zero unused bits (section 2).
pub fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    };
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    for chunk in s.as_bytes().chunks(4) {
        let mut v = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            v |= (val(c)? as u32) << (18 - 6 * i);
        }
        let bytes = chunk.len() - 1;
        let unused = v & ((1 << (24 - 8 * bytes)) - 1);
        if unused != 0 {
            return None;
        }
        out.extend_from_slice(&v.to_be_bytes()[1..=bytes]);
    }
    Some(out)
}

/// The card member of a receipt: the card after the write.
#[derive(Debug, Clone, PartialEq)]
pub struct ReceiptCard {
    pub id: String,
    pub generation: i64,
    pub lease_epoch: i64,
}

pub struct ReceiptInput<'a> {
    pub board: &'a str,
    pub seq: i64,
    pub sender: &'a str,
    pub message_id: &'a str,
    pub envelope: &'a str,
    pub prev: &'a str,
    pub card: Option<ReceiptCard>,
    pub committed_at: i64,
}

/// Build and sign a receipt. Returns `(canonical receipt with sig, receipt hash)`.
pub fn build(
    input: ReceiptInput<'_>,
    signer: &dyn Signer,
    host: &mut dyn Host,
) -> Result<(String, String), HostError> {
    let card = input.card.map(|c| {
        obj([
            ("id", s(&c.id)),
            ("generation", n(c.generation)),
            ("lease_epoch", n(c.lease_epoch)),
        ])
    });
    let body = obj([
        ("v", n(crate::VERSION)),
        ("board", s(input.board)),
        ("seq", n(input.seq)),
        ("sender", s(input.sender)),
        ("message_id", s(input.message_id)),
        ("envelope", s(input.envelope)),
        ("prev", s(input.prev)),
        ("card", card),
        ("committed_at", n(input.committed_at)),
        ("key", s(&signer.key_id())),
    ]);
    let receipt_hash = hash(&body);
    let mut msg = RECEIPT_DOMAIN.to_vec();
    msg.extend_from_slice(canonical(&body).as_bytes());
    let sig = b64url(&signer.sign(host, &msg)?);
    let Value::Object(mut members) = body else {
        unreachable!()
    };
    members.push(("sig".to_owned(), Value::String(sig)));
    Ok((canonical(&Value::Object(members)), receipt_hash))
}

fn without_sig(r: &Value) -> Value {
    match r {
        Value::Object(m) => Value::Object(m.iter().filter(|(k, _)| k != "sig").cloned().collect()),
        other => other.clone(),
    }
}

/// Verify receipts `1..n` against a trusted board key (section 8.5, checks 1
/// to 6; check 7 when `envelopes` is given, aligned with `receipts`).
/// Returns the failing check number and a reason.
pub fn verify_chain(
    receipts: &[Value],
    board_key: &str,
    envelopes: Option<&[Value]>,
) -> Result<(), (u8, String)> {
    let key_bytes: [u8; 32] = board_key
        .strip_prefix("ed25519:")
        .and_then(b64url_decode)
        .and_then(|b| b.try_into().ok())
        .ok_or((1, "board key is not a canonical ed25519 key_id".to_owned()))?;
    let vk = VerifyingKey::from_bytes(&key_bytes).map_err(|e| (1, e.to_string()))?;
    let n = |i: usize| i + 1;
    // Each check runs over every receipt before the next check starts, so the
    // first failing check (in section 8.5 order) is the one reported.
    for (i, r) in receipts.iter().enumerate() {
        if get_str(r, "key") != Some(board_key) {
            return Err((1, format!("receipt {}: key is not the board key", n(i))));
        }
    }
    let first_board = receipts.first().and_then(|r| get_str(r, "board"));
    for (i, r) in receipts.iter().enumerate() {
        if get(r, "v").and_then(crate::json::as_int) != Some(1) {
            return Err((2, format!("receipt {}: v is not 1", n(i))));
        }
        if get_str(r, "board").is_none() || get_str(r, "board") != first_board {
            return Err((2, format!("receipt {}: board differs", n(i))));
        }
    }
    let zero = format!("sha256:{}", "0".repeat(64));
    if let Some(r) = receipts.first()
        && (get(r, "seq").and_then(crate::json::as_int) != Some(1)
            || get_str(r, "prev") != Some(zero.as_str()))
    {
        return Err((3, "receipt 1: seq is not 1 or prev is not zero".to_owned()));
    }
    for (i, r) in receipts.iter().enumerate().skip(1) {
        let seq = get(r, "seq").and_then(crate::json::as_int);
        if seq != Some(n(i) as i64) {
            return Err((4, format!("receipt {}: seq is {seq:?}", n(i))));
        }
    }
    let bodies: Vec<Value> = receipts.iter().map(without_sig).collect();
    for i in 1..receipts.len() {
        if get_str(&receipts[i], "prev") != Some(hash(&bodies[i - 1]).as_str()) {
            return Err((5, format!("receipt {}: prev does not match", n(i))));
        }
    }
    for (i, r) in receipts.iter().enumerate() {
        let sig: [u8; 64] = get_str(r, "sig")
            .and_then(b64url_decode)
            .and_then(|b| b.try_into().ok())
            .ok_or((6, format!("receipt {}: sig is not canonical", n(i))))?;
        let mut msg = RECEIPT_DOMAIN.to_vec();
        msg.extend_from_slice(canonical(&bodies[i]).as_bytes());
        vk.verify_strict(&msg, &Signature::from_bytes(&sig))
            .map_err(|_| (6, format!("receipt {}: bad signature", n(i))))?;
    }
    if let Some(envs) = envelopes {
        for (i, r) in receipts.iter().enumerate() {
            let want = envs.get(i).map(hash);
            if get_str(r, "envelope").map(str::to_owned) != want {
                return Err((7, format!("receipt {}: envelope hash does not match", n(i))));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_round_trip_and_canonical() {
        for len in 0..40 {
            let bytes: Vec<u8> = (0..len as u8).map(|b| b.wrapping_mul(37)).collect();
            let s = b64url(&bytes);
            assert_eq!(b64url_decode(&s).as_deref(), Some(bytes.as_slice()));
        }
        assert_eq!(b64url_decode("AB"), None, "non-zero unused bits");
        assert_eq!(b64url_decode("AA=="), None, "padding");
        assert_eq!(b64url_decode("A"), None);
        assert_eq!(b64url(&[0; 32]).len(), 43);
        assert_eq!(b64url(&[0; 64]).len(), 86);
    }
}
