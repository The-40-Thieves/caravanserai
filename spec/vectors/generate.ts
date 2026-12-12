// Generates the shared canonical-JSON vectors (THE-1932).
//
//   bun spec/vectors/generate.ts          write the three vector files
//   bun spec/vectors/generate.ts --check  fail if the files are out of date
//
// The expected canonical bytes come from the ECMAScript oracle that RFC 8785
// is defined against: Number.prototype.toString for numbers and
// JSON.stringify for strings. Members are sorted by UTF-16 code units.
// The Rust crate (crates/jcs) re-derives everything independently in CI.
// Refusals are hand-written expectations, not computed.

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const DIR = import.meta.dir;
const MAX_SAFE = 2 ** 53 - 1;

// ---------- oracle ----------

function oracle(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("not_finite");
    return Object.is(v, -0) ? "0" : String(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(oracle).join(",") + "]";
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // JS string order = UTF-16 code units
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + oracle(o[k])).join(",") + "}";
}

function plainOk(v: unknown): boolean {
  if (typeof v === "number") return !(Number.isInteger(v) && Math.abs(v) > MAX_SAFE);
  if (Array.isArray(v)) return v.every(plainOk);
  if (v && typeof v === "object") return Object.values(v).every(plainOk);
  return true;
}

const sha = (s: string) => createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex");

// ---------- canonical.json: RFC 8785 serialization only ----------

type Case = [id: string, note: string, input: string];

const canonicalCases: Case[] = [
  ["rfc8785-3.2.2", "RFC 8785 section 3.2.2 example: numbers, escapes, literals",
    '{\n  "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],\n  "string": "\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/",\n  "literals": [null, true, false]\n}'],
  ["rfc8785-3.2.3", "RFC 8785 section 3.2.3 sorting example: UTF-16 code unit order",
    '{"\\u20ac":"Euro Sign","\\r":"Carriage Return","\\ufb33":"Hebrew Letter Dalet With Dagesh","1":"One","\\ud83d\\ude00":"Emoji: Grinning Face","\\u0080":"Control","\\u00f6":"Latin Small Letter O With Diaeresis"}'],
  ["sort-astral-vs-private-use", "U+1F600 (D83D DE00) sorts before U+E000 in UTF-16 order, after it in code point and UTF-8 order",
    '{"\\ue000":1,"\\ud83d\\ude00":2}'],
  ["sort-astral-vs-ffff", "U+10000 sorts before U+FFFF in UTF-16 order", '{"\\uffff":1,"\\ud800\\udc00":2}'],
  ["sort-digits-as-strings", "numeric-looking names sort as strings", '{"9":1,"10":2,"1":3,"01":4}'],
  ["sort-case", "upper case sorts before lower case", '{"b":1,"a":2,"B":3,"A":4}'],
  ["sort-empty-name", "empty name sorts first", '{"a":1,"":2}'],
  ["sort-prefix", "a prefix sorts before its extensions", '{"ab":1,"a":2,"abc":3}'],
  ["sort-nested", "sorting applies at every depth; array order is kept",
    '{"z":{"y":[{"b":1,"a":2},{"d":3,"c":4}],"x":null},"a":[3,2,1]}'],
  ["no-normalization", "names are not Unicode-normalized: precomposed and combining forms are distinct",
    '{"e\\u0301":1,"\\u00e9":2}'],
  ["escape-controls", "U+0000 to U+001F: short escapes for b t n f r, lower-case \\u00xx for the rest",
    '"' + Array.from({ length: 32 }, (_, i) => "\\u" + i.toString(16).padStart(4, "0").toUpperCase()).join("") + '"'],
  ["escape-quote-backslash", "only quote and backslash are escaped among printable ASCII", '"\\"\\\\\\/ a/b"'],
  ["no-escape-del", "U+007F is not escaped", '"\\u007f"'],
  ["no-escape-line-separators", "U+2028 and U+2029 are written raw", '"\\u2028\\u2029"'],
  ["no-escape-non-ascii", "non-ASCII is written as raw UTF-8", '"\\u00e9\\u4e2d\\ud83d\\ude00\\uffff"'],
  ["surrogate-pair-escape", "an escaped surrogate pair becomes one raw 4-byte character", '"\\ud83d\\ude00"'],
  ["whitespace", "insignificant whitespace is removed", ' \t\r\n{ "a" : [ 1 , 2 ] , "b" : { } }\n '],
  ["empty-containers", "empty object and array", '{"a":{},"b":[],"c":[{}],"d":[[]]}'],
  ["literals", "true, false, null", "[true,false,null]"],
  ["top-level-scalar", "a top-level string", '"x"'],
  ["number-forms", "different spellings of the same numbers",
    "[1E3,1e+2,1.0e2,100.000,-0,-0.0,0e10,4.50,2e-3,0.000001,1e-7,123.456,-1.5]"],
  ["number-exponent-threshold-small", "1e-6 is decimal, 1e-7 switches to exponent form", "[0.000001,0.0000001,0.0000012345,1.2345e-7]"],
  ["number-exponent-threshold-large", "1e20 is decimal, 1e21 switches to exponent form", "[1e20,1e21,123456789012345680000,1.5e21]"],
  ["number-extremes", "smallest subnormal, largest finite, around 2^53",
    "[5e-324,-5e-324,1.7976931348623157e308,9007199254740991,9007199254740992,9007199254740993,-9007199254740991]"],
  ["number-shortest", "shortest round-trip digits", "[0.1,0.2,0.30000000000000004,1.1,100.1,333333333.33333329,9.999999999999997e22,1e23]"],
];

const canonical = canonicalCases.map(([id, note, input]) => {
  const c = oracle(JSON.parse(input));
  return { id, note, input, plain: plainOk(JSON.parse(input)), canonical: c, sha256: sha(c) };
});

// Known answers from RFC 8785, checked so a broken oracle cannot pass silently.
const known: Record<string, string> = {
  "rfc8785-3.2.2": '{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}',
  "rfc8785-3.2.3": '{"\\r":"Carriage Return","1":"One","\u0080":"Control","\u00f6":"Latin Small Letter O With Diaeresis","\u20ac":"Euro Sign","\ud83d\ude00":"Emoji: Grinning Face","\ufb33":"Hebrew Letter Dalet With Dagesh"}',
};
for (const [id, want] of Object.entries(known)) {
  const got = canonical.find((v) => v.id === id)!.canonical;
  if (got !== want) throw new Error(`oracle disagrees with RFC 8785 on ${id}:\n got  ${got}\n want ${want}`);
}

// ---------- numbers.json: Number serialization from IEEE 754 bits ----------

const f64 = new DataView(new ArrayBuffer(8));
const fromBits = (hex: string) => { f64.setBigUint64(0, BigInt("0x" + hex)); return f64.getFloat64(0); };
const toBits = (x: number) => { f64.setFloat64(0, x); return f64.getBigUint64(0).toString(16).padStart(16, "0"); };

// RFC 8785 appendix B, plus boundaries of the decimal/exponent switch.
const edgeBits = [
  "0000000000000000", "8000000000000000", "0000000000000001", "8000000000000001",
  "7fefffffffffffff", "ffefffffffffffff", "4340000000000000", "c340000000000000",
  "4430000000000000", "44b52d02c7e14af5", "44b52d02c7e14af6", "44b52d02c7e14af7",
  "444b1ae4d6e2ef4e", "444b1ae4d6e2ef4f", "444b1ae4d6e2ef50", "3eb0c6f7a0b5ed8c",
  "3eb0c6f7a0b5ed8d", "41b3de4355555553", "41b3de4355555554", "41b3de4355555555",
  "41b3de4355555556", "41b3de4355555557", "becbf647612f3696", "43143ff3c1cb0959",
  "000fffffffffffff", "0010000000000000", "3ff0000000000000", "bff0000000000000",
  "433fffffffffffff", "4330000000000000", "3fb999999999999a", "3fd3333333333333",
];
const nonFinite = ["7ff0000000000000", "fff0000000000000", "7ff8000000000000", "7fffffffffffffff", "fff8000000000001"];

const decimalEdges: number[] = [];
for (let e = -9; e <= 23; e++) for (const m of [1, 1.5, 9.999999999999999, 123456789]) decimalEdges.push(m * 10 ** e, -m * 10 ** e);
for (let i = 0; i <= 64; i++) decimalEdges.push(2 ** i, 2 ** i - 1, 2 ** -i);

// Deterministic random bit patterns (xorshift64*), finite only.
let s = 0x9e3779b97f4a7c15n;
const M = (1n << 64n) - 1n;
function next(): bigint {
  s ^= s >> 12n; s ^= (s << 25n) & M; s ^= s >> 27n;
  return (s * 0x2545f4914f6cdd1dn) & M;
}
const randomBits: string[] = [];
while (randomBits.length < 2000) {
  const b = next().toString(16).padStart(16, "0");
  if (Number.isFinite(fromBits(b))) randomBits.push(b);
}
// Short decimals: values people actually type, where "closest shortest" ties matter.
const shortDecimals: string[] = [];
for (let i = 0; shortDecimals.length < 1000; i++) {
  const r = Number(next() % 100000000n);
  const e = Number(next() % 40n) - 20;
  shortDecimals.push(toBits(Number(`${r}e${e}`)));
}

// Exact ties: in [2^50, 2^51) doubles are spaced 0.25 apart, so n + 0.25 and
// n + 0.75 sit exactly between two 17-digit decimals. ECMAScript takes the
// even last digit; round-half-up formatters get half of these wrong.
const ties: string[] = [];
for (let i = 0; ties.length < 200; i++) {
  const base = 2 ** 50 + Number(next() % (2n ** 50n));
  ties.push(toBits(base + (i % 2 ? 0.75 : 0.25)));
}

const seen = new Set<string>();
const numbers: Array<{ bits: string; canonical?: string; error?: string }> = [];
for (const b of [...edgeBits, ...decimalEdges.map(toBits), ...randomBits, ...shortDecimals, ...ties]) {
  if (seen.has(b)) continue;
  seen.add(b);
  numbers.push({ bits: b, canonical: oracle(fromBits(b)) });
}
for (const b of nonFinite) numbers.push({ bits: b, error: "not_finite" });

const knownNumbers: Record<string, string> = {
  "0000000000000000": "0", "8000000000000000": "0", "0000000000000001": "5e-324",
  "8000000000000001": "-5e-324", "7fefffffffffffff": "1.7976931348623157e+308",
  "4340000000000000": "9007199254740992", "4430000000000000": "295147905179352830000",
  "44b52d02c7e14af5": "9.999999999999997e+22", "44b52d02c7e14af6": "1e+23",
  "44b52d02c7e14af7": "1.0000000000000001e+23", "444b1ae4d6e2ef50": "1e+21",
  "3eb0c6f7a0b5ed8d": "0.000001", "3eb0c6f7a0b5ed8c": "9.999999999999997e-7",
};
for (const [b, want] of Object.entries(knownNumbers)) {
  const got = numbers.find((n) => n.bits === b)!.canonical;
  if (got !== want) throw new Error(`oracle disagrees with RFC 8785 appendix B on ${b}: got ${got}, want ${want}`);
}

// ---------- plain.json: admission under spec/v1.md section 3.1 ----------

type PlainCase = { id: string; note: string; input?: string; input_hex?: string; refuse?: string };
const nest = (n: number) => "[".repeat(n) + "]".repeat(n);

const plainCases: PlainCase[] = [
  // accepted
  { id: "accept-envelope-like", note: "an ordinary object", input: '{"v":1,"kind":"message","payload":{"text":"hi","n":[1,2.5,-3]}}' },
  { id: "accept-max-safe", note: "2^53 - 1 and its negative are in range", input: "[9007199254740991,-9007199254740991]" },
  { id: "accept-integer-spelled-as-float", note: "1.0e2 is the integer 100", input: "1.0e2" },
  { id: "accept-negative-zero", note: "-0 is accepted and canonicalizes to 0", input: "[-0,-0.0,-0e5]" },
  { id: "accept-fractions", note: "non-integers of any magnitude are in range", input: "[0.5,1e-300,5e-324,123456.789,-2.5e-10]" },
  { id: "accept-large-fraction", note: "a non-integer just under 2^52 keeps its fraction", input: "4503599627370495.5" },
  { id: "accept-depth-32", note: "32 nested arrays: the outermost counts as depth 1", input: nest(32) },
  { id: "accept-depth-32-objects", note: "32 nested objects", input: '{"a":'.repeat(31) + "{}" + "}".repeat(31) },
  { id: "accept-surrogate-pair", note: "an escaped surrogate pair is one valid character", input: '{"\\ud83d\\ude00":"\\ud83d\\ude00"}' },
  { id: "accept-raw-astral", note: "a raw 4-byte UTF-8 character", input: '"😀"' },
  { id: "accept-raw-del-and-separators", note: "raw U+007F, U+2028, U+2029 are legal in strings", input: '"\u007f  "' },
  { id: "accept-null-in-payload", note: "null is valid JSON; section 3.4 refuses it only for envelope members", input: '{"a":null}' },
  { id: "accept-top-level-scalars", note: "the parser itself accepts any top-level value", input: "true" },
  // refused: numbers
  { id: "refuse-2^53", note: "2^53 has no fractional part and is out of range", input: "9007199254740992", refuse: "integer_out_of_range" },
  { id: "refuse-neg-2^53", note: "-(2^53) is out of range", input: "-9007199254740992", refuse: "integer_out_of_range" },
  { id: "refuse-1e21", note: "1e21 is an integer far out of range", input: "1e21", refuse: "integer_out_of_range" },
  { id: "refuse-1e300", note: "1e300 is an integer however it is written", input: "1e300", refuse: "integer_out_of_range" },
  { id: "refuse-rounds-to-2^53", note: "9007199254740991.5 rounds to 2^53", input: "9007199254740991.5", refuse: "integer_out_of_range" },
  { id: "refuse-nested-big-integer", note: "range applies at any depth", input: '{"a":[1,{"b":18446744073709551616}]}', refuse: "integer_out_of_range" },
  { id: "refuse-overflow", note: "1e400 overflows to infinity", input: "1e400", refuse: "not_finite" },
  { id: "refuse-negative-overflow", note: "-1e400 overflows to -infinity", input: "-1e400", refuse: "not_finite" },
  // refused: names
  { id: "refuse-duplicate", note: "duplicate member name", input: '{"a":1,"a":1}', refuse: "duplicate_name" },
  { id: "refuse-duplicate-nested", note: "duplicate at depth 3", input: '{"x":{"y":{"b":1,"b":2}}}', refuse: "duplicate_name" },
  { id: "refuse-duplicate-after-unescape", note: "names compare after unescaping: a and \\u0061 are the same", input: '{"a":1,"\\u0061":2}', refuse: "duplicate_name" },
  { id: "refuse-duplicate-in-array", note: "duplicate inside an object inside an array", input: '[{"k":1},{"k":1,"k":1}]', refuse: "duplicate_name" },
  // refused: strings
  { id: "refuse-lone-high-surrogate", note: "lone high surrogate escape", input: '"\\ud800"', refuse: "lone_surrogate" },
  { id: "refuse-lone-low-surrogate", note: "lone low surrogate escape", input: '"\\udc00"', refuse: "lone_surrogate" },
  { id: "refuse-reversed-pair", note: "low then high is two lone surrogates", input: '"\\ude00\\ud83d"', refuse: "lone_surrogate" },
  { id: "refuse-high-then-letter", note: "high surrogate followed by a non-surrogate escape", input: '"\\ud800\\u0041"', refuse: "lone_surrogate" },
  { id: "refuse-lone-surrogate-in-name", note: "lone surrogate in a member name", input: '{"\\udfff":1}', refuse: "lone_surrogate" },
  { id: "refuse-invalid-utf8", note: "byte 0xFF inside a string", input_hex: "22ff22", refuse: "invalid_utf8" },
  { id: "refuse-overlong-utf8", note: "overlong encoding of /", input_hex: "22c0af22", refuse: "invalid_utf8" },
  { id: "refuse-utf8-encoded-surrogate", note: "CESU-style encoded surrogate ED A0 80", input_hex: "22eda08022", refuse: "invalid_utf8" },
  { id: "refuse-truncated-utf8", note: "truncated 3-byte sequence", input_hex: "22e282", refuse: "invalid_utf8" },
  // refused: depth
  { id: "refuse-depth-33", note: "33 nested arrays", input: nest(33), refuse: "too_deep" },
  { id: "refuse-depth-33-mixed", note: "33 levels mixing objects and arrays", input: '{"a":['.repeat(16) + "{}" + "]}".repeat(16), refuse: "too_deep" },
  // refused: syntax
  { id: "refuse-trailing-comma", note: "trailing comma", input: "[1,2,]", refuse: "syntax" },
  { id: "refuse-single-quotes", note: "single-quoted string", input: "['a']", refuse: "syntax" },
  { id: "refuse-nan-literal", note: "NaN is not JSON", input: "NaN", refuse: "syntax" },
  { id: "refuse-infinity-literal", note: "Infinity is not JSON", input: "[Infinity]", refuse: "syntax" },
  { id: "refuse-leading-zero", note: "leading zero", input: "01", refuse: "syntax" },
  { id: "refuse-plus-sign", note: "leading plus", input: "+1", refuse: "syntax" },
  { id: "refuse-bare-fraction", note: "missing integer part", input: ".5", refuse: "syntax" },
  { id: "refuse-bare-point", note: "missing fraction digits", input: "1.", refuse: "syntax" },
  { id: "refuse-bare-exponent", note: "missing exponent digits", input: "1e", refuse: "syntax" },
  { id: "refuse-hex", note: "hex number", input: "0x10", refuse: "syntax" },
  { id: "refuse-comment", note: "comments are not JSON", input: "[1 /* x */]", refuse: "syntax" },
  { id: "refuse-raw-control", note: "raw U+0001 in a string", input: '"a\u0001b"', refuse: "syntax" },
  { id: "refuse-raw-newline", note: "raw newline in a string", input: '"a\nb"', refuse: "syntax" },
  { id: "refuse-bad-escape", note: "unknown escape", input: '"\\x41"', refuse: "syntax" },
  { id: "refuse-short-unicode-escape", note: "\\u with three hex digits", input: '"\\u004"', refuse: "syntax" },
  { id: "refuse-trailing-garbage", note: "two top-level values", input: "1 2", refuse: "syntax" },
  { id: "refuse-empty", note: "empty input", input: "", refuse: "syntax" },
  { id: "refuse-unclosed", note: "unclosed object", input: '{"a":1', refuse: "syntax" },
  { id: "refuse-bom", note: "a leading byte order mark is not accepted", input_hex: "efbbbf7b7d", refuse: "syntax" },
  { id: "refuse-capital-literal", note: "literals are lower case", input: "True", refuse: "syntax" },
  { id: "refuse-non-json-whitespace", note: "only space, tab, CR and LF are whitespace", input: " []", refuse: "syntax" },
];

const plain = plainCases.map((c) => {
  if (c.refuse) return c;
  const v = JSON.parse(c.input!);
  if (!plainOk(v)) throw new Error(`accept case ${c.id} is not plain`);
  const out = oracle(v);
  return { ...c, canonical: out, sha256: sha(out) };
});

// ---------- write ----------

const files: Record<string, unknown> = {
  "canonical.json": {
    description: "RFC 8785 canonical bytes. Parse `input` as JSON text (it has no duplicate names, lone surrogates or depth over 32), canonicalize, and compare with `canonical` (UTF-8) and `sha256` (hex SHA-256 of those bytes). `plain` says whether the value also passes spec/v1.md section 3.1; when false only its integer range fails.",
    vectors: canonical,
  },
  "numbers.json": {
    description: "RFC 8785 number serialization. `bits` is the IEEE 754 binary64 value as 16 hex digits, big-endian. Serialize it and compare with `canonical`; `error: not_finite` means serialization must fail.",
    vectors: numbers,
  },
  "plain.json": {
    description: "Admission under spec/v1.md section 3.1. Input is `input` (JSON text, encode as UTF-8) or `input_hex` (raw bytes). With `refuse`, the parser must refuse with that reason (every reason maps to the wire error not_plain_json). Without it, the input is accepted and canonicalizes to `canonical`, whose hex SHA-256 is `sha256`.",
    reasons: ["syntax", "invalid_utf8", "duplicate_name", "lone_surrogate", "too_deep", "not_finite", "integer_out_of_range"],
    vectors: plain,
  },
};

const check = process.argv.includes("--check");
let stale = false;
for (const [name, body] of Object.entries(files)) {
  const text = JSON.stringify(body, null, 1) + "\n";
  const path = join(DIR, name);
  if (check) {
    let old = "";
    try { old = readFileSync(path, "utf8"); } catch {}
    if (old !== text) { console.error(`${name} is out of date; run bun spec/vectors/generate.ts`); stale = true; }
  } else {
    writeFileSync(path, text);
    console.log(`${name}: ${(body as { vectors: unknown[] }).vectors.length} vectors`);
  }
}
if (stale) process.exit(1);
