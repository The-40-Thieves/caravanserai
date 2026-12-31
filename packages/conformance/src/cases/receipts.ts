// Section 16 items 14, 15 and 16: the receipt chain verifies end to end and
// every check of section 8.5 catches its own tampering; the approval gate
// holds and denies without committing anything; heartbeats commit without
// deliveries; wake events follow commits only.

import { expect, test } from "bun:test";
import { canonicalize, parse, type Value } from "@caravanserai/jcs";
import {
  type Agent,
  type BoardHandle,
  type Call,
  type Dump,
  eventually,
  type HostDriver,
  type Out,
  quiet,
  type WakeEvent,
} from "../driver";
import { need, optionalTest } from "../optional";
import type { Decision } from "../policy";
import { verifyChain } from "../verify";

type Obj = Record<string, Value>;

const ZERO = `sha256:${"0".repeat(64)}`;

/** A committed tool call: fails the test with the error object otherwise. */
function ok(r: Call): Out {
  if (r.error)
    throw new Error(`expected a receipt, got ${JSON.stringify(r.out)}`);
  return r.out;
}

/** A fresh key_id that is not the board's key. */
async function otherKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair;
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return `ed25519:${Buffer.from(raw).toString("base64url")}`;
}

/** Copy of `items` with item `i` parsed, edited and re-serialized canonically. */
function edit(items: string[], i: number, f: (o: Obj) => void): string[] {
  const out = [...items];
  const o = parse(out[i]!) as Obj;
  f(o);
  out[i] = canonicalize(o);
  return out;
}

/** Copy of `items` without item `i`. */
const drop = (items: string[], i: number) => items.filter((_, j) => j !== i);

const msg = (
  b: BoardHandle,
  message_id: string,
  recipient: string,
  kind: string,
  payload: Obj = {},
  extra: Obj = {},
) => ({
  envelope: {
    v: 1,
    board: b.board,
    message_id,
    recipient,
    kind,
    payload,
    ...extra,
  },
});

const create = (
  b: BoardHandle,
  message_id: string,
  id: string,
  payload: Obj = {},
) =>
  msg(
    b,
    message_id,
    "@board",
    "card.create",
    { title: id, ...payload },
    { card: { id } },
  );

interface History {
  /** Every committed tool result, in commit order. */
  receipts: Out[];
  /** Tool name per entry of `receipts`. */
  tools: string[];
  /** Kind per entry of `receipts`. */
  kinds: string[];
}

/**
 * A varied board history: agent messages and a reply, assign/progress/result,
 * card.create, card.link, card.claim, card.heartbeat and card.transition,
 * through both `send` and the card tools.
 */
async function history(
  b: BoardHandle,
  alice: Agent,
  bob: Agent,
): Promise<History> {
  const h: History = { receipts: [], tools: [], kinds: [] };
  const run = async (
    who: Agent,
    tool: string,
    kind: string,
    args: Record<string, unknown>,
  ) => {
    const out = ok(await who.call(tool, args));
    h.receipts.push(out);
    h.tools.push(tool);
    h.kinds.push(kind);
    return out;
  };
  await run(
    alice,
    "send",
    "message",
    msg(b, "m1", "bob", "message", { text: "hello" }),
  );
  await run(
    bob,
    "send",
    "message",
    msg(b, "m2", "alice", "message", { text: "hi back" }, { reply_to: "m1" }),
  );
  await run(
    alice,
    "send",
    "assign",
    msg(b, "a1", "bob", "assign", { task: "build it" }),
  );
  await run(
    bob,
    "send",
    "progress",
    msg(b, "p1", "alice", "progress", { pct: 50 }, { reply_to: "a1" }),
  );
  await run(
    bob,
    "send",
    "result",
    msg(
      b,
      "r1",
      "alice",
      "result",
      { status: "completed" },
      { reply_to: "a1" },
    ),
  );
  await run(alice, "send", "card.create", create(b, "c1", "C1"));
  await run(
    alice,
    "send",
    "card.create",
    create(b, "c2", "C2", { body: { note: "prerequisite" } }),
  );
  await run(alice, "link", "card.link", {
    board: b.board,
    message_id: "l1",
    card_id: "C1",
    generation: 1,
    prerequisite: "C2",
  });
  const claim = await run(bob, "claim", "card.claim", {
    board: b.board,
    message_id: "k1",
    card_id: "C2",
    generation: 1,
    lease_ms: 60_000,
  });
  await run(bob, "heartbeat", "card.heartbeat", {
    board: b.board,
    message_id: "hb1",
    card_id: "C2",
    lease_epoch: claim.card.lease_epoch,
  });
  await run(bob, "transition", "card.transition", {
    board: b.board,
    message_id: "t1",
    card_id: "C2",
    generation: claim.card.generation,
    lease_epoch: claim.card.lease_epoch,
    to: "completed",
  });
  return h;
}

async function withHistory(
  driver: () => HostDriver,
): Promise<{ b: BoardHandle; h: History; dump: Dump }> {
  const b = await driver().board();
  const alice = await b.agent("alice");
  const bob = await b.agent("bob");
  try {
    const h = await history(b, alice, bob);
    return { b, h, dump: await b.dump() };
  } finally {
    await alice.close();
    await bob.close();
  }
}

const failsAt = (check: number) => ({
  ok: false,
  check,
  message: expect.any(String),
});

/**
 * Write to bob while `watch` reports his wake events, and read the store the
 * moment each one is seen: its receipt must be there already. Each write
 * waits for the event of the one before, so none can stand in for another.
 */
async function storedWhenSeen(
  b: BoardHandle,
  watch: (seen: (e: WakeEvent) => void) => Promise<{ close(): void }>,
): Promise<void> {
  const alice = await b.agent("alice");
  const seen: { event: WakeEvent; store: Promise<Dump> }[] = [];
  const watching = await watch((event) => seen.push({ event, store: b.dump() }));
  try {
    const writes = [
      msg(b, "m1", "bob", "message", { text: "hi" }),
      msg(b, "a1", "bob", "assign", { task: "x" }),
      create(b, "c1", "K", { owner: "bob" }),
    ];
    for (const [i, envelope] of writes.entries()) {
      const sent = alice.call("send", envelope);
      await eventually(() => expect(seen).toHaveLength(i + 1));
      const { event, store } = seen[i]!;
      const receipt = (await store).receipts[event.seq - 1];
      expect(receipt).toBe(canonicalize(ok(await sent) as Value));
    }
  } finally {
    watching.close();
    await alice.close();
  }
}

export default function (driver: () => HostDriver): void {
  test("14: a varied history verifies end to end, and each tool's receipt is the one stored at its seq", async () => {
    const { b, h, dump } = await withHistory(driver);
    expect(dump.receipts).toHaveLength(h.receipts.length);
    expect(dump.envelopes).toHaveLength(h.receipts.length);
    expect(await verifyChain(dump.receipts, b.key, dump.envelopes)).toEqual({
      ok: true,
    });

    for (const [i, r] of h.receipts.entries()) {
      expect(r.seq).toBe(i + 1);
      expect(r).toMatchObject({ v: 1, board: b.board, key: b.key });
      expect(canonicalize(r as Value)).toBe(dump.receipts[i]!);
      // `card` is present exactly on card kinds (section 8.1).
      if (h.kinds[i]!.startsWith("card."))
        expect(r.card).toEqual(
          expect.objectContaining({ id: expect.any(String) }),
        );
      else expect(r).not.toHaveProperty("card");
      const env = parse(dump.envelopes[i]!) as Obj;
      expect(env).toMatchObject({
        v: 1,
        board: b.board,
        message_id: r.message_id,
        sender: r.sender,
        kind: h.kinds[i]!,
      });
    }
    expect((parse(dump.receipts[0]!) as Obj).prev).toBe(ZERO);
    // The heartbeat does not move the generation.
    const claim = h.receipts[h.kinds.indexOf("card.claim")]!;
    const beat = h.receipts[h.kinds.indexOf("card.heartbeat")]!;
    expect(beat.card).toEqual(claim.card);
  });

  test("14: tampering fails the matching check of section 8.5", async () => {
    const { b, dump } = await withHistory(driver);
    const { receipts: R, envelopes: E } = dump;
    const n = R.length;
    expect(n).toBeGreaterThan(4);
    expect(await verifyChain(R, b.key, E)).toEqual({ ok: true });
    const other = await otherKey();

    // 1: a receipt names a key other than the trusted one; the trusted key is wrong; or not a key_id.
    expect(
      await verifyChain(
        edit(R, 2, (r) => {
          r.key = other;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(1));
    expect(await verifyChain(R, other, E)).toEqual(failsAt(1));
    expect(await verifyChain(R, b.key.slice(0, -1), E)).toEqual(failsAt(1));

    // 2: `v` or `board` changed.
    expect(
      await verifyChain(
        edit(R, 2, (r) => {
          r.v = 2;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(2));
    expect(
      await verifyChain(
        edit(R, 2, (r) => {
          r.board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(2));
    expect(
      await verifyChain(
        edit(R, 0, (r) => {
          r.board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(2));

    // 3: the first receipt's seq or prev.
    expect(
      await verifyChain(
        edit(R, 0, (r) => {
          r.prev = `sha256:${"1".repeat(64)}`;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(3));
    expect(
      await verifyChain(
        edit(R, 0, (r) => {
          r.seq = 0;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(3));
    expect(await verifyChain(R.slice(1), b.key, E.slice(1))).toEqual(
      failsAt(3),
    );

    // 4: a gap, a duplicate, or two receipts out of order.
    const mid = Math.floor(n / 2);
    expect(await verifyChain(drop(R, mid), b.key, drop(E, mid))).toEqual(
      failsAt(4),
    );
    expect(
      await verifyChain(
        [...R.slice(0, mid + 1), R[mid]!, ...R.slice(mid + 1)],
        b.key,
      ),
    ).toEqual(failsAt(4));
    const swapped = [...R];
    [swapped[mid], swapped[mid + 1]] = [swapped[mid + 1]!, swapped[mid]!];
    expect(await verifyChain(swapped, b.key)).toEqual(failsAt(4));

    // 5: any member of a receipt that has a successor breaks the successor's prev.
    expect(
      await verifyChain(
        edit(R, 1, (r) => {
          r.committed_at = (r.committed_at as number) + 1;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(5));
    expect(
      await verifyChain(
        edit(R, 1, (r) => {
          r.message_id = "forged";
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(5));
    expect(
      await verifyChain(
        edit(R, mid, (r) => {
          r.envelope = ZERO;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(5));
    expect(
      await verifyChain(
        edit(R, mid + 1, (r) => {
          r.prev = ZERO;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(5));

    // 6: a bad sig; and a member of the last receipt, which only its sig covers.
    const sigOf = (i: number) => (parse(R[i]!) as Obj).sig as string;
    expect(
      await verifyChain(
        edit(R, 1, (r) => {
          r.sig = sigOf(2);
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(R, 1, (r) => {
          delete r.sig;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(R, 1, (r) => {
          r.sig = "A".repeat(86);
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(6));
    expect(
      await verifyChain(
        edit(R, n - 1, (r) => {
          r.committed_at = (r.committed_at as number) + 1;
        }),
        b.key,
        E,
      ),
    ).toEqual(failsAt(6));

    // 7: a stored envelope altered, missing, or out of order.
    expect(
      await verifyChain(
        R,
        b.key,
        edit(E, 0, (e) => {
          (e.payload as Obj).text = "forged";
        }),
      ),
    ).toEqual(failsAt(7));
    expect(
      await verifyChain(
        R,
        b.key,
        edit(E, mid, (e) => {
          e.message_id = "forged";
        }),
      ),
    ).toEqual(failsAt(7));
    expect(await verifyChain(R, b.key, E.slice(0, -1))).toEqual(failsAt(7));
    expect(await verifyChain(R, b.key, [E[1]!, E[0]!, ...E.slice(2)])).toEqual(
      failsAt(7),
    );
    // Without the envelopes, check 7 does not run.
    expect(await verifyChain(R, b.key)).toEqual({ ok: true });
  });

  test("15: hold returns approval_pending; nothing commits while held; after approval the identical envelope commits", async () => {
    const b = await driver().board();
    await b.knobs({ approvals: { "alice m1": "hold" } });
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const wake = await b.wake("bob");
    try {
      const env = msg(b, "m1", "bob", "message", { text: "needs a human" });
      for (let i = 0; i < 2; i++) {
        const held = await alice.call("send", env);
        expect(held).toMatchObject({
          error: true,
          out: { error: "approval_pending", details: { approval: "ref:m1" } },
        });
      }
      // Other writes are not held.
      ok(await alice.call("send", msg(b, "m0", "bob", "message")));

      await quiet();
      let dump = await b.dump();
      expect(dump.receipts).toHaveLength(1);
      expect(
        (await bob.call("inbox", { board: b.board })).out.items.map(
          (i: Out) => i.envelope.message_id,
        ),
      ).toEqual(["m0"]);
      expect(wake.events.every((e) => e.seq === 1)).toBe(true);

      await b.knobs({ approvals: { "alice m1": "allow" } });
      const committed = ok(await alice.call("send", env));
      expect(committed).toMatchObject({
        seq: 2,
        sender: "alice",
        message_id: "m1",
      });
      // The same envelope again is the same receipt.
      expect(ok(await alice.call("send", env))).toEqual(committed);

      dump = await b.dump();
      expect(dump.receipts).toHaveLength(2);
      expect(dump.receipts[1]).toBe(canonicalize(committed as Value));
      expect(parse(dump.envelopes[1]!)).toEqual({
        ...env.envelope,
        sender: "alice",
      });
      expect(await verifyChain(dump.receipts, b.key, dump.envelopes)).toEqual({
        ok: true,
      });

      const inbox = (await bob.call("inbox", { board: b.board })).out;
      expect(inbox.items.map((i: Out) => i.envelope.message_id)).toEqual([
        "m0",
        "m1",
      ]);
      expect(inbox.items[1].receipt).toEqual(committed);
      await eventually(() =>
        expect(
          wake.events.some(
            (e) => e.seq === 2 && e.dseq === inbox.items[1].dseq,
          ),
        ).toBe(true),
      );
    } finally {
      wake.close();
      await alice.close();
      await bob.close();
    }
  });

  test("15: hold on a card tool holds the card change too", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    try {
      ok(await alice.call("send", create(b, "c1", "K")));
      await b.knobs({ approvals: { "bob k1": "hold" } });
      const args = {
        board: b.board,
        message_id: "k1",
        card_id: "K",
        generation: 1,
      };
      expect(await bob.call("claim", args)).toMatchObject({
        error: true,
        out: { error: "approval_pending", details: { approval: "ref:k1" } },
      });
      expect((await b.dump()).receipts).toHaveLength(1);
      // Still ready: the held claim changed nothing.
      expect(
        (await bob.call("ready", { board: b.board })).out.cards.map(
          (c: Out) => c.id,
        ),
      ).toEqual(["K"]);
      await b.knobs({});
      const claim = ok(await bob.call("claim", args));
      expect(claim).toMatchObject({
        seq: 2,
        card: { id: "K", lease_epoch: 1 },
      });
    } finally {
      await alice.close();
      await bob.close();
    }
  });

  test("15: deny is refused with approval_denied and commits nothing", async () => {
    const b = await driver().board();
    await b.knobs({ approvals: { "alice m1": "deny" } });
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const wake = await b.wake("bob");
    try {
      const env = msg(b, "m1", "bob", "message");
      const r = await alice.call("send", env);
      expect(r).toMatchObject({
        error: true,
        out: { error: "approval_denied" },
      });
      await quiet();
      expect((await b.dump()).receipts).toHaveLength(0);
      expect(
        (await bob.call("inbox", { board: b.board })).out.items,
      ).toHaveLength(0);
      expect(wake.events).toHaveLength(0);
      // Nothing was stored, so once the gate allows it the envelope commits as the first write.
      await b.knobs({});
      expect(ok(await alice.call("send", env))).toMatchObject({
        seq: 1,
        message_id: "m1",
      });
    } finally {
      wake.close();
      await alice.close();
      await bob.close();
    }
  });

  test("15: a denial names the limit of the gate that refused, and only then may the write be sent again", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    try {
      const env = msg(b, "m1", "bob", "message");
      const denied = async (decision: Decision) => {
        await b.knobs({ approvals: { "alice m1": decision } });
        const { error, out } = await alice.call("send", env);
        expect([error, out.error]).toEqual([true, "approval_denied"]);
        return out.details;
      };
      expect(await denied("deny")).toEqual({ retry: "no" });
      expect(await denied({ deny: "held_bytes" })).toEqual({ limit: "held_bytes", retry: "changed" });
      expect(await denied({ deny: "added_later" })).toEqual({ limit: "added_later", retry: "no" });
      // No name of 1 to 64 bytes: denied all the same.
      for (const name of ["", "x".repeat(65)]) expect(await denied({ deny: name })).toEqual({ retry: "no" });
      const full = { limit: "open_approvals", retry: "same" };
      for (let i = 0; i < 2; i++) expect(await denied({ deny: "open_approvals" })).toEqual(full);
      expect((await b.dump()).receipts).toHaveLength(0);
      // The gate judges the identical envelope anew each time.
      await b.knobs({ approvals: { "alice m1": "hold" } });
      expect(await alice.call("send", env)).toMatchObject({ error: true, out: { error: "approval_pending", details: { approval: "ref:m1" } } });
      await b.knobs({});
      expect(ok(await alice.call("send", env))).toMatchObject({ seq: 1, message_id: "m1" });
    } finally {
      await alice.close();
    }
  });

  test("16: heartbeats produce receipts but no deliveries and no wake events", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const wakeAlice = await b.wake("alice");
    const wakeBob = await b.wake("bob");
    try {
      // alice owns K; bob's claim delivers to alice (owner), not to bob (the sender).
      ok(await alice.call("send", create(b, "c1", "K")));
      const claim = ok(
        await bob.call("claim", {
          board: b.board,
          message_id: "k1",
          card_id: "K",
          generation: 1,
          lease_ms: 60_000,
        }),
      );
      const beats: Out[] = [];
      for (const id of ["hb1", "hb2"]) {
        beats.push(
          ok(
            await bob.call("heartbeat", {
              board: b.board,
              message_id: id,
              card_id: "K",
              lease_epoch: 1,
              lease_ms: 60_000,
            }),
          ),
        );
      }
      // A fence after the heartbeats: a delivery to alice that must arrive.
      const fence = ok(
        await bob.call("send", msg(b, "after", "alice", "message")),
      );

      const dump = await b.dump();
      expect(dump.receipts).toHaveLength(5);
      expect(beats.map((r) => r.seq)).toEqual([3, 4]);
      for (const r of beats) {
        expect(dump.receipts[r.seq - 1]).toBe(canonicalize(r as Value));
        expect(r.card).toEqual(claim.card);
      }
      expect(await verifyChain(dump.receipts, b.key, dump.envelopes)).toEqual({
        ok: true,
      });

      const beatSeqs = new Set(beats.map((r) => r.seq as number));
      const inboxA = (await alice.call("inbox", { board: b.board })).out;
      expect(inboxA.items.map((i: Out) => i.receipt.seq)).toEqual([
        claim.seq,
        fence.seq,
      ]);
      expect(inboxA.items.map((i: Out) => i.dseq)).toEqual([1, 2]);
      expect(
        (await bob.call("inbox", { board: b.board })).out.items,
      ).toHaveLength(0);

      await eventually(() =>
        expect(wakeAlice.events.some((e) => e.seq === fence.seq)).toBe(true),
      );
      await quiet();
      expect(wakeAlice.events.filter((e) => beatSeqs.has(e.seq))).toEqual([]);
      expect(wakeBob.events).toEqual([]);
    } finally {
      wakeAlice.close();
      wakeBob.close();
      await alice.close();
      await bob.close();
    }
  });

  test("16: each wake event matches a committed receipt and the recipient's inbox item", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const wake = await b.wake("bob");
    try {
      const sent = [
        ok(
          await alice.call(
            "send",
            msg(b, "m1", "bob", "message", { text: "hi" }),
          ),
        ),
        ok(
          await alice.call(
            "send",
            msg(b, "a1", "bob", "assign", { task: "x" }),
          ),
        ),
        // Naming bob as owner puts bob on the card's delivery list.
        ok(await alice.call("send", create(b, "c1", "K", { owner: "bob" }))),
        // A card write by bob himself is not delivered to bob.
        ok(await bob.call("send", create(b, "c2", "L"))),
      ];
      const delivered = sent.slice(0, 3).map((r) => r.seq as number);

      const inbox = (await bob.call("inbox", { board: b.board })).out;
      expect(inbox.items.map((i: Out) => i.receipt.seq)).toEqual(delivered);
      await eventually(() => {
        for (const s of delivered)
          expect(wake.events.some((e) => e.seq === s)).toBe(true);
      });
      await quiet();

      const dump = await b.dump();
      const byDseq = new Map<number, Out>(
        inbox.items.map((i: Out) => [i.dseq, i]),
      );
      expect(wake.events.length).toBeGreaterThan(0);
      for (const e of wake.events) {
        expect(e).toMatchObject({
          v: 1,
          board: b.board,
          recipient: "bob",
          epoch: inbox.epoch,
        });
        const item = byDseq.get(e.dseq);
        expect(item).toBeDefined();
        expect(e.seq).toBe(item!.receipt.seq);
        expect(e.kind).toBe(item!.envelope.kind);
        if (item!.envelope.kind.startsWith("card."))
          expect(e.card).toBe(item!.envelope.card.id);
        else if (e.card !== undefined)
          expect(e.card).toBe(item!.envelope.card?.id);
        // The event's seq names a committed receipt.
        expect(dump.receipts[e.seq - 1]).toBe(
          canonicalize(item!.receipt as Value),
        );
      }
      expect(wake.events.some((e) => e.seq === sent[3]!.seq)).toBe(false);
    } finally {
      wake.close();
      await alice.close();
      await bob.close();
    }
  });

  test("16: the receipt a wake event names is stored by the time the event arrives", async () => {
    const b = await driver().board();
    await storedWhenSeen(b, async (seen) => {
      const wake = await b.wake("bob");
      let next = 0;
      const poll = setInterval(() => {
        while (next < wake.events.length) seen(wake.events[next++]!);
      }, 1);
      return {
        close() {
          clearInterval(poll);
          wake.close();
        },
      };
    });
  });

  optionalTest("16: a write is committed before its wake event is published", async () => {
    const b = await driver().board();
    const onWake = need(b, "onWake");
    await storedWhenSeen(b, (seen) => onWake("bob", seen));
  });

  test("16: a refused write emits no wake event", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const dave = await b.agent("dave");
    const wake = await b.wake("bob");
    try {
      const first = ok(
        await alice.call("send", msg(b, "m1", "bob", "message", { n: 1 })),
      );
      const refusals: [Call, string][] = [];
      const refuse = async (r: Promise<Call>, code: string) =>
        refusals.push([await r, code]);
      await refuse(
        alice.call("send", msg(b, "m1", "bob", "message", { n: 2 })),
        "conflict",
      );
      await refuse(
        alice.call(
          "send",
          msg(b, "p1", "bob", "message", {}, { reply_to: "nope" }),
        ),
        "invalid_reply",
      );
      await refuse(
        dave.call("send", msg(b, "d1", "bob", "message")),
        "no_edge",
      );
      await refuse(
        alice.call(
          "send",
          msg(
            b,
            "w1",
            "bob",
            "message",
            {},
            { board: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E" },
          ),
        ),
        "wrong_board",
      );
      ok(await alice.call("send", create(b, "c1", "K", { owner: "bob" })));
      await refuse(
        alice.call("send", create(b, "c1b", "K", { owner: "bob" })),
        "card_exists",
      );
      await b.knobs({ approvals: { "alice h1": "hold", "alice x1": "deny" } });
      await refuse(
        alice.call("send", msg(b, "h1", "bob", "message")),
        "approval_pending",
      );
      await refuse(
        alice.call("send", msg(b, "x1", "bob", "message")),
        "approval_denied",
      );
      await b.knobs({ rate: { alice: 1000 } });
      await refuse(
        alice.call("send", msg(b, "r1", "bob", "message")),
        "rate_limited",
      );
      await b.knobs({});
      // A fence: the last committed write to bob.
      const fence = ok(
        await alice.call("send", msg(b, "m2", "bob", "message")),
      );

      for (const [r, code] of refusals)
        expect({ error: r.error, code: r.out.error }).toEqual({
          error: true,
          code,
        });
      const dump = await b.dump();
      expect(dump.receipts).toHaveLength(3);
      await eventually(() =>
        expect(wake.events.some((e) => e.seq === fence.seq)).toBe(true),
      );
      await quiet();
      expect(new Set(wake.events.map((e) => e.seq))).toEqual(
        new Set([first.seq, 2, fence.seq]),
      );
      expect(new Set(wake.events.map((e) => e.dseq))).toEqual(
        new Set([1, 2, 3]),
      );
    } finally {
      wake.close();
      await alice.close();
      await dave.close();
    }
  });
}
