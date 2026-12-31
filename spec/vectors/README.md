# Shared test vectors

Shared vectors for [spec/v1.md](../v1.md). Three files are about canonical JSON (section 3). Every implementation that parses or hashes board data runs them: if two implementations disagree on one byte, duplicate checks and receipt chains break between them. Four files are about signed objects: signatures and receipts (section 8), home records (section 12.3) and federation frames (section 12.5). An implementation runs those for the objects it checks.

| File | Vectors | What it checks |
| -- | -- | -- |
| `canonical.json` | 25 | RFC 8785 serialization of a parsed value: member order by UTF-16 code units, string escaping, number forms. Includes the RFC's own examples. |
| `numbers.json` | 3,668 | Number serialization from IEEE 754 bits: RFC 8785 appendix B values, the decimal/exponent switch points, 2,000 random doubles, 1,000 short decimals, 200 exact ties, and non-finite values that must fail. |
| `plain.json` | 57 | Admission under section 3.1: what is accepted, and why each refusal is refused. |
| `signatures.json` | 14 keys, 17 signatures | Strict Ed25519 (section 8.5): which keys a verifier may use, and which signatures it accepts. |
| `receipts.json` | 31 | Receipt chains under the seven checks of section 8.5. |
| `homes.json` | 33 records, 10 choices | Home records (section 12.3): which are valid, and which home a reader picks from several. |
| `frames.json` | 51 | Federation frames under the nine checks of section 12.5. |

## How to run them

**`canonical.json`.** Parse `input` as JSON text. None of these inputs has duplicate names, lone surrogates or depth over 32. Canonicalize the value, then compare it with `canonical` (UTF-8 text) and `sha256` (lower-case hex SHA-256 of those bytes). `plain` tells you whether the value also passes section 3.1; when it is `false`, only the integer range rule fails.

**`numbers.json`.** `bits` is a binary64 value written as 16 big-endian hex digits. Serialize it and compare with `canonical`. A vector with `error: "not_finite"` must fail to serialize.

**`plain.json`.** The input is either `input` (text, encode as UTF-8) or `input_hex` (raw bytes, used where the input is not valid UTF-8). With `refuse`, parsing must refuse with that reason. Without it, the input is accepted, canonicalizes to `canonical`, and hashes to `sha256`.

Refusal reasons:

| Reason | Meaning |
| -- | -- |
| `syntax` | Not RFC 8259 JSON, including a leading byte order mark |
| `invalid_utf8` | Bytes are not UTF-8 |
| `duplicate_name` | Two members of one object have the same name after unescaping |
| `lone_surrogate` | A `\uD800`-`\uDFFF` escape is not part of a valid pair |
| `too_deep` | Nesting deeper than 32; the outermost container is depth 1 |
| `not_finite` | A number overflows to infinity |
| `integer_out_of_range` | A number with no fractional part is outside plus or minus 2^53 - 1 |

Every reason is the wire error `not_plain_json`; the reason is only for tests and logs. No vector has two faults, so the reason is unambiguous.

### Signed objects

In the next four files, every receipt, envelope, record and frame is JSON text in a string. Read it with your own parser for plain JSON (section 3.1). Every vector has an `id`, a `note` that says what it is or what is wrong with it, and `valid`.

`valid` is what every implementation must match. `check` is for one that also reports which check failed, by the numbers of section 8.5 or 12.5. An invalid vector has one fault, except where its note names two.

**`signatures.json`.** `keys`: may a verifier use `key` at all? `vectors`: is `sig` a signature of `message` by `key`? `message` is text, and its UTF-8 bytes are what is signed. It starts with the domain prefix. Where a vector has a `signer`, that test key signed it in the normal way: signing `message` with the key must give exactly `sig`, so you can test a signer too. If your code has more than one signature function, for receipts, home records and frames, run this file through each of them.

**`receipts.json`.** Verify `receipts`, in the order given, against the trusted board key `key`. Where there are `envelopes`, they are the stored envelopes in the same order, and check 7 runs too. `check` is the lowest number that fails, over all the receipts.

**`homes.json`.** `vectors`: verify `record` for the board `board` with the trusted board key `key`. `reason` is only for this repository's tests and for logs, as section 12.3 numbers nothing. `choices`: pick the home from `records`. `choice` is `home` (then `home` is its locator), `none` when no record is valid, or `fork` when two valid ones share the highest `since` and name different homes.

**`frames.json`.** A machine receives `frame`. The rest of the vector is what it knows:

| Member | Meaning |
| -- | -- |
| `me` | Its own machine key |
| `connection` | The endpoint ID of the connection that the frame came over |
| `now` | Its clock |
| `seen` | The `(from, id)` pairs that it took in the last 600 seconds. None when absent |
| `sent` | The one `forward` or `query` that still waits for its reply: `type`, `to`, `id`, `board`, the `tool` of a query, and `board_key`, the trusted key of that board. None when absent |

`valid` means that the frame passes the nine checks, not that the call in it succeeds. Run check 1 first, because the others read the members that it checks. An invalid frame that passes check 1 fails exactly one of the others, so their order does not matter.

If you run a whole receiver and not only the nine checks, it also needs to know who the home of the board is: `me` in every `forward` and `query`, and the sender in every valid `event`, `result` and `answer`, except that `result-error` comes from a former home. The forward behind `result-receipt` carried envelope 4 of `chain` in `receipts.json`.

### What has no vector

No vector is not a rule. These cases are left out on purpose:

- The size limit of a frame: the vector would be 393 KB.
- A frame whose `sig` is not 64 bytes of base64url. It fails check 1 or check 4, and is dropped either way.
- A frame whose `from`, `to`, `board`, `agent`, `re`, `receipt` or `error` has a wrong form of its own, such as an `agent` of `@board` or an `error` without a `message`. Check 1 does not name these. The code here drops such a frame at check 1. Another implementation may drop it at a later check, or answer it.
- A receipt in a `result` that names another key than the one that signed it, or that the board key signed for another board. A board key serves one board and never makes such a receipt.
- A receipt with a member that section 8.1 does not have. A reader SHOULD refuse it (section 15.1), but the checks of section 8.5 do not look for it.
- The second half of check 7, that the receiver is or was the board's home. It needs the state of a home.
- Two rules of section 12.5 outside the nine checks: an `event` is accepted only from the board's current home, and the `envelope` of a receipt is the hash of the envelope that was forwarded.
- A board ID whose first character is over 7. It is no ULID, but a reader may refuse it before it reads a record.
- Receipts that are not plain JSON. `plain.json` covers the parser, and a reader refuses them before check 1.
- The edges of the 600 seconds of check 6. The spec says "at least", so implementations may differ.
- Board tickets, and whole move exports. The signature of an export is in `signatures.json`.

## Test keys

`signers` in `signatures.json` lists the keys that signed the vectors. The seed of each (RFC 8032 section 5.1.5) is the SHA-256 of its `label`, as UTF-8.

**These keys are public. Anybody can make them from their labels. Never use one for a board or a machine.**

## Where the expected values come from

`generate.ts` writes all seven files deterministically. Canonical bytes come from the ECMAScript functions RFC 8785 is defined against: `Number.prototype.toString` and `JSON.stringify`. Refusals are written by hand. The generator stops if its output disagrees with the known answers printed in RFC 8785.

Two more checks keep that output honest:

- The Rust crate (`crates/jcs`) re-derives every vector with no JavaScript involved. While it was being written, it found that Rust's float formatter rounds an exact tie up, where ECMAScript picks the even digit (`1424953923781206.25` becomes `…6.2`). The 200 tie vectors exist because of that.
- A Python check, run while building this set, confirmed that every number vector round-trips, uses the fewest digits possible, and takes the even digit on every true tie.

For signed objects, every `valid`, `check`, `reason` and `choice` is written by hand from the spec, in `signed.ts`. The generator runs no verifier and imports nothing that the vectors test. Ordinary signatures come from `node:crypto`. No library makes the crafted ones, such as an `S` over the group order, so `ed25519.ts` does. A mistake there is noticed in these ways:

- Both signers must give the test signatures of RFC 8032 section 7.1, each time the generator runs.
- The Rust tests sign every vector that has a `signer` again, with `ed25519-dalek`, and must get the same bytes.
- A board and a machine key of the Rust core, given the same envelopes, clock and keys, must make the chain, the home record and the frame byte for byte.
- The valid vectors must fit the [JSON schemas](../schemas/).
- The Rust core and the TypeScript verifier were written apart, and must agree on every verdict and every check number.

```sh
bun spec/vectors/generate.ts           # rewrite the files
bun spec/vectors/generate.ts --check   # CI: fail if they are out of date
```

Once version 1 is frozen, vectors may be added, but none is changed.

## Implementations checked in CI

| Implementation | Path | Run |
| -- | -- | -- |
| Rust, no dependencies (for the board core, daemon and federation) | `crates/jcs` | `cargo test` |
| TypeScript (for the shells and clients) | `packages/jcs` | `bun run test` |
| Rust board core: signed objects | `crates/core` | `cargo test` |
| TypeScript verifier of the conformance suite: signed objects | `packages/conformance` | `bun run test` |

The TypeScript `checkPlain` also covers values that arrive already parsed, such as MCP tool arguments (section 3.2). Those cannot carry duplicate names, but they can carry lone surrogates or non-JSON values.
