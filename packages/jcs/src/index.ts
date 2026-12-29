// Plain JSON and RFC 8785 canonical bytes for caravanserai (spec/v1.md section 3).
//
// parse        raw bytes or text -> value; refuses bad syntax, invalid UTF-8,
//              duplicate names, lone surrogates, depth over 32, overflow.
// checkPlain   the rules a parsed value can still break (integer range,
//              finiteness, depth, lone surrogates, non-JSON types). Use it on
//              values that arrive already parsed, such as MCP tool arguments.
// parsePlain   parse + checkPlain, what a host runs on raw input.
//              parsePlainWithin is the same with another depth limit.
// canonicalize RFC 8785 (JCS) serialization.
//
// Conformance is checked against the shared vectors in spec/vectors (THE-1932).

export const MAX_DEPTH = 32;
export const MAX_SAFE_INTEGER = 2 ** 53 - 1;

export type Value = null | boolean | number | string | Value[] | { [name: string]: Value };

export type Reason =
  | "syntax"
  | "invalid_utf8"
  | "duplicate_name"
  | "lone_surrogate"
  | "too_deep"
  | "not_finite"
  | "integer_out_of_range"
  | "not_json";

/** Input is not plain JSON. Every reason is the wire error `not_plain_json`. */
export class PlainJsonError extends Error {
  readonly code = "not_plain_json";
  /**
   * `offset`: where in the text the parser stopped, as a UTF-16 index. It
   * does not tell whether the text ended early: in an unfinished literal,
   * number or `\u` escape the parser stops before the end. Only `parse` gives
   * one, and only when its parser ran: not for invalid UTF-8, nor for a lone
   * surrogate that stands unescaped in a string given to it.
   */
  constructor(
    readonly reason: Reason,
    readonly offset?: number,
  ) {
    super(`not_plain_json: ${reason}`);
    this.name = "PlainJsonError";
  }
}

const refuse = (reason: Reason): never => {
  throw new PlainJsonError(reason);
};

const wellFormed = (s: string): boolean =>
  !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Parse, then apply checkPlain. */
export function parsePlain(input: Uint8Array | string): Value {
  return parsePlainWithin(input, MAX_DEPTH);
}

/**
 * `parsePlain` with another depth limit: a federation frame may nest to 37
 * (section 3.1). A function of its own, not an optional parameter, so
 * `texts.map(parsePlain)` cannot pass an index as the limit.
 */
export function parsePlainWithin(input: Uint8Array | string, maxDepth: number): Value {
  const v = parseWithin(input, maxDepth);
  check(v, 1, maxDepth);
  return v;
}

/**
 * Parse raw JSON (RFC 8259 grammar, UTF-8, no byte order mark). Does not
 * apply the integer range rule; see parsePlain.
 */
export function parse(input: Uint8Array | string): Value {
  return parseWithin(input, MAX_DEPTH);
}

function parseWithin(input: Uint8Array | string, maxDepth: number): Value {
  let text: string;
  if (typeof input === "string") {
    if (!wellFormed(input)) refuse("lone_surrogate");
    text = input;
  } else {
    try {
      text = decoder.decode(input);
    } catch {
      return refuse("invalid_utf8");
    }
  }
  const p = new Parser(text, maxDepth);
  try {
    p.ws();
    const v = p.value(1);
    p.ws();
    if (p.i !== text.length) refuse("syntax");
    return v;
  } catch (e) {
    if (e instanceof PlainJsonError) throw new PlainJsonError(e.reason, p.i);
    throw e;
  }
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

class Parser {
  /** The next character to read, and so an error's offset: do not step past a character before refusing it. */
  i = 0;
  constructor(
    private readonly s: string,
    private readonly maxDepth: number,
  ) {}

  ws(): void {
    for (;;) {
      const c = this.s.charCodeAt(this.i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.i++;
      else return;
    }
  }

  private lit(word: string, v: Value): Value {
    if (!this.s.startsWith(word, this.i)) refuse("syntax");
    this.i += word.length;
    return v;
  }

  value(depth: number): Value {
    const c = this.s[this.i];
    switch (c) {
      case "{":
        return this.object(depth);
      case "[":
        return this.array(depth);
      case '"':
        return this.string();
      case "t":
        return this.lit("true", true);
      case "f":
        return this.lit("false", false);
      case "n":
        return this.lit("null", null);
      default:
        if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return this.number();
        return refuse("syntax");
    }
  }

  private array(depth: number): Value[] {
    if (depth > this.maxDepth) refuse("too_deep");
    this.i++;
    const items: Value[] = [];
    this.ws();
    if (this.s[this.i] === "]") {
      this.i++;
      return items;
    }
    for (;;) {
      this.ws();
      items.push(this.value(depth + 1));
      this.ws();
      const c = this.s[this.i];
      if (c !== "]" && c !== ",") refuse("syntax");
      this.i++;
      if (c === "]") return items;
    }
  }

  private object(depth: number): { [name: string]: Value } {
    if (depth > this.maxDepth) refuse("too_deep");
    this.i++;
    const obj: { [name: string]: Value } = {};
    const names = new Set<string>();
    this.ws();
    if (this.s[this.i] === "}") {
      this.i++;
      return obj;
    }
    for (;;) {
      this.ws();
      if (this.s[this.i] !== '"') refuse("syntax");
      const name = this.string();
      if (names.has(name)) refuse("duplicate_name");
      names.add(name);
      this.ws();
      if (this.s[this.i] !== ":") refuse("syntax");
      this.i++;
      this.ws();
      // defineProperty, so a member named "__proto__" is an ordinary member.
      Object.defineProperty(obj, name, { value: this.value(depth + 1), enumerable: true, writable: true, configurable: true });
      this.ws();
      const c = this.s[this.i];
      if (c !== "}" && c !== ",") refuse("syntax");
      this.i++;
      if (c === "}") return obj;
    }
  }

  private hex4(): number {
    const h = this.s.slice(this.i, this.i + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) refuse("syntax");
    this.i += 4;
    return Number.parseInt(h, 16);
  }

  private string(): string {
    this.i++;
    let out = "";
    for (;;) {
      const start = this.i;
      let c = this.s.charCodeAt(this.i);
      while (this.i < this.s.length && c !== 0x22 && c !== 0x5c && c >= 0x20) c = this.s.charCodeAt(++this.i);
      out += this.s.slice(start, this.i);
      if (this.i >= this.s.length) refuse("syntax");
      if (c === 0x22) {
        this.i++;
        return out;
      }
      if (c < 0x20) refuse("syntax"); // raw control character
      this.i++; // backslash
      const e = this.s[this.i++];
      switch (e) {
        case '"': out += '"'; break;
        case "\\": out += "\\"; break;
        case "/": out += "/"; break;
        case "b": out += "\b"; break;
        case "f": out += "\f"; break;
        case "n": out += "\n"; break;
        case "r": out += "\r"; break;
        case "t": out += "\t"; break;
        case "u": {
          const u = this.hex4();
          if (u >= 0xd800 && u <= 0xdbff) {
            if (!this.s.startsWith("\\u", this.i)) refuse("lone_surrogate");
            this.i += 2;
            const lo = this.hex4();
            if (lo < 0xdc00 || lo > 0xdfff) refuse("lone_surrogate");
            out += String.fromCharCode(u, lo);
          } else if (u >= 0xdc00 && u <= 0xdfff) {
            refuse("lone_surrogate");
          } else {
            out += String.fromCharCode(u);
          }
          break;
        }
        default:
          this.i--;
          refuse("syntax");
      }
    }
  }

  private number(): number {
    NUMBER.lastIndex = this.i;
    const m = NUMBER.exec(this.s);
    if (!m) return refuse("syntax");
    // A digit right after a leading zero ("01") is left over and fails at the caller.
    this.i += m[0].length;
    const x = Number(m[0]); // correctly rounded
    if (!Number.isFinite(x)) refuse("not_finite");
    return x;
  }
}

/** The rules of spec/v1.md section 3.1 that a parsed value can still break. */
export function checkPlain(v: unknown): asserts v is Value {
  check(v, 1, MAX_DEPTH);
}

function check(v: unknown, depth: number, maxDepth: number): void {
  if (v === null || typeof v === "boolean") return;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) refuse("not_finite");
    if (Number.isInteger(v) && Math.abs(v) > MAX_SAFE_INTEGER) refuse("integer_out_of_range");
    return;
  }
  if (typeof v === "string") {
    if (!wellFormed(v)) refuse("lone_surrogate");
    return;
  }
  if (Array.isArray(v)) {
    if (depth > maxDepth) refuse("too_deep");
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) refuse("not_json"); // sparse array
      check(v[i], depth + 1, maxDepth);
    }
    return;
  }
  if (typeof v === "object") {
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) refuse("not_json");
    if (depth > maxDepth) refuse("too_deep");
    for (const k of Object.keys(v)) {
      if (!wellFormed(k)) refuse("lone_surrogate");
      check((v as Record<string, unknown>)[k], depth + 1, maxDepth);
    }
    return;
  }
  refuse("not_json"); // undefined, bigint, function, symbol
}

/** RFC 8785 canonical serialization. Encode the result as UTF-8 for hashing. */
export function canonicalize(v: Value): string {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return formatNumber(v) ?? refuse("not_finite");
  if (typeof v === "string") return quote(v);
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) refuse("not_json"); // a hole would serialize as invalid JSON
      parts.push(canonicalize(v[i]!));
    }
    return "[" + parts.join(",") + "]";
  }
  if (typeof v !== "object") return refuse("not_json"); // undefined, bigint, function, symbol
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) refuse("not_json"); // Date, Map, class instances
  // JavaScript string comparison is by UTF-16 code units, as RFC 8785 requires.
  const keys = Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.map((k) => quote(k) + ":" + canonicalize(v[k]!)).join(",") + "}";
}

function quote(s: string): string {
  if (!wellFormed(s)) refuse("lone_surrogate");
  // For well-formed strings JSON.stringify escapes exactly as RFC 8785 says:
  // quote, backslash, \b \t \n \f \r, other controls as lower-case \u00xx.
  return JSON.stringify(s);
}

/** ECMAScript Number serialization, as RFC 8785 requires. -0 gives "0". */
export function formatNumber(x: number): string | undefined {
  if (!Number.isFinite(x)) return undefined;
  return Object.is(x, -0) ? "0" : String(x);
}
