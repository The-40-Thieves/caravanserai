// Section 16 items 9, 10, 11, 13, 23, 24 and 26: prerequisite refusals, generation
// and lease epoch checks, readiness, blocked cards and cascade order, the
// reviewer rules, get_card, `details.retry` and list_cards. Lease expiry
// (item 12) is cases/leases.ts.

import { expect, test } from "bun:test";
import type { Agent, BoardHandle, Call, HostDriver, Out } from "../driver";
import { eventually, quiet } from "../driver";

type Prereq = { card: string; on_failure: "block" | "cancel" };

/** Send a `card.create` for `id`, owned by the sender unless `extra.owner` says otherwise. */
function create(b: BoardHandle, a: Agent, id: string, extra: Record<string, unknown> = {}): Promise<Call> {
  return a.call("send", {
    envelope: { v: 1, board: b.board, message_id: `create-${id}`, recipient: "@board", kind: "card.create", card: { id }, payload: { title: id, ...extra } },
  });
}

/** Expect a committed write and return its receipt. */
function ok(c: Call): Out {
  expect(c.error).toBe(false);
  return c.out;
}

/** Expect a refusal with `code` (and, if given, matching details). */
function refused(c: Call, code: string, details?: Record<string, unknown>): Out {
  expect(c.error).toBe(true);
  expect(c.out.error).toBe(code);
  if (details) expect(c.out.details).toMatchObject(details);
  return c.out;
}

async function readyIds(b: BoardHandle, a: Agent): Promise<string[]> {
  return ok(await a.call("ready", { board: b.board })).cards.map((c: Out) => c.id);
}

/** Claim then move to `to` as the holder; returns the last receipt. */
async function claimAnd(b: BoardHandle, a: Agent, id: string, generation: number, to: string, tag = id): Promise<Out> {
  const c = ok(await a.call("claim", { board: b.board, message_id: `claim-${tag}`, card_id: id, generation }));
  return ok(
    await a.call("transition", {
      board: b.board,
      message_id: `to-${to}-${tag}`,
      card_id: id,
      generation: c.card.generation,
      lease_epoch: c.card.lease_epoch,
      to,
    }),
  );
}

const parsed = async (b: BoardHandle) => {
  const d = await b.dump();
  return { receipts: d.receipts.map((r) => JSON.parse(r) as Out), envelopes: d.envelopes.map((e) => JSON.parse(e) as Out) };
};

export default function (driver: () => HostDriver): void {
  // ---------- item 9: prerequisite refusals ----------

  test("9: link closing a cycle is refused, self link included, with the cycle's path", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await create(b, alice, "P"));
    ok(await create(b, alice, "Q", { prerequisites: [{ card: "P", on_failure: "block" }] }));

    // Q waits on P; P waiting on Q closes P -> Q -> P.
    const two = refused(await alice.call("link", { board: b.board, message_id: "l-pq", card_id: "P", generation: 1, prerequisite: "Q" }), "cycle");
    expect(Array.isArray(two.details?.path)).toBe(true);
    expect(two.details.path).toEqual(expect.arrayContaining(["P", "Q"]));

    // A card waiting on itself.
    const self = refused(await alice.call("link", { board: b.board, message_id: "l-pp", card_id: "P", generation: 1, prerequisite: "P" }), "cycle");
    expect(self.details.path).toEqual(expect.arrayContaining(["P"]));

    // Refusals change nothing: P is still at generation 1 and still ready.
    expect(await readyIds(b, alice)).toEqual(["P"]);
    await alice.close();
  });

  test("9: a longer cycle (A <- B <- C, then A on C) is refused with every card on the path", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await create(b, alice, "A"));
    ok(await create(b, alice, "B", { prerequisites: [{ card: "A", on_failure: "block" }] }));
    ok(await create(b, alice, "C", { prerequisites: [{ card: "B", on_failure: "block" }] }));
    const out = refused(await alice.call("link", { board: b.board, message_id: "l-ac", card_id: "A", generation: 1, prerequisite: "C" }), "cycle");
    expect(out.details.path).toEqual(expect.arrayContaining(["A", "B", "C"]));
    // A link that closes no cycle still works on the same card.
    ok(await create(b, alice, "D"));
    ok(await alice.call("link", { board: b.board, message_id: "l-ad", card_id: "A", generation: 1, prerequisite: "D" }));
    await alice.close();
  });

  test("9: an unknown prerequisite is undeclared_prerequisite, on create and on link", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    refused(await create(b, alice, "Q", { prerequisites: [{ card: "nope", on_failure: "block" }] }), "undeclared_prerequisite", { card: "nope" });
    ok(await create(b, alice, "P"));
    refused(await alice.call("link", { board: b.board, message_id: "l1", card_id: "P", generation: 1, prerequisite: "nope" }), "undeclared_prerequisite", {
      card: "nope",
    });
    await alice.close();
  });

  test("9: a failed, canceled or rejected prerequisite is prerequisite_failed, on create and on link", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "F"));
    ok(await create(b, alice, "X"));
    ok(await create(b, alice, "R"));
    ok(await create(b, alice, "T"));
    await claimAnd(b, bob, "F", 1, "failed");
    ok(await alice.call("transition", { board: b.board, message_id: "cancel-X", card_id: "X", generation: 1, to: "canceled" }));
    ok(await alice.call("transition", { board: b.board, message_id: "reject-R", card_id: "R", generation: 1, to: "rejected" }));

    for (const p of ["F", "X", "R"]) {
      refused(await create(b, alice, `on-${p}`, { prerequisites: [{ card: p, on_failure: "block" }] }), "prerequisite_failed", { card: p });
      refused(
        await alice.call("link", { board: b.board, message_id: `l-${p}`, card_id: "T", generation: 1, prerequisite: p }),
        "prerequisite_failed",
        { card: p },
      );
    }
    await alice.close();
    await bob.close();
  });

  test("9: a prerequisite named twice is duplicate_prerequisite, on create and on link", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    ok(await create(b, alice, "P"));
    refused(await create(b, alice, "Q", { prerequisites: [{ card: "P", on_failure: "block" }, { card: "P", on_failure: "cancel" }] }), "duplicate_prerequisite", { card: "P" });
    ok(await create(b, alice, "Q", { prerequisites: [{ card: "P", on_failure: "block" }] }));
    refused(
      await alice.call("link", { board: b.board, message_id: "l1", card_id: "Q", generation: 1, prerequisite: "P", on_failure: "cancel" }),
      "duplicate_prerequisite",
      { card: "P" },
    );
    await alice.close();
  });

  // ---------- item 10: generation and lease epoch ----------

  test("10: a stale generation is refused on claim, transition and link, with the current generation", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "A"));
    ok(await create(b, alice, "P"));
    refused(await bob.call("claim", { board: b.board, message_id: "c0", card_id: "A", generation: 2 }), "stale_generation", { current: 1 });
    refused(await alice.call("link", { board: b.board, message_id: "l0", card_id: "A", generation: 3, prerequisite: "P" }), "stale_generation", {
      current: 1,
    });
    refused(await alice.call("transition", { board: b.board, message_id: "t0", card_id: "A", generation: 5, to: "rejected" }), "stale_generation", {
      current: 1,
    });

    const claim = ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "A", generation: 1 }));
    expect(claim.card).toMatchObject({ id: "A", generation: 2, lease_epoch: 1 });
    // The pre-claim generation is stale now, even for the holder.
    refused(
      await bob.call("transition", { board: b.board, message_id: "t1", card_id: "A", generation: 1, lease_epoch: 1, to: "completed" }),
      "stale_generation",
      { current: 2 },
    );
    // A heartbeat does not bump the generation.
    const hb = ok(await bob.call("heartbeat", { board: b.board, message_id: "h1", card_id: "A", lease_epoch: 1 }));
    expect(hb.card).toMatchObject({ id: "A", generation: 2, lease_epoch: 1 });
    ok(await bob.call("transition", { board: b.board, message_id: "t2", card_id: "A", generation: 2, lease_epoch: 1, to: "completed" }));
    await alice.close();
    await bob.close();
  });

  test("10: a stale lease epoch from the holder is refused on heartbeat and transition", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "A"));
    ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "A", generation: 1 }));
    refused(await bob.call("heartbeat", { board: b.board, message_id: "h0", card_id: "A", lease_epoch: 0 }), "stale_lease", { current: 1 });
    refused(
      await bob.call("transition", { board: b.board, message_id: "t0", card_id: "A", generation: 2, lease_epoch: 7, to: "completed" }),
      "stale_lease",
      { current: 1 },
    );
    await alice.close();
    await bob.close();
  });

  test("10: after a release and reclaim by the same agent, writes under the old epoch fail", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "A"));
    const first = ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "A", generation: 1 }));
    // Release: working -> submitted by the holder clears the lease; the card is ready again.
    const rel = ok(
      await bob.call("transition", { board: b.board, message_id: "rel", card_id: "A", generation: first.card.generation, lease_epoch: 1, to: "submitted" }),
    );
    expect(await readyIds(b, bob)).toEqual(["A"]);
    const second = ok(await bob.call("claim", { board: b.board, message_id: "c2", card_id: "A", generation: rel.card.generation }));
    expect(second.card.lease_epoch).toBe(2);

    refused(await bob.call("heartbeat", { board: b.board, message_id: "h-old", card_id: "A", lease_epoch: 1 }), "stale_lease", { current: 2 });
    refused(
      await bob.call("transition", {
        board: b.board,
        message_id: "t-old",
        card_id: "A",
        generation: second.card.generation,
        lease_epoch: 1,
        to: "completed",
      }),
      "stale_lease",
      { current: 2 },
    );
    ok(await bob.call("heartbeat", { board: b.board, message_id: "h-new", card_id: "A", lease_epoch: 2 }));
    await alice.close();
    await bob.close();
  });

  test("10: after another agent reclaims, the old holder's writes fail and the new holder's succeed", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    ok(await create(b, alice, "A"));
    const first = ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "A", generation: 1 }));
    const rel = ok(
      await bob.call("transition", { board: b.board, message_id: "rel", card_id: "A", generation: first.card.generation, lease_epoch: 1, to: "submitted" }),
    );
    const taken = ok(await carol.call("claim", { board: b.board, message_id: "c2", card_id: "A", generation: rel.card.generation }));
    expect(taken.card.lease_epoch).toBe(2);
    const g = taken.card.generation;

    refused(await bob.call("heartbeat", { board: b.board, message_id: "h-old", card_id: "A", lease_epoch: 1 }), "not_holder");
    refused(
      await bob.call("transition", { board: b.board, message_id: "t-old", card_id: "A", generation: g, lease_epoch: 1, to: "completed" }),
      "role_denied",
    );
    refused(await bob.call("claim", { board: b.board, message_id: "c3", card_id: "A", generation: g }), "not_ready");
    ok(await carol.call("transition", { board: b.board, message_id: "done", card_id: "A", generation: g, lease_epoch: 2, to: "completed" }));
    await alice.close();
    await bob.close();
    await carol.close();
  });

  // ---------- item 11: readiness, blocked and cascade ----------

  test("11: a card is ready only once every prerequisite is completed", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "P1"));
    ok(await create(b, alice, "P2"));
    ok(await create(b, alice, "D", { prerequisites: [{ card: "P1", on_failure: "block" }, { card: "P2", on_failure: "cancel" }] }));

    const ready = ok(await bob.call("ready", { board: b.board }));
    expect(ready.cards.map((c: Out) => c.id)).toEqual(["P1", "P2"]);
    expect(ready.cards[0]).toMatchObject({ id: "P1", generation: 1, title: "P1", owner: "alice" });
    refused(await bob.call("claim", { board: b.board, message_id: "cd0", card_id: "D", generation: 1 }), "not_ready");

    // P1 completed, P2 only working: still not ready.
    await claimAnd(b, bob, "P1", 1, "completed");
    const p2 = ok(await bob.call("claim", { board: b.board, message_id: "claim-P2", card_id: "P2", generation: 1 }));
    expect(await readyIds(b, bob)).toEqual([]);
    const early = { board: b.board, message_id: "cd1", card_id: "D", generation: 1 };
    refused(await bob.call("claim", early), "not_ready", { retry: "changed" });

    // P2 completed: D is ready, at its unchanged generation. So the board has
    // changed, and the claim it refused passes with identical bytes (section 10).
    ok(
      await bob.call("transition", {
        board: b.board,
        message_id: "done-P2",
        card_id: "P2",
        generation: p2.card.generation,
        lease_epoch: 1,
        to: "completed",
      }),
    );
    expect(ok(await bob.call("ready", { board: b.board })).cards).toEqual([{ id: "D", generation: 1, title: "D", owner: "alice" }]);
    ok(await bob.call("claim", early));
    await alice.close();
    await bob.close();
  });

  test("11: a block dependent of a failed card stays submitted and blocked, with no cascade, until its owner cancels it", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "P"));
    ok(await create(b, alice, "D", { prerequisites: [{ card: "P", on_failure: "block" }] }));
    // A link that does not say is a block; a create has to say.
    const unsaid: Record<string, unknown> = { prerequisites: [{ card: "P" }] };
    refused(await create(b, alice, "E", unsaid), "bad_envelope");
    ok(await create(b, alice, "E"));
    ok(await alice.call("link", { board: b.board, message_id: "l-ep", card_id: "E", generation: 1, prerequisite: "P" }));
    await claimAnd(b, bob, "P", 1, "failed");
    await quiet();

    const { envelopes } = await parsed(b);
    expect(envelopes.filter((e) => e.kind === "card.cascade")).toEqual([]);
    expect(await readyIds(b, bob)).toEqual([]);
    refused(await bob.call("claim", { board: b.board, message_id: "cd", card_id: "D", generation: 1 }), "not_ready");
    // Still submitted and not terminal: its owner can cancel or reject it at generation 1.
    ok(await alice.call("transition", { board: b.board, message_id: "cancel-D", card_id: "D", generation: 1, to: "canceled" }));
    ok(await alice.call("transition", { board: b.board, message_id: "reject-E", card_id: "E", generation: 2, to: "rejected" }));
    await alice.close();
    await bob.close();
  });

  test("11: a failed card cascades to cancel dependents first in, first out, each card's dependents queued in card_id byte order", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const cancel = (card: string): Prereq => ({ card, on_failure: "cancel" });
    ok(await create(b, alice, "root"));
    // Created out of order so the order cannot come from creation.
    ok(await create(b, alice, "c2", { prerequisites: [cancel("root")] }));
    ok(await create(b, alice, "c1", { prerequisites: [cancel("root")] }));
    ok(await create(b, alice, "a1", { prerequisites: [cancel("c2")] }));
    ok(await create(b, alice, "z9", { prerequisites: [cancel("c1")] }));
    ok(await create(b, alice, "blk", { prerequisites: [{ card: "root", on_failure: "block" }] }));
    // Section 6.6: root queues c1, c2 (byte order); canceling c1 queues z9 at the
    // back, then c2 queues a1. So z9 comes before a1 although a1 < z9 as bytes.
    const order = ["c1", "c2", "z9", "a1"];
    const cause: Record<string, string> = { c1: "root", c2: "root", z9: "c1", a1: "c2" };

    const failed = await claimAnd(b, bob, "root", 1, "failed");
    const cascades = await eventually(async () => {
      const { receipts, envelopes } = await parsed(b);
      const idx = envelopes.map((e, i) => [e, i] as const).filter(([e]) => e.kind === "card.cascade");
      expect(idx.length).toBe(order.length);
      return idx.map(([e, i]) => ({ envelope: e, receipt: receipts[i] as Out }));
    });
    // Seq order is the specified order, and every cascade follows the failing write.
    expect(cascades.map((c) => c.envelope.card.id)).toEqual(order);
    const seqs = cascades.map((c) => c.receipt.seq as number);
    expect(seqs[0]).toBeGreaterThan(failed.seq);
    for (let i = 1; i < seqs.length; i++) expect(seqs[i]).toBeGreaterThan(seqs[i - 1] as number);
    for (const { envelope, receipt } of cascades) {
      const id = envelope.card.id;
      expect(envelope).toMatchObject({ v: 1, board: b.board, sender: "@board", recipient: "@board", kind: "card.cascade" });
      expect(envelope.card).toEqual({ id });
      expect(envelope.payload).toEqual({ cause: cause[id], reason: "prerequisite_failed" });
      expect(envelope.message_id.startsWith("board.cascade.")).toBe(true);
      expect(receipt).toMatchObject({ sender: "@board", message_id: envelope.message_id, card: { id, generation: 2, lease_epoch: 0 } });
    }

    // The owner sees each cascade in its inbox, in the same order.
    const inbox = ok(await alice.call("inbox", { board: b.board, limit: 200 }));
    const seen = inbox.items.filter((it: Out) => it.envelope.kind === "card.cascade");
    expect(seen.map((it: Out) => it.envelope.card.id)).toEqual(order);
    expect(seen.map((it: Out) => it.receipt.seq)).toEqual(seqs);

    // Every cascaded card is canceled (terminal), and the block dependent is still submitted but blocked.
    for (const id of order) refused(await bob.call("claim", { board: b.board, message_id: `again-${id}`, card_id: id, generation: 2 }), "illegal_transition");
    expect(await readyIds(b, bob)).toEqual([]);
    refused(await bob.call("claim", { board: b.board, message_id: "c-blk", card_id: "blk", generation: 1 }), "not_ready");
    ok(await alice.call("transition", { board: b.board, message_id: "cancel-blk", card_id: "blk", generation: 1, to: "canceled" }));
    await alice.close();
    await bob.close();
  });

  test("11: rejected and canceled cards cascade too, and a dependent already terminal gets no cascade", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "R"));
    ok(await create(b, alice, "X"));
    ok(await create(b, alice, "r1", { prerequisites: [{ card: "R", on_failure: "cancel" }] }));
    ok(await create(b, alice, "r0", { prerequisites: [{ card: "R", on_failure: "cancel" }] }));
    ok(await create(b, alice, "x1", { prerequisites: [{ card: "X", on_failure: "cancel" }] }));
    // r0 is canceled by its owner first: terminal, so R's rejection writes no cascade for it.
    ok(await alice.call("transition", { board: b.board, message_id: "cancel-r0", card_id: "r0", generation: 1, to: "canceled" }));

    ok(await alice.call("transition", { board: b.board, message_id: "reject-R", card_id: "R", generation: 1, to: "rejected" }));
    await eventually(async () => {
      const { envelopes } = await parsed(b);
      expect(envelopes.filter((e) => e.kind === "card.cascade").map((e) => e.card.id)).toEqual(["r1"]);
    });
    ok(await alice.call("transition", { board: b.board, message_id: "cancel-X", card_id: "X", generation: 1, to: "canceled" }));
    await eventually(async () => {
      const { envelopes } = await parsed(b);
      expect(envelopes.filter((e) => e.kind === "card.cascade").map((e) => [e.card.id, e.payload.cause])).toEqual([
        ["r1", "R"],
        ["x1", "X"],
      ]);
    });
    await quiet();
    const { envelopes } = await parsed(b);
    expect(envelopes.filter((e) => e.kind === "card.cascade").length).toBe(2);
    expect(await readyIds(b, bob)).toEqual([]);
    await alice.close();
    await bob.close();
  });

  // ---------- item 13: reviewer rules ----------

  test("13: a reviewer cannot claim and does not see the card in ready; the holder cannot complete; only the reviewer approves", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    const carol = await b.agent("carol");
    ok(await create(b, alice, "T", { reviewer: "carol" }));
    ok(await create(b, alice, "U"));

    expect(await readyIds(b, carol)).toEqual(["U"]);
    expect(await readyIds(b, bob)).toEqual(["T", "U"]);
    refused(await carol.call("claim", { board: b.board, message_id: "c-carol", card_id: "T", generation: 1 }), "role_denied", { role: "reviewer" });

    const c1 = ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "T", generation: 1 })).card;
    refused(
      await bob.call("transition", { board: b.board, message_id: "done0", card_id: "T", generation: c1.generation, lease_epoch: c1.lease_epoch, to: "completed" }),
      "illegal_transition",
    );
    // Review hands the card to the reviewer and clears the lease.
    const r1 = ok(
      await bob.call("transition", {
        board: b.board,
        message_id: "review1",
        card_id: "T",
        generation: c1.generation,
        lease_epoch: c1.lease_epoch,
        to: "input-required",
        awaiting: "review",
      }),
    ).card;
    refused(await bob.call("heartbeat", { board: b.board, message_id: "h1", card_id: "T", lease_epoch: c1.lease_epoch }), "not_holder");
    refused(await bob.call("transition", { board: b.board, message_id: "done1", card_id: "T", generation: r1.generation, to: "completed" }), "role_denied");

    // Changes requested: the card is ready again (for bob, never for carol).
    const back = ok(await carol.call("transition", { board: b.board, message_id: "changes", card_id: "T", generation: r1.generation, to: "submitted" })).card;
    expect(await readyIds(b, bob)).toEqual(["T", "U"]);
    expect(await readyIds(b, carol)).toEqual(["U"]);
    refused(await carol.call("claim", { board: b.board, message_id: "c-carol2", card_id: "T", generation: back.generation }), "role_denied", {
      role: "reviewer",
    });

    const c2 = ok(await bob.call("claim", { board: b.board, message_id: "c2", card_id: "T", generation: back.generation })).card;
    const r2 = ok(
      await bob.call("transition", {
        board: b.board,
        message_id: "review2",
        card_id: "T",
        generation: c2.generation,
        lease_epoch: c2.lease_epoch,
        to: "input-required",
        awaiting: "review",
      }),
    ).card;
    ok(await carol.call("transition", { board: b.board, message_id: "approve", card_id: "T", generation: r2.generation, to: "completed" }));
    refused(await bob.call("claim", { board: b.board, message_id: "c3", card_id: "T", generation: r2.generation + 1 }), "illegal_transition");
    await alice.close();
    await bob.close();
    await carol.close();
  });

  test("13: review on a card with no reviewer is illegal_transition; its holder completes it directly", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    const bob = await b.agent("bob");
    ok(await create(b, alice, "T"));
    const c = ok(await bob.call("claim", { board: b.board, message_id: "c1", card_id: "T", generation: 1 })).card;
    refused(
      await bob.call("transition", {
        board: b.board,
        message_id: "review",
        card_id: "T",
        generation: c.generation,
        lease_epoch: c.lease_epoch,
        to: "input-required",
        awaiting: "review",
      }),
      "illegal_transition",
    );
    ok(await bob.call("transition", { board: b.board, message_id: "done", card_id: "T", generation: c.generation, lease_epoch: c.lease_epoch, to: "completed" }));
    await alice.close();
    await bob.close();
  });

  // ---------- item 23: get_card ----------

  test("23: a card's parties, and the agents ready lists it to, read all of it", async () => {
    const b = await driver().board();
    const [alice, bob, carol] = [await b.agent("alice"), await b.agent("bob"), await b.agent("carol")];
    const read = (a: Agent, id: string) => a.call("get_card", { board: b.board, card_id: id });
    ok(await create(b, alice, "P"));
    const body = { text: "caf\u00e9", n: 1.5, list: [null, { deep: true }] };
    ok(await create(b, alice, "D", { reviewer: "carol", body, prerequisites: [{ card: "P", on_failure: "cancel" }] }));
    const waiting = { id: "D", state: "submitted", generation: 1, lease_epoch: 0, owner: "alice", reviewer: "carol", title: "D", body };
    const prerequisites = [{ card: "P", on_failure: "cancel" }];

    // D waits on P: only its owner and its reviewer see it.
    for (const party of [alice, carol]) expect(ok(await read(party, "D"))).toEqual({ ...waiting, prerequisites });
    expect(await readyIds(b, bob)).toEqual(["P"]);
    refused(await read(bob, "D"), "unknown_card", { card: "D" });

    // Once D is ready, bob, who may claim it, sees the same.
    await claimAnd(b, bob, "P", 1, "completed");
    expect(await readyIds(b, bob)).toEqual(["D"]);
    const before = (await b.dump()).receipts.length;
    expect(ok(await read(bob, "D"))).toEqual({ ...waiting, prerequisites });
    expect((await b.dump()).receipts).toHaveLength(before);

    // Claimed, it is its parties' again, and the record has its holder.
    const c = ok(await bob.call("claim", { board: b.board, message_id: "claim-D", card_id: "D", generation: 1 }));
    const held = { ...waiting, state: "working", generation: c.card.generation, lease_epoch: 1, holder: "bob", lease_expires_at: expect.any(Number), prerequisites };
    for (const party of [alice, bob, carol]) expect(ok(await read(party, "D"))).toEqual(held);
    for (const a of [alice, bob, carol]) await a.close();
  });

  test("23: a card an agent may not see is refused exactly like one that does not exist", async () => {
    const b = await driver().board();
    const [alice, bob, carol] = [await b.agent("alice"), await b.agent("bob"), await b.agent("carol")];
    const read = (a: Agent, id: string) => a.call("get_card", { board: b.board, card_id: id });
    ok(await create(b, alice, "T1", { body: { note: "for the holder" } }));
    ok(await bob.call("claim", { board: b.board, message_id: "claim-T1", card_id: "T1", generation: 1 }));
    const hidden = refused(await read(carol, "T1"), "unknown_card", { card: "T1" });
    const missing = refused(await read(carol, "T2"), "unknown_card", { card: "T2" });
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing).replaceAll("T2", "T1"));
    refused(await carol.call("get_card", { board: b.board, card_id: "not a card" }), "bad_request", { path: "card_id" });
    for (const a of [alice, bob, carol]) await a.close();
  });

  // ---------- item 24: details.retry ----------

  // That every refusal has one is checked on each call the suite makes (../schemas.ts).
  test("24: a refusal says whether to repeat the call, by its code and by what is in its details", async () => {
    const b = await driver().board();
    const [alice, bob] = [await b.agent("alice"), await b.agent("bob")];
    const move = (a: Agent, message_id: string, args: Record<string, unknown>) => a.call("transition", { board: b.board, message_id, card_id: "T", ...args });
    ok(await create(b, alice, "T"));
    await b.knobs({ approvals: { "bob claim-T": "hold" }, rate: { carol: 5000 } });
    const claim = { board: b.board, message_id: "claim-T", card_id: "T", generation: 1 };
    refused(await bob.call("claim", claim), "approval_pending", { retry: "same" });
    const carol = await b.agent("carol");
    refused(await carol.call("claim", { ...claim, message_id: "claim-carol" }), "rate_limited", { retry: "same" });
    await b.knobs({});
    const { generation, lease_epoch } = ok(await bob.call("claim", claim)).card;

    refused(await move(alice, "old", { generation: 1, to: "canceled" }), "stale_generation", { retry: "changed" });
    refused(await move(bob, "submit", { generation, lease_epoch, to: "input-required", awaiting: "review" }), "illegal_transition", { from: "working", retry: "changed" });
    refused(await bob.call("inbox", { board: b.board, limit: 0 }), "bad_request", { retry: "changed" });
    refused(await carol.call("heartbeat", { board: b.board, message_id: "h", card_id: "T", lease_epoch }), "not_holder", { retry: "no" });
    refused(await alice.call("send", { envelope: { v: 1, board: b.board, message_id: "m", recipient: "carol", kind: "message", payload: {} } }), "no_edge", { retry: "no" });
    // The same code on a card that is finished.
    const done = ok(await move(alice, "cancel", { generation, to: "canceled" })).card;
    refused(await move(alice, "again", { generation: done.generation, to: "rejected" }), "illegal_transition", { from: "canceled", retry: "no" });
    for (const a of [alice, bob, carol]) await a.close();
  });

  // ---------- item 26: list_cards ----------

  test("26: list_cards shows the cards get_card shows, by role and state", async () => {
    const b = await driver().board();
    const [alice, bob, carol, dave] = [await b.agent("alice"), await b.agent("bob"), await b.agent("carol"), await b.agent("dave")];
    ok(await create(b, alice, "held", { reviewer: "carol" }));
    ok(await create(b, alice, "open"));
    ok(await create(b, alice, "reviewed", { reviewer: "carol", body: { note: "n" } }));
    ok(await create(b, alice, "waits", { prerequisites: [{ card: "open", on_failure: "block" }] }));
    ok(await create(b, bob, "bobs"));
    const { generation } = ok(await bob.call("claim", { board: b.board, message_id: "claim-held", card_id: "held", generation: 1 })).card;
    const before = (await b.dump()).receipts.length;

    const list = async (a: Agent, args: Record<string, unknown> = {}) => ok(await a.call("list_cards", { board: b.board, ...args }));
    const ids = async (a: Agent, args: Record<string, unknown> = {}) => (await list(a, args)).cards.map((c: Out) => c.id);
    const every = ["bobs", "held", "open", "reviewed", "waits"];
    const theirs = ["bobs", "held", "open", "reviewed"];
    for (const [who, seen] of [[alice, every], [bob, theirs], [carol, theirs], [dave, []]] as [Agent, string[]][]) {
      expect(await ids(who)).toEqual(seen);
      for (const id of every) expect((await who.call("get_card", { board: b.board, card_id: id })).error).toBe(!seen.includes(id));
      expect(await ids(who, { role: "ready" })).toEqual(await readyIds(b, who));
    }
    expect(await ids(alice, { role: "owner" })).toEqual(["held", "open", "reviewed", "waits"]);
    expect(await ids(bob, { role: "owner" })).toEqual(["bobs"]);
    expect(await ids(carol, { role: "reviewer" })).toEqual(["held", "reviewed"]);
    expect(await ids(bob, { role: "ready" })).toEqual(["bobs", "open", "reviewed"]);
    expect(await ids(carol, { role: "reviewer", state: "submitted" })).toEqual(["reviewed"]);
    expect(await ids(alice, { state: "working" })).toEqual(["held"]);
    // No body, lease or prerequisites, and no other member where the card has none.
    const held = { id: "held", state: "working", generation, title: "held", owner: "alice", reviewer: "carol", holder: "bob" };
    expect(await list(bob, { role: "holder" })).toEqual({ cards: [held] });
    expect((await list(alice, { after: "reviewed" })).cards).toEqual([{ id: "waits", state: "submitted", generation: 1, title: "waits", owner: "alice" }]);

    for (const [path, value] of [["role", "all"], ["state", "lost"], ["after", "not a card"], ["limit", 201]] as const) {
      refused(await alice.call("list_cards", { board: b.board, [path]: value }), "bad_request", { path, retry: "changed" });
    }
    expect((await b.dump()).receipts).toHaveLength(before);
    for (const a of [alice, bob, carol, dave]) await a.close();
  });

  test("26: the pages of list_cards reach every card once, in the order of their IDs", async () => {
    const b = await driver().board();
    const alice = await b.agent("alice");
    for (const id of ["b", "T10", "T2", "a", "T1"]) ok(await create(b, alice, id));
    const page = async (after?: string) => {
      const { cards, ...rest } = ok(await alice.call("list_cards", { board: b.board, role: "owner", limit: 2, ...(after && { after }) }));
      return [cards.map((c: Out) => c.id), rest];
    };
    expect(await page()).toEqual([["T1", "T10"], { next: "T10" }]);
    expect(await page("T10")).toEqual([["T2", "a"], { next: "a" }]);
    expect(await page("a")).toEqual([["b"], {}]);
    // The cursor need not name a card.
    expect(await page("T11")).toEqual([["T2", "a"], { next: "a" }]);
    await alice.close();
  });
}
