// Unit tests of the independent chain verifier (src/verify.ts), on chains
// built here from spec/v1.md sections 2, 3 and 8 with a throwaway key. No
// host needed.

import { describe, expect, test } from "bun:test";
import { canonicalize, parse, type Value } from "@caravanserai/jcs";
import { b64url, H, strictPoint, verifyChain } from "../src/verify";

type Obj = Record<string, Value>;

const ZERO = `sha256:${"0".repeat(64)}`;
const BOARD = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
const DOMAIN = "caravanserai/1 receipt\n";
const enc = (s: string) => new TextEncoder().encode(s);
const b64 = (b: ArrayBuffer | Uint8Array) =>
  Buffer.from(b as ArrayBuffer).toString("base64url");

async function keypair() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  return {
    priv: pair.privateKey,
    key: `ed25519:${b64(await crypto.subtle.exportKey("raw", pair.publicKey))}`,
  };
}

async function sign(priv: CryptoKey, body: Obj): Promise<string> {
  return b64(
    await crypto.subtle.sign(
      { name: "Ed25519" },
      priv,
      enc(DOMAIN + canonicalize(body)),
    ),
  );
}

/** A chain of `n` receipts over `n` message envelopes, signed as section 8.3 says. */
async function chain(n: number) {
  const { priv, key } = await keypair();
  const receipts: string[] = [];
  const envelopes: string[] = [];
  let prev = ZERO;
  for (let seq = 1; seq <= n; seq++) {
    const env: Obj = {
      v: 1,
      board: BOARD,
      message_id: `m${seq}`,
      sender: "alice",
      recipient: "bob",
      kind: "message",
      payload: { n: seq },
    };
    const body: Obj = {
      v: 1,
      board: BOARD,
      seq,
      sender: "alice",
      message_id: `m${seq}`,
      envelope: await H(env),
      prev,
      committed_at: 1_797_035_468_000 + seq,
      key,
      ...(seq % 2 === 0
        ? { card: { id: "C", generation: seq, lease_epoch: 0 } }
        : {}),
    };
    receipts.push(canonicalize({ ...body, sig: await sign(priv, body) }));
    envelopes.push(canonicalize(env));
    prev = await H(body);
  }
  return { priv, key, receipts, envelopes };
}

function edit(items: string[], i: number, f: (o: Obj) => void): string[] {
  const out = [...items];
  const o = parse(out[i]!) as Obj;
  f(o);
  out[i] = canonicalize(o);
  return out;
}

/** Set the lowest of the unused trailing bits of a canonical base64url string. */
function nonCanonical(text: string): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const last = alphabet.indexOf(text.at(-1)!);
  return text.slice(0, -1) + alphabet[last | 1];
}

const failsAt = (check: number) => ({
  ok: false,
  check,
  message: expect.any(String),
});

describe("H and b64url", () => {
  test("H is sha256 over canonical bytes, independent of member order", async () => {
    expect(await H({})).toBe(
      "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    );
    expect(await H({ b: 1, a: [1, "x"] })).toBe(await H({ a: [1, "x"], b: 1 }));
  });

  test("b64url accepts only canonical unpadded base64url of the given length", () => {
    const bytes = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
    const text = b64(bytes);
    expect(text).toHaveLength(43);
    expect(b64url(text, 32)).toEqual(bytes);
    expect(b64url(`${text}=`, 32)).toBeUndefined();
    expect(b64url(nonCanonical(text), 32)).toBeUndefined();
    expect(b64url(text, 31)).toBeUndefined();
    expect(b64url(text.slice(0, -1), 32)).toBeUndefined();
    expect(b64url(`${text.slice(0, 42)}+`, 32)).toBeUndefined();
  });
});

describe("verifyChain", () => {
  test("an empty chain and a well-formed chain verify, with and without envelopes", async () => {
    const { key, receipts, envelopes } = await chain(5);
    expect(await verifyChain([], key)).toEqual({ ok: true });
    expect(await verifyChain([], key, [])).toEqual({ ok: true });
    expect(await verifyChain(receipts, key)).toEqual({ ok: true });
    expect(await verifyChain(receipts, key, envelopes)).toEqual({ ok: true });
    // Any prefix of a valid chain is a valid chain.
    expect(
      await verifyChain(receipts.slice(0, 3), key, envelopes.slice(0, 3)),
    ).toEqual({ ok: true });
  });

  test("text that is not plain JSON throws, a signed integer over 2^53 - 1 too", async () => {
    const { priv, key, receipts, envelopes } = await chain(1);
    const { sig: _, ...body } = parse(receipts[0]!) as Obj;
    const signed = async (committed_at: number) => {
      const late = { ...body, committed_at };
      return canonicalize({ ...late, sig: await sign(priv, late) });
    };
    expect(await verifyChain([await signed(2 ** 53 - 1)], key)).toEqual({ ok: true });
    await expect(verifyChain([await signed(2 ** 53)], key)).rejects.toThrow("integer_out_of_range");
    const envelope = envelopes[0]!.replace('"n":1', '"n":9007199254740992');
    await expect(verifyChain(receipts, key, [envelope])).rejects.toThrow("integer_out_of_range");
  });

  test("1: a receipt key other than the trusted key, a wrong trusted key, or a trusted key that is not a key_id", async () => {
    const { key, receipts, envelopes } = await chain(4);
    const other = (await keypair()).key;
    expect(
      await verifyChain(
        edit(receipts, 3, (r) => {
          r.key = other;
        }),
        key,
        envelopes,
      ),
    ).toEqual(failsAt(1));
    expect(await verifyChain(receipts, other, envelopes)).toEqual(failsAt(1));
    expect(await verifyChain(receipts, nonCanonical(key), envelopes)).toEqual(
      failsAt(1),
    );
    expect(
      await verifyChain(receipts, key.replace("ed25519:", "ed448:"), envelopes),
    ).toEqual(failsAt(1));
    expect(await verifyChain(receipts, `${key}A`, envelopes)).toEqual(
      failsAt(1),
    );
  });

  test("1 before 6: a chain signed by a forger and naming the forger's key fails on the key, not the signature", async () => {
    const real = await chain(3);
    const forged = await chain(3);
    expect(await verifyChain(forged.receipts, real.key)).toEqual(failsAt(1));
  });

  test("2: v or board", async () => {
    const { key, receipts } = await chain(3);
    expect(
      await verifyChain(
        edit(receipts, 1, (r) => {
          r.v = 2;
        }),
        key,
      ),
    ).toEqual(failsAt(2));
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          delete r.v;
        }),
        key,
      ),
    ).toEqual(failsAt(2));
    expect(
      await verifyChain(
        edit(receipts, 2, (r) => {
          r.board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4F";
        }),
        key,
      ),
    ).toEqual(failsAt(2));
    expect(
      await verifyChain(
        receipts
          .map((_, i) => i)
          .reduce(
            (acc, i) =>
              edit(acc, i, (r) => {
                delete r.board;
              }),
            receipts,
          ),
        key,
      ),
    ).toEqual(failsAt(2));
  });

  test("3: receipt 1's seq and prev", async () => {
    const { key, receipts } = await chain(3);
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          r.prev = `sha256:${"a".repeat(64)}`;
        }),
        key,
      ),
    ).toEqual(failsAt(3));
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          r.seq = 2;
        }),
        key,
      ),
    ).toEqual(failsAt(3));
    expect(await verifyChain(receipts.slice(1), key)).toEqual(failsAt(3));
  });

  test("4: gaps, duplicates and reordering", async () => {
    const { key, receipts } = await chain(5);
    expect(
      await verifyChain(
        [receipts[0]!, receipts[1]!, receipts[3]!, receipts[4]!],
        key,
      ),
    ).toEqual(failsAt(4));
    expect(
      await verifyChain(
        [receipts[0]!, receipts[1]!, receipts[1]!, receipts[2]!],
        key,
      ),
    ).toEqual(failsAt(4));
    expect(
      await verifyChain([receipts[0]!, receipts[2]!, receipts[1]!], key),
    ).toEqual(failsAt(4));
    expect(
      await verifyChain(
        edit(receipts, 2, (r) => {
          r.seq = 3.5;
        }),
        key,
      ),
    ).toEqual(failsAt(4));
  });

  test("5: a changed member breaks the next prev", async () => {
    const { key, receipts } = await chain(4);
    for (const member of [
      "sender",
      "message_id",
      "envelope",
      "committed_at",
      "card",
    ]) {
      const changed = edit(receipts, 1, (r) => {
        r[member] =
          member === "committed_at"
            ? 1
            : member === "card"
              ? { id: "D", generation: 1, lease_epoch: 0 }
              : "x";
      });
      expect(await verifyChain(changed, key)).toEqual(failsAt(5));
    }
    expect(
      await verifyChain(
        edit(receipts, 2, (r) => {
          r.prev = ZERO;
        }),
        key,
      ),
    ).toEqual(failsAt(5));
    // sig is not part of the receipt hash: a re-signed receipt keeps the chain.
    const { priv, key: k2, receipts: r2 } = await chain(3);
    const resigned = [...r2];
    const body = parse(r2[1]!) as Obj;
    delete body.sig;
    resigned[1] = canonicalize({ ...body, sig: await sign(priv, body) });
    expect(await verifyChain(resigned, k2)).toEqual({ ok: true });
  });

  test("6: bad, missing, swapped or non-canonical signatures, and the last receipt's members", async () => {
    const { key, receipts } = await chain(3);
    const sigOf = (i: number) => (parse(receipts[i]!) as Obj).sig as string;
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          r.sig = sigOf(1);
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          delete r.sig;
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(receipts, 0, (r) => {
          r.sig = 7;
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(receipts, 1, (r) => {
          r.sig = nonCanonical(sigOf(1));
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(receipts, 1, (r) => {
          r.sig = `${sigOf(1)}==`;
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(receipts, 2, (r) => {
          r.committed_at = 0;
        }),
        key,
      ),
    ).toEqual(failsAt(6));
    // A signature over the body without the domain prefix does not verify.
    const { priv, key: k2, receipts: r2 } = await chain(1);
    const body = parse(r2[0]!) as Obj;
    delete body.sig;
    const bare = b64(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        priv,
        enc(canonicalize(body)),
      ),
    );
    expect(
      await verifyChain([canonicalize({ ...body, sig: bare })], k2),
    ).toEqual(failsAt(6));
  });

  test("6: S at or above the group order is refused (strict verification, section 8.5)", async () => {
    const { key, receipts } = await chain(1);
    const r = parse(receipts[0]!) as Obj;
    const sig = Buffer.from(r.sig as string, "base64url");
    // S' = S + L encodes the same scalar mod L; strict verification refuses it.
    const L = (1n << 252n) + 27742317777372353535851937790883648493n;
    let s = 0n;
    for (let i = 31; i >= 0; i--) s = (s << 8n) | BigInt(sig[32 + i]!);
    // S < L < 2^253, so S + L still fits the 32 bytes.
    let t = s + L;
    for (let i = 0; i < 32; i++, t >>= 8n) sig[32 + i] = Number(t & 0xffn);
    r.sig = sig.toString("base64url");
    expect(await verifyChain([canonicalize(r)], key)).toEqual(failsAt(6));
  });

  // WebCrypto's Ed25519 verify is not RFC 8032 strict: verify.ts adds the
  // canonical-encoding and small-order checks of verify_strict itself.
  test("1: a small-order or non-canonical board key is refused (strict verification, section 8.5)", async () => {
    // The identity point as a public key, with R = identity and S = 0: the
    // cofactorless equation [S]B = R + [k]A holds for every message.
    const identity = new Uint8Array(32);
    identity[0] = 1;
    const key = `ed25519:${b64(identity)}`;
    const body: Obj = {
      v: 1,
      board: BOARD,
      seq: 1,
      sender: "alice",
      message_id: "m1",
      envelope: ZERO,
      prev: ZERO,
      committed_at: 1,
      key,
    };
    const sig = new Uint8Array(64);
    sig.set(identity, 0);
    expect(await verifyChain([canonicalize({ ...body, sig: b64(sig) })], key)).toEqual(failsAt(1));
    // y >= p: a non-canonical encoding of a valid point.
    const high = new Uint8Array(32).fill(0xff);
    high[31] = 0x7f;
    expect(strictPoint(high)).toBe(false);
  });

  test("6: a signature whose R is of small order is refused", async () => {
    const { key, receipts } = await chain(1);
    const r = JSON.parse(receipts[0]!) as Obj;
    const sig = Buffer.from(r.sig as string, "base64url");
    sig.fill(0, 0, 32);
    sig[0] = 1;
    r.sig = sig.toString("base64url");
    expect(await verifyChain([canonicalize(r)], key)).toEqual(failsAt(6));
  });

  test("strictPoint accepts a real public key", async () => {
    const { key } = await chain(1);
    expect(strictPoint(Buffer.from(key.slice(8), "base64url"))).toBe(true);
  });

  test("7: envelope hash, count and order, only when envelopes are given", async () => {
    const { key, receipts, envelopes } = await chain(3);
    expect(
      await verifyChain(
        receipts,
        key,
        edit(envelopes, 1, (e) => {
          (e.payload as Obj).n = 99;
        }),
      ),
    ).toEqual(failsAt(7));
    expect(await verifyChain(receipts, key, envelopes.slice(0, 2))).toEqual(
      failsAt(7),
    );
    expect(
      await verifyChain(receipts, key, [...envelopes, envelopes[0]!]),
    ).toEqual(failsAt(7));
    expect(
      await verifyChain(receipts, key, [
        envelopes[1]!,
        envelopes[0]!,
        envelopes[2]!,
      ]),
    ).toEqual(failsAt(7));
    // The stored envelope's member order does not matter: it is hashed canonically.
    const reordered = envelopes.map((e) =>
      JSON.stringify(
        Object.fromEntries(Object.entries(JSON.parse(e)).reverse()),
      ),
    );
    expect(await verifyChain(receipts, key, reordered)).toEqual({ ok: true });
  });

  test("checks run in order: the first failing check is reported", async () => {
    const { key, receipts, envelopes } = await chain(4);
    // Breaks 2, 5 and 6 at once: 2 is reported.
    expect(
      await verifyChain(
        edit(receipts, 1, (r) => {
          r.v = 9;
        }),
        key,
        envelopes,
      ),
    ).toEqual(failsAt(2));
    // Breaks 4 and 7 at once: 4 is reported.
    expect(
      await verifyChain(
        receipts.slice(0, 3).concat(receipts[2]!),
        key,
        envelopes,
      ),
    ).toEqual(failsAt(4));
  });
});
