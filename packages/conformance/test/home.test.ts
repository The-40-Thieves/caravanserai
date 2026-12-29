// Unit tests of the home record reader (src/verify.ts: verifyHomeRecord and
// chooseHome), on records signed here with a throwaway key per section 12.3.
// No host needed: a fork cannot be made through a host, since a moved board
// refuses a second move.

import { expect, spyOn, test } from "bun:test";
import { canonicalize } from "@caravanserai/jcs";
import { chooseHome, verifyHomeRecord } from "../src/verify";

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const A = `https://a.example/boards/${BOARD}`;
const B = `https://b.example/boards/${BOARD}`;
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");

async function keypair() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
  return { priv: pair.privateKey, key: `ed25519:${b64(await crypto.subtle.exportKey("raw", pair.publicKey))}` };
}

async function record(k: { priv: CryptoKey; key: string }, home: string, since: number, domain = "caravanserai/1 home\n", board = BOARD): Promise<string> {
  const body = { v: 1, board, key: k.key, home, since, issued_at: 1_797_035_468_174 };
  const sig = await crypto.subtle.sign("Ed25519", k.priv, new TextEncoder().encode(domain + canonicalize(body)));
  return canonicalize({ ...body, sig: b64(sig) });
}

test("a record signed by the board key verifies; another key, board, domain or member does not", async () => {
  const k = await keypair();
  const other = await keypair();
  const r = await record(k, A, 1);
  expect(await verifyHomeRecord(r, k.key, BOARD)).toEqual({ ok: true });
  expect((await verifyHomeRecord(r, other.key, BOARD)).ok).toBe(false);
  expect((await verifyHomeRecord(r, k.key, "01JF3Q2Z8X5V7W9Y0A1B2C3D4F")).ok).toBe(false);
  // Signed as a receipt, not as a home record: the domains keep them apart.
  expect((await verifyHomeRecord(await record(k, A, 1, "caravanserai/1 receipt\n"), k.key)).ok).toBe(false);
  expect((await verifyHomeRecord(JSON.stringify({ ...JSON.parse(r), home: B }), k.key)).ok).toBe(false);
  expect((await verifyHomeRecord(JSON.stringify({ ...JSON.parse(r), extra: 1 }), k.key)).ok).toBe(false);
  expect((await verifyHomeRecord(JSON.stringify({ ...JSON.parse(r), since: 0 }), k.key)).ok).toBe(false);
  expect((await verifyHomeRecord("not json", k.key)).ok).toBe(false);
  // A signed record whose home is not a locator (section 12.2) is not routed to.
  for (const bad of ["http://a.example/boards/" + BOARD, "https://a.example/x/" + BOARD, "https://a@b/boards/" + BOARD, "iroh:abc"]) {
    expect((await verifyHomeRecord(await record(k, bad, 1), k.key)).ok).toBe(false);
  }
  // A ULID ends at 7ZZZ..., so a first character over 7 is no board ID.
  for (const [board, ok] of [[`7${BOARD.slice(1)}`, true], [`8${BOARD.slice(1)}`, false]] as const) {
    const named = await record(k, `https://a.example/boards/${board}`, 1, undefined, board);
    expect([board, (await verifyHomeRecord(named, k.key, board)).ok]).toEqual([board, ok]);
  }
});

test("the highest since wins, and records that do not verify are ignored", async () => {
  const k = await keypair();
  const other = await keypair();
  const old = await record(k, A, 1);
  const moved = await record(k, B, 43);
  expect(await chooseHome([old, moved], k.key)).toEqual({ ok: true, record: moved, home: B, since: 43 });
  expect(await chooseHome([moved, old], k.key)).toMatchObject({ ok: true, home: B });
  // A higher since signed by another key is not the board's.
  expect(await chooseHome([old, await record(other, A, 99)], k.key)).toMatchObject({ ok: true, home: A, since: 1 });
  // The same record twice is not a fork.
  expect(await chooseHome([moved, moved], k.key)).toMatchObject({ ok: true, home: B });
  expect(await chooseHome([], k.key)).toEqual({ ok: false, reason: "none" });
});

test("two valid records with the same since and different homes are a fork: neither is chosen", async () => {
  const k = await keypair();
  const a = await record(k, A, 43);
  const b = await record(k, B, 43);
  expect(await chooseHome([a, b], k.key)).toEqual({ ok: false, reason: "fork" });
  expect(await chooseHome([await record(k, A, 1), b, a], k.key)).toEqual({ ok: false, reason: "fork" });
  // A newer record past the fork settles it.
  expect(await chooseHome([a, b, await record(k, A, 50)], k.key)).toMatchObject({ ok: true, home: A, since: 50 });
});

test("choosing among many records prepares the key once", async () => {
  const k = await keypair();
  const records = await Promise.all([1, 2, 3].map((since) => record(k, A, since)));
  const prepared = spyOn(crypto.subtle, "importKey");
  try {
    expect(await chooseHome(records, k.key)).toMatchObject({ ok: true, since: 3 });
    expect(prepared).toHaveBeenCalledTimes(1);
  } finally {
    prepared.mockRestore();
  }
});
