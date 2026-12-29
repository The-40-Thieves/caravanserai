// Runs the shared vectors in spec/vectors (THE-1932).

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, checkPlain, formatNumber, parse, parsePlain, parsePlainWithin, PlainJsonError, type Value } from "../src/index";

const dir = join(import.meta.dir, "../../../spec/vectors");
const load = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8")).vectors as any[];
const sha = (s: string) => createHash("sha256").update(new TextEncoder().encode(s)).digest("hex");
const reason = (f: () => unknown): string | undefined => {
  try {
    f();
    return undefined;
  } catch (e) {
    if (e instanceof PlainJsonError) return e.reason;
    throw e;
  }
};

describe("canonical.json", () => {
  for (const v of load("canonical.json")) {
    test(v.id, () => {
      const value = parse(new TextEncoder().encode(v.input));
      const out = canonicalize(value);
      expect(out).toBe(v.canonical);
      expect(sha(out)).toBe(v.sha256);
      expect(reason(() => checkPlain(value)) === undefined).toBe(v.plain);
    });
  }
});

test("numbers.json", () => {
  const vectors = load("numbers.json");
  expect(vectors.length).toBeGreaterThan(3000);
  const view = new DataView(new ArrayBuffer(8));
  for (const v of vectors) {
    view.setBigUint64(0, BigInt("0x" + v.bits));
    expect([v.bits, formatNumber(view.getFloat64(0))]).toEqual([v.bits, v.canonical]);
  }
});

describe("plain.json", () => {
  for (const v of load("plain.json")) {
    test(v.id, () => {
      const bytes = v.input_hex !== undefined ? Uint8Array.from(Buffer.from(v.input_hex, "hex")) : new TextEncoder().encode(v.input);
      if (v.refuse) {
        expect(reason(() => parsePlain(bytes))).toBe(v.refuse);
      } else {
        const out = canonicalize(parsePlain(bytes));
        expect(out).toBe(v.canonical);
        expect(sha(out)).toBe(v.sha256);
      }
    });
  }
});

test("a deeper limit can be given", () => {
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  expect(reason(() => parsePlain(nested(37)))).toBe("too_deep");
  expect(canonicalize(parsePlainWithin(nested(37), 37))).toBe(nested(37));
  expect(reason(() => parsePlain(nested(38)))).toBe("too_deep");
  expect(reason(() => parsePlainWithin(nested(38), 37))).toBe("too_deep");
  // The rest of section 3.1 still holds.
  expect(reason(() => parsePlainWithin("[9007199254740992]", 37))).toBe("integer_out_of_range");
});

describe("already-parsed values (MCP path)", () => {
  test("lone surrogates in strings and names are refused", () => {
    expect(reason(() => checkPlain({ a: "\ud800" }))).toBe("lone_surrogate");
    expect(reason(() => checkPlain({ ["\udc00"]: 1 }))).toBe("lone_surrogate");
    expect(reason(() => canonicalize("\ud800"))).toBe("lone_surrogate");
  });
  test("non-JSON types are refused", () => {
    for (const bad of [undefined, 1n, () => 1, Symbol("x"), new Date(0), [, 1], { a: undefined }]) {
      expect(reason(() => checkPlain(bad))).toBe("not_json");
    }
  });
  test("canonicalize refuses holes and non-JSON values instead of writing invalid JSON", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(reason(() => canonicalize([, 1] as unknown as Value))).toBe("not_json");
    expect(reason(() => canonicalize([undefined] as unknown as Value))).toBe("not_json");
    expect(reason(() => canonicalize({ a: 1n } as unknown as Value))).toBe("not_json");
    expect(reason(() => canonicalize(new Date(0) as unknown as Value))).toBe("not_json");
  });
  test("numbers", () => {
    expect(reason(() => checkPlain(NaN))).toBe("not_finite");
    expect(reason(() => checkPlain(2 ** 53))).toBe("integer_out_of_range");
    expect(reason(() => checkPlain(2 ** 53 - 1))).toBeUndefined();
  });
  test("depth", () => {
    let deep: Value = [];
    for (let i = 0; i < 31; i++) deep = [deep];
    expect(reason(() => checkPlain(deep))).toBeUndefined();
    expect(reason(() => checkPlain([deep]))).toBe("too_deep");
  });
  test("a member named __proto__ is an ordinary member", () => {
    const v = parsePlain('{"__proto__":{"x":1},"a":2}') as Record<string, Value>;
    expect(Object.keys(v)).toEqual(["__proto__", "a"]);
    expect(canonicalize(v)).toBe('{"__proto__":{"x":1},"a":2}');
  });
  test("a lone surrogate in raw text input is refused", () => {
    expect(reason(() => parse('"\ud800"'))).toBe("lone_surrogate");
  });
});

describe("PlainJsonError.offset", () => {
  const refusal = (f: () => unknown): PlainJsonError => {
    try {
      f();
    } catch (e) {
      if (e instanceof PlainJsonError) return e;
      throw e;
    }
    throw new Error("not refused");
  };

  test("parse says where in the text it stopped", () => {
    // `^` marks the place, and is not part of the text.
    const cases: [string, string][] = [
      ["syntax", "^"],
      ["syntax", "^nope"],
      ["syntax", "[1,^]"],
      ["syntax", "[1 ^2]"],
      ["syntax", "[1^"],
      ["syntax", "[1]\n^x"],
      ["syntax", '{"a"^}'],
      ["syntax", '{"a":1 ^"b":2}'],
      ["syntax", '{"a":1,^}'],
      ["syntax", '{"a":1^'],
      ["syntax", '{"a^'],
      ["syntax", '["a^\nb"]'],
      ["syntax", '["a\\^\nb"]'],
      ["syntax", '["a\\^x"]'],
      ["syntax", '["a\\^'],
      ["syntax", '["\\u^12"]'],
      ["syntax", "0^1"],
      // Text that ends inside one of these stops the parser before its end.
      ["syntax", "[^tru"],
      ["syntax", "[^-"],
      ["syntax", "[1^."],
      ["syntax", '["\\u^12'],
      ["duplicate_name", '{"a":1,"a"^:2}'],
      ["duplicate_name", '{"a":1,"\\u0061"^:2}'],
      ["too_deep", `${"[".repeat(32)}^[`],
      // UTF-16 units, not characters or bytes.
      ["syntax", '["\u{1f42a}\u00e9",^]'],
    ];
    for (const [why, marked] of cases) {
      const at = marked.indexOf("^");
      const text = marked.replace("^", "");
      for (const input of [text, new TextEncoder().encode(text)]) {
        const e = refusal(() => parse(input));
        expect([marked, e.reason, e.offset]).toEqual([marked, why as typeof e.reason, at]);
        // The rest of the error is as it was.
        expect([e.code, e.name, e.message]).toEqual(["not_plain_json", "PlainJsonError", `not_plain_json: ${why}`]);
      }
    }
    expect(refusal(() => parsePlain("[1,]")).offset).toBe(3);
  });

  test("no offset when the parser did not run, or the value broke the rule", () => {
    expect(refusal(() => parse('"\ud800"')).offset).toBeUndefined();
    expect(refusal(() => parse(Uint8Array.of(0x22, 0xff, 0x22))).offset).toBeUndefined();
    expect(refusal(() => parsePlain("[9007199254740992]")).offset).toBeUndefined();
    expect(refusal(() => checkPlain(undefined)).offset).toBeUndefined();
  });
});
