//! How the daemon and the Bun host know each other on the loopback link
//! (`packages/core/src/federation-endpoint.ts` is the host's half).
//!
//! Both read one secret file. The secret itself never crosses the link:
//! while the host is down, another local user could listen on its port, and
//! would be sent whatever the daemon sends. The secret is the key of an
//! HMAC-SHA256 instead, over a line of text for each direction:
//!
//! * A request carries `authorization: Caravanserai <time>.<nonce>.<body>.<mac>`:
//!   the time in milliseconds, 16 random bytes, and the SHA-256 of the body.
//!   The MAC covers [`REQUEST_DOMAIN`], the method, the path and those three.
//!   The host takes a request within 30 seconds of its time, once.
//! * A response carries its MAC in [`RESPONSE_HEADER`], over
//!   [`RESPONSE_DOMAIN`], the request's nonce, the status and the SHA-256 of
//!   the body. So an answer is the host's, and is for this request.
//! * Each line of the event stream starts with its MAC and a space. The MAC
//!   covers [`LINE_DOMAIN`], the request's nonce, the line's number from 0
//!   and the line. So no line can be made up, repeated or left out.
//!
//! Every MAC and hash is lower-case hex.

use sha2::{Digest, Sha256};

pub const REQUEST_DOMAIN: &str = "caravanserai/1 federation link request\n";
pub const RESPONSE_DOMAIN: &str = "caravanserai/1 federation link response\n";
pub const LINE_DOMAIN: &str = "caravanserai/1 federation link event\n";

/// The scheme in the `authorization` header.
pub const SCHEME: &str = "Caravanserai";

/// The header a response carries its MAC in.
pub const RESPONSE_HEADER: &str = "x-caravanserai-mac";

/// The length of a MAC in hex.
pub const MAC_HEX: usize = 64;

/// HMAC-SHA256 (RFC 2104) of `message` in hex.
fn hmac(key: &[u8], message: &[&[u8]]) -> String {
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new_with_prefix(block.map(|b| b ^ 0x36));
    for part in message {
        inner.update(part);
    }
    let outer = Sha256::new_with_prefix(block.map(|b| b ^ 0x5c)).chain_update(inner.finalize());
    hex(&outer.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Whether two MACs are equal, in a time that does not depend on where they
/// differ.
pub fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// A nonce no request has used.
pub fn nonce() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness: {e}"))?;
    Ok(hex(&bytes))
}

/// The `authorization` value of one request.
pub fn authorization(
    secret: &str,
    method: &str,
    path: &str,
    time: i64,
    nonce: &str,
    body: &[u8],
) -> String {
    let body = sha(body);
    let text = format!("{method}\n{path}\n{time}\n{nonce}\n{body}");
    let mac = hmac(
        secret.as_bytes(),
        &[REQUEST_DOMAIN.as_bytes(), text.as_bytes()],
    );
    format!("{SCHEME} {time}.{nonce}.{body}.{mac}")
}

/// The MAC of the response to the request with `nonce`.
pub fn response_mac(secret: &str, nonce: &str, status: u16, body: &[u8]) -> String {
    let text = format!("{nonce}\n{status}\n{}", sha(body));
    hmac(
        secret.as_bytes(),
        &[RESPONSE_DOMAIN.as_bytes(), text.as_bytes()],
    )
}

/// The MAC of line `n` of the event stream asked for with `nonce`.
pub fn line_mac(secret: &str, nonce: &str, n: u64, line: &[u8]) -> String {
    let head = format!("{nonce}\n{n}\n");
    hmac(
        secret.as_bytes(),
        &[LINE_DOMAIN.as_bytes(), head.as_bytes(), line],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RFC 4231, test cases 1 to 4, 6 and 7 (5 truncates its output).
    #[test]
    fn hmac_matches_the_rfc_4231_vectors() {
        let counting: Vec<u8> = (1..=25).collect();
        let cases: [(&[u8], &[u8], &str); 6] = [
            (
                &[0x0b; 20],
                b"Hi There",
                "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
            ),
            (
                b"Jefe",
                b"what do ya want for nothing?",
                "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
            ),
            (
                &[0xaa; 20],
                &[0xdd; 50],
                "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe",
            ),
            (
                &counting,
                &[0xcd; 50],
                "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b",
            ),
            (
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First",
                "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54",
            ),
            (
                &[0xaa; 131],
                b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.",
                "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2",
            ),
        ];
        for (key, data, want) in cases {
            assert_eq!(hmac(key, &[data]), want);
            // Split input gives the same MAC.
            let (a, b) = data.split_at(3);
            assert_eq!(hmac(key, &[a, b]), want);
        }
    }

    /// The values the host's test reads too, so the two halves of the link
    /// cannot drift apart.
    #[test]
    fn the_link_macs_match_the_hosts() {
        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/core/test/link-macs.json"
        );
        let values: serde_json::Value =
            serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        let text = |name: &str| values[name].as_str().unwrap();
        let number = |name: &str| values[name].as_u64().unwrap();
        let (secret, nonce) = (text("secret"), text("nonce"));
        let time = values["time"].as_i64().unwrap();
        assert_eq!(
            authorization(
                secret,
                text("method"),
                text("path"),
                time,
                nonce,
                text("body").as_bytes()
            ),
            format!(
                "Caravanserai {time}.{nonce}.{}.{}",
                text("bodyHash"),
                text("requestMac")
            )
        );
        let answer = text("answer").as_bytes();
        let status = u16::try_from(number("status")).unwrap();
        assert_eq!(
            response_mac(secret, nonce, status, answer),
            text("responseMac")
        );
        assert_eq!(
            line_mac(secret, nonce, number("line"), answer),
            text("lineMac")
        );
    }

    #[test]
    fn same_compares_whole_strings() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "ab"));
        assert!(!same("", "a"));
    }
}
