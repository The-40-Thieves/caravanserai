# Canonical JSON test vectors

Shared vectors for spec/v1.md section 3 (plain JSON and RFC 8785 canonical bytes). Every implementation that parses or hashes board data runs all three files. If two implementations disagree on one byte, duplicate checks and receipt chains break between them (THE-1932).

| File | Vectors | What it checks |
| -- | -- | -- |
| `canonical.json` | 25 | RFC 8785 serialization of a parsed value: member order by UTF-16 code units, string escaping, number forms. Includes the RFC's own examples. |
| `numbers.json` | 3,668 | Number serialization from IEEE 754 bits: RFC 8785 appendix B values, the decimal/exponent switch points, 2,000 random doubles, 1,000 short decimals, 200 exact ties, and non-finite values that must fail. |
| `plain.json` | 57 | Admission under section 3.1: what is accepted, and why each refusal is refused. |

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

## Where the expected values come from

`generate.ts` writes all three files deterministically. Canonical bytes come from the ECMAScript functions RFC 8785 is defined against: `Number.prototype.toString` and `JSON.stringify`. Refusals are written by hand. The generator stops if its output disagrees with the known answers printed in RFC 8785.

Two more checks keep that output honest:

- The Rust crate (`crates/jcs`) re-derives every vector with no JavaScript involved. While it was being written, it found that Rust's float formatter rounds an exact tie up, where ECMAScript picks the even digit (`1424953923781206.25` becomes `…6.2`). The 200 tie vectors exist because of that.
- A Python check, run while building this set, confirmed that every number vector round-trips, uses the fewest digits possible, and takes the even digit on every true tie.

```sh
bun spec/vectors/generate.ts           # rewrite the files
bun spec/vectors/generate.ts --check   # CI: fail if they are out of date
```

## Implementations checked in CI

| Implementation | Path | Run |
| -- | -- | -- |
| Rust, no dependencies (for the board core, daemon and federation) | `crates/jcs` | `cargo test` |
| TypeScript (for the shells and clients) | `packages/jcs` | `bun test` |

The TypeScript `checkPlain` also covers values that arrive already parsed, such as MCP tool arguments (section 3.2). Those cannot carry duplicate names, but they can carry lone surrogates or non-JSON values.
