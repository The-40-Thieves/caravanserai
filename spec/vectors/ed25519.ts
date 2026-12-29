// Ed25519 written out in BigInt, to make the points and signatures that no
// library will make. Slow, and not constant time: for public test keys only.
// Ordinary signatures come from node:crypto. Both must give the known answers
// of RFC 8032 section 7.1, or this file throws when it is loaded.

import { createHash, createPrivateKey, sign as nodeSign } from "node:crypto";

export const P = 2n ** 255n - 19n;
/** The order of the base point. */
export const L = (1n << 252n) + 27742317777372353535851937790883648493n;

const mod = (a: bigint, m = P) => ((a % m) + m) % m;
function pow(b: bigint, e: bigint): bigint {
  let r = 1n;
  for (b = mod(b); e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b);
  return r;
}
const inv = (a: bigint) => pow(a, P - 2n);
const D = mod(-121665n * inv(121666n));
const I = pow(2n, (P - 1n) / 4n);

export type Point = readonly [x: bigint, y: bigint];
export const IDENTITY: Point = [0n, 1n];

export function add([x1, y1]: Point, [x2, y2]: Point): Point {
  const k = mod(D * x1 * x2 * y1 * y2);
  return [mod((x1 * y2 + x2 * y1) * inv(1n + k)), mod((y1 * y2 + x1 * x2) * inv(1n - k))];
}

export function mul(p: Point, n: bigint): Point {
  let r = IDENTITY;
  for (; n > 0n; n >>= 1n, p = add(p, p)) if (n & 1n) r = add(r, p);
  return r;
}

/** 32 little-endian bytes. */
export function bytes32(n: bigint): Buffer {
  const b = Buffer.alloc(32);
  for (let i = 0; i < 32; i++, n >>= 8n) b[i] = Number(n & 255n);
  return b;
}
export const number = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).reverse().toString("hex")}`);
export const encode = ([x, y]: Point) => bytes32(y | ((x & 1n) << 255n));

/** An x for this y, or undefined when no point of the curve has it. */
export function xOf(y: bigint): bigint | undefined {
  const xx = mod((y * y - 1n) * inv(D * y * y + 1n));
  let x = pow(xx, (P + 3n) / 8n);
  if (mod(x * x) !== xx) x = mod(x * I);
  return mod(x * x) === xx ? x : undefined;
}

const By = mod(4n * inv(5n));
const Bx = xOf(By)!;
export const B: Point = [Bx & 1n ? P - Bx : Bx, By];

/** A point of order 8. */
export const T8: Point = (() => {
  for (let y = 2n; ; y++) {
    const x = xOf(y);
    if (x === undefined) continue;
    const t = mul([x, y], L);
    if (mul(t, 4n)[1] !== 1n) return t;
  }
})();

const h512 = (...parts: Uint8Array[]) => createHash("sha512").update(Buffer.concat(parts)).digest();

export type Key = { seed: Buffer; s: bigint; prefix: Buffer; A: Point; pub: Buffer };

export function key(seed: Buffer): Key {
  const h = h512(seed);
  const a = Buffer.from(h.subarray(0, 32));
  a[0]! &= 248;
  a[31]! = (a[31]! & 127) | 64;
  const s = number(a);
  const A = mul(B, s);
  return { seed, s, prefix: h.subarray(32), A, pub: encode(A) };
}

/** The scalar k = SHA-512(R, A, M) mod L. */
export const challenge = (R: Uint8Array, pub: Uint8Array, message: Uint8Array) => mod(number(h512(R, pub, message)), L);
/** R and S as a signature, with S = r + k s. */
export function join(R: Uint8Array, r: bigint, s: bigint, pub: Uint8Array, message: Uint8Array): Buffer {
  return Buffer.concat([R, bytes32(mod(r + challenge(R, pub, message) * s, L))]);
}
export const nonce = (k: Key, message: Uint8Array) => mod(number(h512(k.prefix, message)), L);

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/** The RFC 8032 signature, by node:crypto. */
export function sign(k: Key, message: Uint8Array): Buffer {
  return nodeSign(null, message, createPrivateKey({ key: Buffer.concat([PKCS8, k.seed]), format: "der", type: "pkcs8" }));
}

/** The same signature, by the arithmetic above. */
export function signHere(k: Key, message: Uint8Array): Buffer {
  const r = nonce(k, message);
  return join(encode(mul(B, r)), r, k.s, k.pub, message);
}

// RFC 8032 section 7.1, tests 1 to 3: secret, public key, message, signature.
for (const [secret, pub, message, sig] of [
  ["9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"],
  ["4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb", "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"],
  ["c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7", "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"],
] as const) {
  const k = key(Buffer.from(secret, "hex"));
  const m = Buffer.from(message, "hex");
  if (k.pub.toString("hex") !== pub) throw new Error("ed25519.ts: not the public key of RFC 8032 section 7.1");
  if ([sign(k, m), signHere(k, m)].some((s) => s.toString("hex") !== sig)) throw new Error("ed25519.ts: not the signature of RFC 8032 section 7.1");
}
