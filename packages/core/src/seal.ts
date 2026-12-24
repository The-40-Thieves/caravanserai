// Sealing a board's signing seed for a move (spec section 12.4 step 3,
// threat model F-11). The new home makes a one-off X25519 key for the board
// and hands its public half to the operator; the old home seals the seed to
// it; the new home opens it. The seed never crosses in plaintext, and a seal
// opens only for the board and the new home's locator it was made for.
//
// Scheme: an ephemeral X25519 key agreement with the recipient key, then
// HKDF-SHA256 (salt: the ephemeral and recipient public keys; info: the
// context below) to an AES-256-GCM key, which encrypts the 32-byte seed with
// the same context as its additional data. WebCrypto only, so both hosts
// (Bun and Workers) run this same code.
//
// Formats, all base64url without padding:
//   public key   x25519:<32 bytes>[;max-export=<bytes>]
//   secret       x25519-secret:<x, 32 bytes>.<d, 32 bytes>   (stays at the new home)
//   sealed seed  sealed-seed.v1.<ephemeral public key>.<12-byte nonce>.<48-byte ciphertext>
//
// A home that can take only so large an export says so in the public key it
// hands out, as `max-export`, in decimal: the old home reads it before the
// move commits. It says nothing about the seal.

const PUBLIC = /^x25519:([A-Za-z0-9_-]{43})(?:;max-export=([1-9][0-9]{0,14}))?$/;
const SECRET = /^x25519-secret:([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const SEALED = /^sealed-seed\.v1\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{64})$/;

const X25519 = { name: "X25519" } as const;

/** Bytes WebCrypto takes: backed by an ArrayBuffer. */
type Bytes = Uint8Array<ArrayBuffer>;

/** A seal, a key or a secret that is malformed or does not open. */
export class SealError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealError";
  }
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  // "=" appears only as trailing padding, so dropping every one is exact.
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function unb64url(text: string): Bytes {
  const s = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Decode exactly `length` bytes, refusing non-canonical text (stray low bits). */
function bytes(text: string, length: number, what: string): Bytes {
  const out = unb64url(text);
  if (out.length !== length || b64url(out) !== text) throw new SealError(`${what} is not ${length} bytes of base64url`);
  return out;
}

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** What a seal is bound to: the board and the new home's locator. */
function context(board: string, locator: string): Bytes {
  return new Uint8Array(new TextEncoder().encode(`caravanserai sealed seed v1\n${board}\n${locator}`));
}

async function aesKey(shared: Bytes, epk: Bytes, rpk: Bytes, info: Bytes): Promise<CryptoKey> {
  // An all-zero shared secret means a low-order point: refuse it.
  if (shared.every((b) => b === 0)) throw new SealError("the key agreement gave a zero secret");
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: concat(epk, rpk), info },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function agree(privateKey: CryptoKey, publicRaw: Bytes): Promise<Bytes> {
  try {
    const pub = await crypto.subtle.importKey("raw", publicRaw, X25519, false, []);
    // Typed loosely: the Workers types spell the standard `public` member `$public`.
    const params = { name: "X25519", public: pub } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];
    return new Uint8Array(await crypto.subtle.deriveBits(params, privateKey, 256));
  } catch {
    // Some runtimes refuse a low-order point here rather than return zeros.
    throw new SealError("the key agreement failed: the public key is not usable");
  }
}

/** Whether `value` is an `x25519:` public key in this module's format. */
export function isSealKey(value: unknown): value is string {
  return typeof value === "string" && PUBLIC.test(value);
}

/**
 * A new X25519 key for receiving one board's seed. `publicKey` goes to the
 * operator for the old home's move(); `secret` stays at the new home.
 */
export async function createSealKey(): Promise<{ publicKey: string; secret: string }> {
  const pair = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as { x?: string; d?: string };
  if (!jwk.x || !jwk.d) throw new SealError("X25519 key export gave no x or d");
  return { publicKey: `x25519:${jwk.x}`, secret: `x25519-secret:${jwk.x}.${jwk.d}` };
}

/** The public key for a `secret` from createSealKey(). */
export function sealKeyOf(secret: string): string {
  const m = SECRET.exec(secret);
  if (!m) throw new SealError("not an x25519-secret");
  return `x25519:${m[1]}`;
}

/** `key`, saying that its home takes an export of at most `bytes` (see exportSize). */
export function withMaxExport(key: string, bytes: number): string {
  return `${key};max-export=${bytes}`;
}

/** The largest export the home that made the key `to` takes, when the key says. */
export function maxExportOf(to: string | undefined): number | undefined {
  const max = PUBLIC.exec(to ?? "")?.[2];
  return max === undefined ? undefined : Number(max);
}

/** Seal a 32-byte seed to `to` (an `x25519:` key) for `board` at the home `locator`. */
export async function sealSeed(seed: Uint8Array, to: string, board: string, locator: string): Promise<string> {
  if (seed.length !== 32) throw new SealError("a board seed is 32 bytes");
  const m = PUBLIC.exec(to);
  if (!m) throw new SealError("the new home's key is not an x25519: key");
  const rpk = bytes(m[1]!, 32, "the new home's key");
  const eph = (await crypto.subtle.generateKey(X25519, true, ["deriveBits"])) as CryptoKeyPair;
  const epk = new Uint8Array((await crypto.subtle.exportKey("raw", eph.publicKey)) as ArrayBuffer);
  const info = context(board, locator);
  const key = await aesKey(await agree(eph.privateKey, rpk), epk, rpk, info);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: info }, key, new Uint8Array(seed)));
  return `sealed-seed.v1.${b64url(epk)}.${b64url(iv)}.${b64url(ct)}`;
}

/**
 * Open a sealed seed with the new home's `secret`. Refused (SealError) when
 * it is malformed, sealed to another key, or made for another board or
 * locator, or altered.
 */
export async function openSeed(sealed: string, secret: string, board: string, locator: string): Promise<Uint8Array> {
  const s = SEALED.exec(sealed);
  if (!s) throw new SealError("not a sealed-seed.v1");
  const k = SECRET.exec(secret);
  if (!k) throw new SealError("not an x25519-secret");
  const epk = bytes(s[1]!, 32, "the ephemeral key");
  const iv = bytes(s[2]!, 12, "the nonce");
  const ct = bytes(s[3]!, 48, "the ciphertext");
  const rpk = bytes(k[1]!, 32, "the public key");
  bytes(k[2]!, 32, "the private key");
  const priv = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "X25519", x: k[1]!, d: k[2]! }, X25519, false, ["deriveBits"]);
  const info = context(board, locator);
  const key = await aesKey(await agree(priv, epk), epk, rpk, info);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: info }, key, ct));
  } catch {
    throw new SealError(`the sealed seed does not open here for board ${board} at ${locator}`);
  }
}
