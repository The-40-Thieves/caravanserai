// An independent receipt-chain verifier (spec/v1.md section 8.5), written
// from the spec rather than from the core, so the suite does not trust the
// code it checks. Returns the number of the first check that fails.

import { canonicalize, parsePlain, type Value } from "@caravanserai/jcs";

export type Verdict = { ok: true } | { ok: false; check: number; message: string };

const ZERO = `sha256:${"0".repeat(64)}`;
/** What a receipt's signature covers before the canonical bytes of its body (section 8.3). */
export const RECEIPT_DOMAIN = "caravanserai/1 receipt\n";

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
/** The d of the curve, -x^2 + y^2 = 1 + d x^2 y^2 (RFC 8032 section 5.1). */
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

/** The y of an encoded point: 32 little-endian bytes, without the sign bit of x. */
function yOf(bytes: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(bytes).reverse().toString("hex")}`) & (2n ** 255n - 1n);
}

/**
 * The checks strict verification adds to WebCrypto's (section 8.5): a point
 * encoding (the key, or a signature's R) must be canonical and not of small
 * order. WebCrypto refuses S at or above the group order and points not on
 * the curve itself, but only when it verifies: see `onCurve`.
 */
export function strictPoint(bytes: Uint8Array): boolean {
  const h = Buffer.from(bytes).toString("hex");
  if (SMALL_ORDER.has(h) || NEGATIVE_ZERO_X.has(h)) return false;
  return yOf(bytes) < P;
}

/**
 * Whether a point of the curve has the y of `bytes`, so that a key can be
 * refused before anything is verified with it. x^2 is u/v for
 * u = y^2 - 1 and v = d y^2 + 1. That is a square exactly when u v is zero or
 * a square, which its power (p - 1) / 2 tells (Euler's criterion).
 */
function onCurve(bytes: Uint8Array): boolean {
  const y = yOf(bytes);
  let square = ((y * y - 1n) * (D * y * y + 1n)) % P;
  let power = 1n;
  for (let e = (P - 1n) / 2n; e > 0n; e >>= 1n) {
    if (e & 1n) power = (power * square) % P;
    square = (square * square) % P;
  }
  return power !== P - 1n;
}

/** The bytes of a `key_id` that section 8.5 lets a verifier use, or undefined. */
export function usableKey(key: string): Uint8Array<ArrayBuffer> | undefined {
  const raw = key.startsWith("ed25519:") ? b64url(key.slice(8), 32) : undefined;
  return raw && strictPoint(raw) && onCurve(raw) ? raw : undefined;
}

/** Whether `sig` is a signature over `message`, which starts with its domain prefix. */
export type Verifier = (message: string, sig: Value | undefined) => Promise<boolean>;

/**
 * Checks strict Ed25519 signatures (section 8.5) by the key that `key` names.
 * Undefined when section 8.5 refuses the key. A key takes longer to check than
 * a signature, so for more than one message, keep the verifier.
 */
export async function verifierOf(key: string): Promise<Verifier | undefined> {
  const raw = usableKey(key);
  if (!raw) return undefined;
  const pub = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return async (message, sig) => {
    const bytes = typeof sig === "string" ? b64url(sig, 64) : undefined;
    if (!bytes || !strictPoint(bytes.subarray(0, 32))) return false;
    return crypto.subtle.verify({ name: "Ed25519" }, pub, bytes, new TextEncoder().encode(message));
  };
}

/** One signature by the key that `key` names, as `verifierOf` checks it. */
export async function verifySig(key: string, message: string, sig: Value | undefined): Promise<boolean> {
  const verify = await verifierOf(key);
  return verify !== undefined && verify(message, sig);
}

type Receipt = Record<string, Value>;

/**
 * Verify receipts 1..n against the trusted board key. With `envelopes`
 * (canonical stored envelopes, same order), check 7 runs too. A text that is
 * not plain JSON (section 3.1) throws and gives no verdict: a receipt before
 * check 1, an envelope when check 7 reads it.
 */
export async function verifyChain(receipts: string[], key: string, envelopes?: string[]): Promise<Verdict> {
  const fail = (check: number, message: string): Verdict => ({ ok: false, check, message });
  const parsed = receipts.map((r) => parsePlain(r) as Receipt);
  const verify = await verifierOf(key);
  if (!verify) return fail(1, "the trusted key is not a usable key_id");

  for (const [i, r] of parsed.entries()) {
    if (r?.key !== key) return fail(1, `receipt ${i + 1}: key is not the trusted board key`);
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
    if (!(await verify(RECEIPT_DOMAIN + canonicalize(bodies[i]!), r.sig))) return fail(6, `receipt ${i + 1}: sig`);
  }
  if (envelopes) {
    if (envelopes.length !== parsed.length) return fail(7, "envelope count");
    for (const [i, r] of parsed.entries()) {
      if (r.envelope !== (await H(parsePlain(envelopes[i]!)))) return fail(7, `receipt ${i + 1}: envelope hash`);
    }
  }
  return { ok: true };
}

const HOME_DOMAIN = "caravanserai/1 home\n";
const RECORD_MEMBERS = ["board", "home", "issued_at", "key", "sig", "since", "v"];

/**
 * Whether `home` is a home locator (section 12.2) that can be a home of
 * `board`: an https one names the board, an iroh one only a machine.
 */
export function isHomeOf(home: Value | undefined, board: Value | undefined): boolean {
  if (typeof home !== "string") return false;
  if (home.startsWith("iroh:ed25519:")) return b64url(home.slice(13), 32) !== undefined;
  // The host is an IPv6 address in brackets, or printable ASCII without
  // /?#@:[]. With a colon allowed there, a wrong port would pass as host.
  const m = /^https:\/\/(?:\[[0-9A-Fa-f:.]+\]|[^\0-\x20\x7f-\uffff/?#@:[\]]+)(?::([0-9]{1,5}))?\/boards\/([0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(home);
  if (!m) return false;
  const port = m[1] === undefined ? 1 : Number(m[1]);
  return port >= 1 && port <= 65535 && m[2] === board;
}

export type HomeVerdict = { ok: true } | { ok: false; message: string };

/**
 * Verify a home record (section 12.3) against the trusted board key, and
 * against the board id when one is given: its members, then `sig` (strict).
 */
export async function verifyHomeRecord(record: string, key: string, board?: string): Promise<HomeVerdict> {
  return checkHomeRecord(record, key, await verifierOf(key), board);
}

/** `verifyHomeRecord` with the verifier of `key`, undefined for a key that is not usable. */
async function checkHomeRecord(record: string, key: string, verify: Verifier | undefined, board?: string): Promise<HomeVerdict> {
  const fail = (message: string): HomeVerdict => ({ ok: false, message });
  let r: Record<string, Value>;
  try {
    r = parsePlain(record) as Record<string, Value>;
  } catch {
    return fail("not plain JSON");
  }
  if (r === null || typeof r !== "object" || Array.isArray(r)) return fail("not an object");
  if (Object.keys(r).sort((a, b) => a.localeCompare(b)).join() !== RECORD_MEMBERS.join()) return fail("members");
  if (r.v !== 1) return fail("v");
  if (r.key !== key) return fail("key is not the trusted board key");
  if (board !== undefined && r.board !== board) return fail("board");
  if (!isHomeOf(r.home, r.board)) return fail("home");
  if (!Number.isSafeInteger(r.since) || (r.since as number) < 1) return fail("since");
  if (!Number.isSafeInteger(r.issued_at) || (r.issued_at as number) < 0) return fail("issued_at");
  if (!verify) return fail("trusted key");
  const { sig, ...body } = r;
  if (!(await verify(HOME_DOMAIN + canonicalize(body), sig))) return fail("sig");
  return { ok: true };
}

export type HomeChoice = { ok: true; record: string; home: string; since: number } | { ok: false; reason: "none" | "fork" };

/**
 * The home a reader routes to (section 12.3): among the records that
 * verify, the one with the highest `since`. Two at that `since` naming
 * different homes are a fork, and neither is chosen.
 */
export async function chooseHome(records: string[], key: string, board?: string): Promise<HomeChoice> {
  const verify = await verifierOf(key);
  let best: { record: string; home: string; since: number } | undefined;
  let fork = false;
  for (const record of records) {
    if (!(await checkHomeRecord(record, key, verify, board)).ok) continue;
    const r = parsePlain(record) as { home: string; since: number };
    if (!best || r.since > best.since) {
      best = { record, home: r.home, since: r.since };
      fork = false;
    } else if (r.since === best.since && r.home !== best.home) {
      fork = true;
    }
  }
  if (!best) return { ok: false, reason: "none" };
  if (fork) return { ok: false, reason: "fork" };
  return { ok: true, ...best };
}
