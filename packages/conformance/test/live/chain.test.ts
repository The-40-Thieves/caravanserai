// The segment verifier (src/live/chain.ts) and the signature check it shares
// with verifyChain, on receipts made here. No host needed.

import { expect, test } from "bun:test";
import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";
import { canonicalize, type Value } from "@caravanserai/jcs";
import { verifySegment } from "../../src/live/chain";
import { H, verifySig } from "../../src/verify";

type Obj = Record<string, Value>;
type Row = { receipt: Obj; envelope?: string };

const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const ZERO = `sha256:${"0".repeat(64)}`;
const DOMAIN = "caravanserai/1 receipt\n";

/** A test key. Its seed is the hash of a public label, so it protects nothing. */
function keyOf(label: string): { priv: KeyObject; key: string } {
  const seed = createHash("sha256").update(label).digest();
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  const priv = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const pub = createPublicKey(priv).export({ format: "der", type: "spki" }).subarray(-32);
  return { priv, key: `ed25519:${pub.toString("base64url")}` };
}

const ours = keyOf("caravanserai live test key 1");
const other = keyOf("caravanserai live test key 2");

const signed = (body: Obj, by = ours): Obj => ({ ...body, sig: sign(null, Buffer.from(DOMAIN + canonicalize(body)), by.priv).toString("base64url") });

/** Rows `from` to `to` of one chain, whose first receipt has `seq` 1. */
async function rows(from: number, to: number): Promise<Row[]> {
  const out: Row[] = [];
  let prev = ZERO;
  for (let seq = 1; seq <= to; seq++) {
    const envelope: Obj = { v: 1, board: BOARD, message_id: `m${seq}`, sender: "a", recipient: "b", kind: "message", payload: { n: seq } };
    const body: Obj = { v: 1, board: BOARD, seq, sender: "a", message_id: `m${seq}`, envelope: await H(envelope), prev, committed_at: seq, key: ours.key };
    prev = await H(body);
    if (seq >= from) out.push({ receipt: signed(body), envelope: await H(envelope) });
  }
  return out;
}

/** `rows` with one changed and signed again, so that only the change is wrong. */
const changed = (all: Row[], i: number, change: Obj, by = ours): Row[] =>
  all.map((row, at) => {
    if (at !== i) return row;
    const { sig: _, ...body } = row.receipt;
    return { ...row, receipt: signed({ ...body, ...change }, by) };
  });

const verify = (all: Row[], key = ours.key) => verifySegment(all, key, BOARD);
const failsAt = (check: number) => ({ ok: false as const, check, message: expect.any(String) });

test("a segment from the middle of a chain verifies", async () => {
  expect(await verify(await rows(4, 8))).toEqual({ ok: true, receipts: 5, links: 4, unseen: 0, first: 4, holes: [] });
  expect(await verify(await rows(1, 3))).toEqual({ ok: true, receipts: 3, links: 2, unseen: 0, first: 1, holes: [] });
  expect(await verify([])).toEqual({ ok: true, receipts: 0, links: 0, unseen: 0, first: 0, holes: [] });
});

test("the order of the rows does not matter, and one receipt seen twice counts once", async () => {
  const all = await rows(4, 6);
  const { envelope: _, ...bare } = all[1]!;
  expect(await verify([...all, bare].reverse())).toEqual({ ok: true, receipts: 3, links: 2, unseen: 0, first: 4, holes: [] });
});

test("a run that ends stops the work", async () => {
  await expect(verifySegment(await rows(1, 3), ours.key, BOARD, AbortSignal.abort(new Error("over")))).rejects.toThrow("over");
});

test("a gap is counted, and prev is not compared across it", async () => {
  const all = await rows(4, 9);
  expect(await verify([all[0]!, all[1]!, all[4]!, all[5]!])).toEqual({ ok: true, receipts: 4, links: 2, unseen: 2, first: 4, holes: [{ after: 5, before: 8 }] });
  // The receipt after the gap may say anything of the one before it: nobody saw that one.
  expect(await verify([all[0]!, ...changed(all, 4, { prev: ZERO }).slice(4, 5)])).toMatchObject({ ok: true, links: 0, unseen: 3 });
});

test("each of checks 1, 2, 4, 5, 6 and 7 is reported by its number", async () => {
  const all = await rows(4, 7);
  // 1: a receipt that names another key, a run that is checked against another key, and no key at all.
  expect(await verify(changed(all, 1, { key: other.key }))).toEqual(failsAt(1));
  expect(await verify(all, other.key)).toEqual(failsAt(1));
  expect(await verify(all, "ed25519:AAAA")).toEqual(failsAt(1));
  // 2
  expect(await verify(changed(all, 3, { v: 2 }))).toEqual(failsAt(2));
  expect(await verify(changed(all, 3, { board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4F" }))).toEqual(failsAt(2));
  // 4: a seq that is none, and one that is not above 0.
  expect(await verify(changed(all, 3, { seq: 7.5 }))).toEqual(failsAt(4));
  expect(await verify(changed(all, 3, { seq: 0 }))).toEqual(failsAt(4));
  // 5
  expect(await verify(changed(all, 2, { prev: ZERO }))).toEqual(failsAt(5));
  // 6: a signature of another key, one that is no signature, and none.
  expect(await verify(changed(all, 3, {}, other))).toEqual(failsAt(6));
  const { sig: _, ...unsigned } = all[3]!.receipt;
  expect(await verify([...all.slice(0, 3), { ...all[3]!, receipt: { ...unsigned, sig: "AAAA" } }])).toEqual(failsAt(6));
  expect(await verify([...all.slice(0, 3), { ...all[3]!, receipt: unsigned }])).toEqual(failsAt(6));
  // 7
  expect(await verify([...all.slice(0, 3), { ...all[3]!, envelope: await H({ n: 0 }) }])).toEqual(failsAt(7));
});

test("check 3 is reported only for seq 1", async () => {
  const all = await rows(1, 1);
  expect(await verify(changed(all, 0, { prev: `sha256:${"1".repeat(64)}` }))).toEqual(failsAt(3));
  expect(await verify(changed(all, 0, { seq: 2, prev: `sha256:${"1".repeat(64)}` }))).toMatchObject({ ok: true, first: 2 });
});

test("two receipts with one seq fail", async () => {
  const all = await rows(4, 6);
  expect(await verify([...all, ...changed(all, 1, { committed_at: 99 }).slice(1, 2)])).toEqual(failsAt(4));
});

test("an envelope is checked in every row that has one", async () => {
  const all = await rows(4, 5);
  expect(await verify([...all, { ...all[0]!, envelope: await H({ n: 0 }) }])).toEqual(failsAt(7));
});

test("a signature is checked over the whole message, its domain included", async () => {
  const sig = sign(null, Buffer.from(`${DOMAIN}{}`), ours.priv).toString("base64url");
  expect(await verifySig(ours.key, `${DOMAIN}{}`, sig)).toBe(true);
  expect(await verifySig(ours.key, "{}", sig)).toBe(false);
  expect(await verifySig(other.key, `${DOMAIN}{}`, sig)).toBe(false);
  expect(await verifySig("ed25519:AAAA", `${DOMAIN}{}`, sig)).toBe(false);
  expect(await verifySig(ours.key, `${DOMAIN}{}`, undefined)).toBe(false);
  expect(await verifySig(ours.key, `${DOMAIN}{}`, `${sig}==`)).toBe(false);
});
