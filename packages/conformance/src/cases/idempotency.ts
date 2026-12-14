// Section 16 items 4 to 6: the duplicate check (spec/v1.md section 7 step 4).
// `(sender, message_id)` names one stored envelope forever: different bytes
// are `conflict`, the same bytes return the stored receipt byte for byte, and
// because the check runs before admission and the edge check, a retry after
// a revoke or under a rate limit still gets its original receipt.

import { canonicalize, type Value } from "@caravanserai/jcs";
import { expect, test } from "bun:test";
import type { Agent, BoardHandle, Call, HostDriver, Out } from "../driver";
import { eventually, quiet } from "../driver";
import { H } from "../verify";

const canon = (x: Out) => canonicalize(x as Value);

/** A message from alice to bob. */
const message = (b: BoardHandle, message_id: string, payload: Out = { text: "hi" }) => ({
  v: 1,
  board: b.board,
  message_id,
  recipient: "bob",
  kind: "message",
  payload,
});

/** A `card.create` envelope for card `id`. */
const create = (b: BoardHandle, id: string) => ({
  v: 1,
  board: b.board,
  message_id: `create-${id}`,
  recipient: "@board",
  kind: "card.create",
  card: { id },
  payload: { title: id },
});

function ok(r: Call): Out {
  expect(r.error, JSON.stringify(r.out)).toBe(false);
  return r.out;
}

/** Assert `retry` is the receipt `first`, byte for byte, and the one the board stored. */
async function sameReceipt(b: BoardHandle, first: Out, retry: Call): Promise<void> {
  expect(retry.error, JSON.stringify(retry.out)).toBe(false);
  expect(retry.out).toEqual(first);
  expect(canon(retry.out)).toBe(canon(first));
  const { receipts } = await b.dump();
  expect(receipts[(first.seq as number) - 1]).toBe(canon(first));
}

async function inboxCount(agent: Agent, b: BoardHandle): Promise<number> {
  return ok(await agent.call("inbox", { board: b.board, limit: 200 })).items.length;
}

export default function (driver: () => HostDriver): void {
  test("4: same message_id with a different payload is conflict, details.stored is the stored envelope's hash", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const first = ok(await alice.call("send", { envelope: message(b, "m1", { text: "a" }) }));
    const before = (await b.dump()).receipts.length;

    const r = await alice.call("send", { envelope: message(b, "m1", { text: "b" }) });
    expect(r).toMatchObject({ error: true, out: { error: "conflict" } });
    expect(r.out.details.stored).toBe(first.envelope);
    expect(r.out.details.stored).toBe(await H({ ...message(b, "m1", { text: "a" }), sender: "alice" }));

    expect((await b.dump()).receipts.length).toBe(before);
    expect(await inboxCount(bob, b)).toBe(1);
    await alice.close();
    await bob.close();
  });

  test("4: same message_id to a different recipient is conflict, before the edge check", async () => {
    const b = await driver().board();
    await b.knobs({ allow: [["alice", "carol", "message"]] });
    const alice = await b.agent("alice");
    const carol = await b.agent("carol");
    const first = ok(await alice.call("send", { envelope: message(b, "m1") }));

    // carol is reachable for `message`, so only the duplicate check can refuse.
    const r = await alice.call("send", { envelope: { ...message(b, "m1"), recipient: "carol" } });
    expect(r).toMatchObject({ error: true, out: { error: "conflict", details: { stored: first.envelope } } });
    expect(await inboxCount(carol, b)).toBe(0);

    // dave has no edge at all: still conflict, because step 4 runs before step 6.
    const d = await alice.call("send", { envelope: { ...message(b, "m1"), recipient: "dave" } });
    expect(d).toMatchObject({ error: true, out: { error: "conflict", details: { stored: first.envelope } } });
    expect((await b.dump()).receipts.length).toBe(1);
    await alice.close();
    await carol.close();
  });

  test("4: message_id is scoped to the sender: bob reusing alice's message_id is a new envelope", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const a = ok(await alice.call("send", { envelope: message(b, "same") }));
    const r = ok(await bob.call("send", { envelope: { ...message(b, "same"), recipient: "alice" } }));
    expect(r.sender).toBe("bob");
    expect(r.seq).toBe(a.seq + 1);
    expect((await b.dump()).receipts.length).toBe(2);
    await alice.close();
    await bob.close();
  });

  test("4: claim retried with the same message_id but a different generation or lease_ms is conflict", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const created = ok(await alice.call("send", { envelope: create(b, "A") }));
    const generation = created.card.generation as number;
    const claim = ok(await bob.call("claim", { board: b.board, message_id: "k1", card_id: "A", generation, lease_ms: 60_000 }));
    const before = (await b.dump()).receipts.length;

    // Different lease_ms, lease_ms absent (payload `{}`), and the card's new
    // generation (which would otherwise reach the card rules).
    const variants = [
      { generation, lease_ms: 30_000 },
      { generation },
      { generation: claim.card.generation, lease_ms: 60_000 },
    ];
    for (const v of variants) {
      const r = await bob.call("claim", { board: b.board, message_id: "k1", card_id: "A", ...v });
      expect(r, JSON.stringify(v)).toMatchObject({ error: true, out: { error: "conflict", details: { stored: claim.envelope } } });
    }
    expect((await b.dump()).receipts.length).toBe(before);
    await alice.close();
    await bob.close();
  });

  test("5: the same envelope twice returns the first receipt byte for byte, with no second receipt or delivery", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const env = message(b, "m1", { text: "hi", n: 1 });
    const first = ok(await alice.call("send", { envelope: env }));
    expect(first).toMatchObject({ seq: 1, sender: "alice", message_id: "m1" });
    const before = await b.dump();
    expect(before.receipts).toEqual([canon(first)]);

    await sameReceipt(b, first, await alice.call("send", { envelope: env }));
    // Member order is not part of the bytes: canonical form is.
    const reordered = { payload: { n: 1, text: "hi" }, kind: "message", recipient: "bob", message_id: "m1", board: b.board, v: 1 };
    await sameReceipt(b, first, await alice.call("send", { envelope: reordered }));
    // `sender` filled in by the client is the same stored envelope.
    await sameReceipt(b, first, await alice.call("send", { envelope: { ...env, sender: "alice" } }));

    const after = await b.dump();
    expect(after.receipts).toEqual(before.receipts);
    expect(after.envelopes).toEqual(before.envelopes);
    expect(await inboxCount(bob, b)).toBe(1);
    await alice.close();
    await bob.close();
  });

  test("5: a duplicate emits no second wake event", async () => {
    const b = await driver().board();
    const wake = await b.wake("bob");
    const alice = await b.agent("alice");
    const env = message(b, "m1");
    const first = ok(await alice.call("send", { envelope: env }));
    await eventually(() => expect(wake.events).toHaveLength(1));
    await sameReceipt(b, first, await alice.call("send", { envelope: env }));
    await quiet();
    expect(wake.events).toHaveLength(1);
    expect(wake.events[0]).toMatchObject({ recipient: "bob", dseq: 1, seq: first.seq });
    wake.close();
    await alice.close();
  });

  test("5: link, claim, heartbeat and transition retried through send with the envelope each builds return the same receipt", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const board = b.board;
    ok(await alice.call("send", { envelope: create(b, "A") }));
    ok(await alice.call("send", { envelope: create(b, "B") }));

    const link = ok(await alice.call("link", { board, message_id: "l1", card_id: "A", generation: 1, prerequisite: "B" }));
    const claim = ok(await bob.call("claim", { board, message_id: "k1", card_id: "B", generation: 1, lease_ms: 60_000 }));
    const epoch = claim.card.lease_epoch as number;
    const beat = ok(await bob.call("heartbeat", { board, message_id: "h1", card_id: "B", lease_epoch: epoch }));
    const generation = beat.card.generation as number;
    const done = ok(
      await bob.call("transition", { board, message_id: "t1", card_id: "B", generation, lease_epoch: epoch, to: "completed" }),
    );
    const before = await b.dump();

    // Section 11 "Envelopes built by tools". Every retry comes after B is
    // completed, so only the duplicate check can answer with a receipt.
    const built = (message_id: string, kind: string, card: Out, payload: Out) => ({
      v: 1,
      board,
      message_id,
      recipient: "@board",
      kind,
      card,
      payload,
    });
    await sameReceipt(b, link, await alice.call("send", { envelope: built("l1", "card.link", { id: "A", generation: 1 }, { prerequisite: "B" }) }));
    await sameReceipt(
      b,
      claim,
      await bob.call("send", { envelope: built("k1", "card.claim", { id: "B", generation: 1 }, { lease_ms: 60_000 }) }),
    );
    await sameReceipt(b, beat, await bob.call("send", { envelope: built("h1", "card.heartbeat", { id: "B", lease_epoch: epoch }, {}) }));
    await sameReceipt(
      b,
      done,
      await bob.call("send", {
        envelope: built("t1", "card.transition", { id: "B", generation, lease_epoch: epoch }, { to: "completed" }),
      }),
    );
    // And the tools themselves, retried with the same inputs.
    await sameReceipt(b, claim, await bob.call("claim", { board, message_id: "k1", card_id: "B", generation: 1, lease_ms: 60_000 }));
    await sameReceipt(b, beat, await bob.call("heartbeat", { board, message_id: "h1", card_id: "B", lease_epoch: epoch }));

    const after = await b.dump();
    expect(after.receipts).toEqual(before.receipts);
    await alice.close();
    await bob.close();
  });

  test("5: an envelope sent through send first is the same as the tool call with matching inputs", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await alice.call("send", { envelope: create(b, "A") }));
    const env = { v: 1, board: b.board, message_id: "k1", recipient: "@board", kind: "card.claim", card: { id: "A", generation: 1 }, payload: {} };
    const sent = ok(await bob.call("send", { envelope: env }));
    await sameReceipt(b, sent, await bob.call("claim", { board: b.board, message_id: "k1", card_id: "A", generation: 1 }));
    await alice.close();
    await bob.close();
  });

  test("6: after the edge is revoked, the same envelope returns the original receipt; a new message_id is no_edge", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const env = message(b, "m1");
    const first = ok(await alice.call("send", { envelope: env }));

    await b.knobs({ deny: [["alice", "bob", "message"]] });
    await sameReceipt(b, first, await alice.call("send", { envelope: env }));
    expect(await alice.call("send", { envelope: message(b, "m2") })).toMatchObject({ error: true, out: { error: "no_edge" } });
    // Different bytes under the revoke are still conflict: step 4 before step 6.
    expect(await alice.call("send", { envelope: message(b, "m1", { text: "other" }) })).toMatchObject({
      error: true,
      out: { error: "conflict", details: { stored: first.envelope } },
    });

    expect((await b.dump()).receipts).toEqual([canon(first)]);
    expect(await inboxCount(bob, b)).toBe(1);
    await alice.close();
    await bob.close();
  });

  test("6: after card.claim is revoked, a retried claim returns the original receipt; a new claim is no_edge", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await alice.call("send", { envelope: create(b, "A") }));
    ok(await alice.call("send", { envelope: create(b, "B") }));
    const claim = ok(await bob.call("claim", { board: b.board, message_id: "k1", card_id: "A", generation: 1 }));
    const before = (await b.dump()).receipts.length;

    await b.knobs({ deny: [["bob", "@board", "card.claim"]] });
    await sameReceipt(b, claim, await bob.call("claim", { board: b.board, message_id: "k1", card_id: "A", generation: 1 }));
    expect(await bob.call("claim", { board: b.board, message_id: "k2", card_id: "B", generation: 1 })).toMatchObject({
      error: true,
      out: { error: "no_edge" },
    });
    expect((await b.dump()).receipts.length).toBe(before);
    await alice.close();
    await bob.close();
  });

  test("6: while rate limited, the same envelope returns the original receipt; a new message_id is rate_limited", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const env = message(b, "m1");
    const first = ok(await alice.call("send", { envelope: env }));

    await b.knobs({ rate: { alice: 5000 } });
    await sameReceipt(b, first, await alice.call("send", { envelope: env }));
    const limited = await alice.call("send", { envelope: message(b, "m2") });
    expect(limited).toMatchObject({ error: true, out: { error: "rate_limited", details: { retry_after_ms: 5000 } } });
    // Different bytes while rate limited are conflict: step 4 before step 5.
    expect(await alice.call("send", { envelope: message(b, "m1", { text: "other" }) })).toMatchObject({
      error: true,
      out: { error: "conflict", details: { stored: first.envelope } },
    });

    expect((await b.dump()).receipts).toEqual([canon(first)]);
    expect(await inboxCount(bob, b)).toBe(1);

    // Lifting the limit lets the refused envelope commit as new.
    await b.knobs({});
    expect(ok(await alice.call("send", { envelope: message(b, "m2") })).seq).toBe(2);
    await alice.close();
    await bob.close();
  });
}
