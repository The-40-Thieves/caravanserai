// Section 16 items 20 and 21: moving a board and its home records. Every
// check reads the board through its tools, its store dump and the home
// records it serves; the hosts move a board the way an operator would.

import { expect, test } from "bun:test";
import { parse } from "@caravanserai/jcs";
import { type BoardHandle, type Call, type HostDriver, type Out, quiet } from "../driver";
import { need, optionalTest } from "../optional";
import { chooseHome, verifyChain, verifyHomeRecord } from "../verify";

function ok(c: Call): Out {
  if (c.error) throw new Error(`expected a receipt, got ${JSON.stringify(c.out)}`);
  return c.out;
}

const message = (b: BoardHandle, id: string, text: string) => ({
  envelope: { v: 1, board: b.board, message_id: id, recipient: "bob", kind: "message", payload: { text } },
});

const create = (b: BoardHandle, id: string, extra: Record<string, unknown> = {}) => ({
  envelope: { v: 1, board: b.board, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id, ...extra } },
});

/**
 * Run `call` against a moved home and return the `home` its `moved` refusal
 * names. A home that refuses before the token check answers at the HTTP
 * layer (section 10, step 1), so the MCP client throws with the error
 * object in its message; a home that refuses in the tool answers with it.
 */
async function movedHome(call: () => Promise<Call>): Promise<string> {
  let r: Call;
  try {
    r = await call();
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start < 0 || end < start) throw e;
    let err: Out;
    try {
      err = JSON.parse(text.slice(start, end + 1)) as Out;
    } catch {
      throw e;
    }
    expect(err.error).toBe("moved");
    expect(typeof err.details?.home).toBe("string");
    return err.details.home;
  }
  expect(r.error).toBe(true);
  expect(r.out.error).toBe("moved");
  expect(typeof r.out.details?.home).toBe("string");
  return r.out.details.home;
}

/**
 * A tool call posted straight to the MCP endpoint with `authorization` (or
 * none), the way a client that never initialized would send it.
 */
async function rawCall(b: BoardHandle, authorization: string | undefined, args: Record<string, unknown>): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (authorization !== undefined) headers.authorization = authorization;
  return fetch(b.mcp, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send", arguments: args } }),
  });
}

const parsed = async (b: BoardHandle) => {
  const d = await b.dump();
  return { ...d, r: d.receipts.map((x) => JSON.parse(x) as Out), e: d.envelopes.map((x) => JSON.parse(x) as Out) };
};

/** A fresh key_id that is not the board's key. */
async function otherKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as unknown as CryptoKeyPair;
  return `ed25519:${Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")}`;
}

export default function (driver: () => HostDriver): void {
  // ---------- item 20: moving a board ----------

  test("20: the move is the old home's last write, after its cascades; the old home then refuses every call with moved", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    let moved: BoardHandle | undefined;
    try {
      ok(await alice.call("send", message(b, "m1", "before the move")));
      // A failed card queues a cascade to its cancel dependent.
      ok(await alice.call("send", create(b, "P")));
      ok(await alice.call("send", create(b, "D", { prerequisites: [{ card: "P", on_failure: "cancel" }] })));
      const claim = ok(await bob.call("claim", { board: b.board, message_id: "claim-P", card_id: "P", generation: 1 }));
      ok(
        await bob.call("transition", {
          board: b.board,
          message_id: "fail-P",
          card_id: "P",
          generation: claim.card.generation,
          lease_epoch: claim.card.lease_epoch,
          to: "failed",
        }),
      );

      moved = await b.move();
      const { r, e, receipts, envelopes } = await parsed(moved);
      // The chain verifies at the new home against the board key, across the move.
      expect(await verifyChain(receipts, b.key, envelopes)).toEqual({ ok: true });
      const at = e.findIndex((x) => x.kind === "board.move");
      expect(at).toBeGreaterThan(-1);
      const move = e[at] as Out;
      expect(move).toMatchObject({ sender: "@board", recipient: "@board", message_id: `board.move.${r[at]!.seq}`, payload: { home: moved.locator } });
      expect(move.card).toBeUndefined();
      // The cascade committed before the move, and nothing after it at the old home.
      const cascade = e.findIndex((x) => x.kind === "card.cascade");
      expect(cascade).toBeGreaterThan(-1);
      expect(cascade).toBeLessThan(at);
      expect(at).toBe(e.length - 1);

      // Every call at the old home, from clients old and new, is refused with moved.
      expect(await movedHome(() => alice.call("send", message(b, "m2", "after the move")))).toBe(moved.locator);
      expect(await movedHome(() => bob.call("inbox", { board: b.board }))).toBe(moved.locator);
      expect(await movedHome(() => bob.call("ready", { board: b.board }))).toBe(moved.locator);
      expect(await movedHome(() => bob.call("get_card", { board: b.board, card_id: "no-such-card" }))).toBe(moved.locator);
      expect(await movedHome(() => bob.call("list_cards", { board: b.board }))).toBe(moved.locator);
      expect(await movedHome(() => bob.call("whoami", { board: b.board }))).toBe(moved.locator);
      expect(
        await movedHome(async () => {
          const carol = await b.agent("carol");
          try {
            return await carol.call("send", message(b, "m3", "late"));
          } finally {
            await carol.close();
          }
        }),
      ).toBe(moved.locator);
      // The moved refusal comes before the token check (section 10, step 1):
      // no token, a refused token and a valid one all learn where it went.
      for (const auth of [undefined, "Bearer tok-nobody-knows", "Bearer tok-alice"]) {
        const res = await rawCall(b, auth, message(b, "m4", "who"));
        expect(res.status).toBe(409);
        const body = (await res.json()) as Out;
        expect(body).toMatchObject({ error: "moved", details: { home: moved.locator } });
      }
      // Nothing was written at the old home after the move.
      expect((await b.dump()).receipts.length).toBe(receipts.length);
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  optionalTest("20: cascades still queued when the board moves are written before the move", async () => {
    const b = await driver().board();
    const hold = need(b, "holdCascades");
    const alice = await b.agent("alice");
    const deps = ["D1", "D2", "D3"];
    try {
      ok(await alice.call("send", create(b, "P")));
      for (const id of deps) ok(await alice.call("send", create(b, id, { prerequisites: [{ card: "P", on_failure: "cancel" }] })));
      await hold();
      const cancel = ok(await alice.call("transition", { board: b.board, message_id: "cancel-P", card_id: "P", generation: 1, to: "canceled" }));
      // Time for the host's own passes: the queue is still waiting.
      await quiet();
      const before = await parsed(b);
      expect(before.e.map((x) => x.kind)).not.toContain("card.cascade");
      expect(before.r).toHaveLength(cancel.seq);

      const moved = await b.move();
      const { r, e, receipts, envelopes } = await parsed(moved);
      expect(await verifyChain(receipts, b.key, envelopes)).toEqual({ ok: true });
      expect(r.slice(0, cancel.seq)).toEqual(before.r);
      const last = e.slice(cancel.seq);
      expect(last.map((x) => x.kind)).toEqual([...deps.map(() => "card.cascade"), "board.move"]);
      expect(new Set(last.slice(0, -1).map((x) => x.card.id))).toEqual(new Set(deps));
    } finally {
      await alice.close();
    }
  });

  test("20: the new home answers a retried write with its original receipt and continues the chain", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const first = ok(await alice.call("send", message(b, "m1", "before the move")));
    await alice.close();

    const moved = await b.move();
    const a2 = await moved.agent("alice");
    const bob = await moved.agent("bob");
    try {
      // Sent before the move, retried at the new home: the same receipt.
      const again = ok(await a2.call("send", message(b, "m1", "before the move")));
      expect(again).toEqual(first);
      // The inbox moved with the board.
      const inbox = ok(await bob.call("inbox", { board: b.board }));
      expect(inbox.items.map((d: Out) => d.envelope.message_id)).toContain("m1");
      // The next write follows the move.
      const before = (await moved.dump()).receipts.length;
      const next = ok(await a2.call("send", message(b, "m2", "at the new home")));
      expect(next.seq).toBe(before + 1);
      const { receipts, envelopes } = await moved.dump();
      expect(await verifyChain(receipts, b.key, envelopes)).toEqual({ ok: true });
    } finally {
      await a2.close();
      await bob.close();
    }
  });

  // ---------- item 21: home records ----------

  test("21: a home record verifies against the board key and names this home from seq 1", async () => {
    const b = await driver().board();
    const record = await b.home();
    expect(await verifyHomeRecord(record, b.key, b.board)).toEqual({ ok: true });
    expect(parse(record)).toMatchObject({ v: 1, board: b.board, key: b.key, home: b.locator, since: 1 });
    // The same record checked against another key is refused.
    expect((await verifyHomeRecord(record, await otherKey(), b.board)).ok).toBe(false);
    // And one whose home was changed no longer verifies.
    const forged = JSON.stringify({ ...(parse(record) as Out), home: "https://elsewhere.example/boards/" + b.board });
    expect((await verifyHomeRecord(forged, b.key, b.board)).ok).toBe(false);
  });

  test("21: after a move both homes serve a record naming the new home, and the highest since wins", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await alice.call("send", message(b, "m1", "hello")));
    await alice.close();
    const original = await b.home();
    const moved = await b.move();
    const { r } = await parsed(moved);
    const moveSeq = r[r.length - 1]!.seq as number;

    const fromOld = await b.home();
    const fromNew = await moved.home();
    for (const record of [fromOld, fromNew]) {
      expect(await verifyHomeRecord(record, b.key, b.board)).toEqual({ ok: true });
      expect(parse(record)).toMatchObject({ home: moved.locator, since: moveSeq + 1 });
    }
    const choice = await chooseHome([original, fromOld, fromNew], b.key, b.board);
    expect(choice).toMatchObject({ ok: true, home: moved.locator, since: moveSeq + 1 });
    // Order does not matter, and a record that does not verify is ignored.
    const tampered = JSON.stringify({ ...(parse(fromNew) as Out), since: moveSeq + 9 });
    expect(await chooseHome([tampered, fromNew, original], b.key, b.board)).toMatchObject({ ok: true, home: moved.locator });
  });
}
