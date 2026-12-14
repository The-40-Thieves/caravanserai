// An independent receipt-chain verifier (spec/v1.md section 8.5), written
// from the spec rather than from the core, so the suite does not trust the
// code it checks. Returns the number of the first check that fails.

import { canonicalize, parse, type Value } from "@caravanserai/jcs";

export type Verdict = { ok: true } | { ok: false; check: number; message: string };

const ZERO = `sha256:${"0".repeat(64)}`;
const DOMAIN = new TextEncoder().encode("caravanserai/1 receipt\n");

function hex(bytes: ArrayBuffer): string {
  return Buffer.from(bytes).toString("hex");
}

/** `H(x)`: "sha256:" + hex SHA-256 of the canonical bytes of x. */
export async function H(x: Value): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalize(x));
  return `sha256:${hex(await crypto.subtle.digest("SHA-256", bytes))}`;
}

/** Decode canonical base64url (no padding, zero unused bits), or undefined. */
export function b64url(text: string, length: number): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
  const bytes = Buffer.from(text, "base64url");
  if (bytes.length !== length || bytes.toString("base64url") !== text) return undefined;
  return Uint8Array.from(bytes);
}

/** The eight points of small order (the torsion subgroup), canonically encoded. */
const SMALL_ORDER = new Set([
  "0100000000000000000000000000000000000000000000000000000000000000",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0000000000000000000000000000000000000000000000000000000000000080",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85",
]);
/** x = 0 with the sign bit set: the two points with x = 0, encoded non-canonically. */
const NEGATIVE_ZERO_X = new Set([
  "0100000000000000000000000000000000000000000000000000000000000080",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
]);
const P = 2n ** 255n - 19n;

/**
 * The checks strict verification adds to WebCrypto's (section 8.5, as
 * `verify_strict`): a point encoding (the key, or a signature's R) must be
 * canonical and not of small order. WebCrypto refuses S at or above the
 * group order and points not on the curve itself.
 */
export function strictPoint(bytes: Uint8Array): boolean {
  const h = Buffer.from(bytes).toString("hex");
  if (SMALL_ORDER.has(h) || NEGATIVE_ZERO_X.has(h)) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i]! & 0x7f : bytes[i]!);
  return y < P;
}

type Receipt = Record<string, Value>;

/**
 * Verify receipts 1..n against the trusted board key. With `envelopes`
 * (canonical stored envelopes, same order), check 7 runs too.
 */
export async function verifyChain(receipts: string[], key: string, envelopes?: string[]): Promise<Verdict> {
  const fail = (check: number, message: string): Verdict => ({ ok: false, check, message });
  const parsed = receipts.map((r) => parse(r) as Receipt);
  const raw = key.startsWith("ed25519:") ? b64url(key.slice(8), 32) : undefined;
  if (!raw) return fail(1, "trusted key is not a key_id");
  if (!strictPoint(raw)) return fail(1, "trusted key is a non-canonical or small-order point");
  const pub = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);

  for (const [i, r] of parsed.entries()) {
    if (r.key !== key) return fail(1, `receipt ${i + 1}: key is not the trusted board key`);
  }
  const board = parsed[0]?.board;
  for (const [i, r] of parsed.entries()) {
    if (r.v !== 1 || r.board !== board || typeof board !== "string") return fail(2, `receipt ${i + 1}: v or board`);
  }
  if (parsed.length > 0 && (parsed[0]!.seq !== 1 || parsed[0]!.prev !== ZERO)) return fail(3, "receipt 1: seq or prev");
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i]!.seq !== (parsed[i - 1]!.seq as number) + 1) return fail(4, `receipt ${i + 1}: seq`);
  }
  const bodies = parsed.map(({ sig: _, ...body }) => body);
  for (let i = 1; i < parsed.length; i++) {
    if (parsed[i]!.prev !== (await H(bodies[i - 1]!))) return fail(5, `receipt ${i + 1}: prev`);
  }
  for (const [i, r] of parsed.entries()) {
    const sig = typeof r.sig === "string" ? b64url(r.sig, 64) : undefined;
    const body = new TextEncoder().encode(canonicalize(bodies[i]!));
    const message = new Uint8Array(DOMAIN.length + body.length);
    message.set(DOMAIN);
    message.set(body, DOMAIN.length);
    if (!sig || !strictPoint(sig.subarray(0, 32)) || !(await crypto.subtle.verify({ name: "Ed25519" }, pub, sig, message))) {
      return fail(6, `receipt ${i + 1}: sig`);
    }
  }
  if (envelopes) {
    if (envelopes.length !== parsed.length) return fail(7, "envelope count");
    for (const [i, r] of parsed.entries()) {
      if (r.envelope !== (await H(parse(envelopes[i]!)))) return fail(7, `receipt ${i + 1}: envelope hash`);
    }
  }
  return { ok: true };
}
