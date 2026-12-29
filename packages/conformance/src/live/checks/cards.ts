// Items 9, 10, 11 and 13 of section 16: prerequisites, stale writes, ready
// cards and cascades, and the review. Leases that pass are in leases.ts.

import type { Agent } from "../agent";
import type { CheckDef, Ctx, Item } from "../context";
import { Failed } from "../outcome";
import { cascade, claim, claimAnd, create, LONG_MS, move, ready, SHORT_MS, waitsOn } from "./steps";

/** Add a prerequisite to this check's card `name`. */
const link = (c: Ctx, name: string, generation: number, prerequisite: string, more: { on_failure?: string } = {}) => c.call(c.L, "link", { card_id: c.card(name), generation, prerequisite: c.card(prerequisite), ...more });

/** Whether a delivery is a cascade of one of this check's cards. */
const isCascade = (c: Ctx) => ({ envelope }: Item) => envelope.kind === "card.cascade" && envelope.card.id.startsWith(c.card(""));

/** The cascades that come to the lead, once `count` are there, by `seq`. */
async function cascades(c: Ctx, count: number): Promise<Item[]> {
  const found = await c.arrivals(c.L, count, isCascade(c));
  if (found.length < count) throw new Failed(`wanted ${count} cascades in the inbox of the lead, got ${found.length} in ${c.net.limits.arriveMs / 1000} s`);
  return found.sort((a, b) => a.receipt.seq - b.receipt.seq);
}

export const cards = {
  "9.cycle": {
    item: 9,
    title: "A link that closes a cycle is refused with its path",
    spec: "6.4 and 10",
    async run(c) {
      const { L } = c;
      await create(c, L, "p");
      await create(c, L, "q", waitsOn(c, "block", "p"));
      await create(c, L, "s", waitsOn(c, "block", "q"));
      for (const [prerequisite, circle] of [["s", ["p", "q", "s"]], ["p", ["p"]]] as const) {
        const { path } = c.refused(await link(c, "p", 1, prerequisite), "cycle").details ?? {};
        const lacks = circle.filter((name) => !Array.isArray(path) || !path.includes(c.card(name)));
        if (lacks.length > 0) throw new Failed(`link by the lead: cycle whose details.path lacks ${lacks.map((name) => c.card(name)).join(", ")}`);
      }
      await create(c, L, "d");
      c.ok(await link(c, "p", 1, "d"));
    },
  },
  "9.undeclared": {
    item: 9,
    title: "A prerequisite that does not exist is refused",
    spec: "6.4 and 10",
    async run(c) {
      const { L } = c;
      const none = { card: c.card("none") };
      await create(c, L, "b");
      const mark = await c.mark([L, c.card("a")], [L, c.card("b")]);
      const wrong = c.create("a", waitsOn(c, "block", "none"));
      c.refused(await c.send(L, wrong), "undeclared_prerequisite", none);
      c.refused(await link(c, "b", 1, "none"), "undeclared_prerequisite", none);
      await mark.nothingStored([{ by: L, message_id: wrong.message_id }]);
    },
  },
  "9.failed": {
    item: 9,
    title: "A prerequisite that has failed is refused",
    spec: "6.4 and 10",
    async run(c) {
      const { L, W } = c;
      for (const name of ["failed", "canceled", "rejected", "b"]) await create(c, L, name);
      await claimAnd(c, W, "failed", 1, "failed");
      for (const name of ["canceled", "rejected"]) c.ok(await move(c, L, name, { generation: 1 }, name));
      const ends = ["failed", "canceled", "rejected"];
      const mark = await c.mark([L, c.card("b")], ...ends.map((name): [Agent, string] => [L, c.card(`on-${name}`)]));
      const refused = [];
      for (const name of ends) {
        const card = c.card(name);
        const wrong = c.create(`on-${name}`, waitsOn(c, "block", name));
        c.refused(await c.send(L, wrong, { note: `on a ${name} card` }), "prerequisite_failed", { card });
        c.refused(await link(c, "b", 1, name), "prerequisite_failed", { card });
        refused.push({ by: L, message_id: wrong.message_id });
      }
      await mark.nothingStored(refused);
    },
  },
  "9.duplicate": {
    item: 9,
    title: "The same prerequisite twice is refused",
    spec: "6.4 and 10",
    async run(c) {
      const { L } = c;
      const twice = { card: await create(c, L, "p") };
      const two = [...waitsOn(c, "block", "p").prerequisites, ...waitsOn(c, "cancel", "p").prerequisites];
      await create(c, L, "b", waitsOn(c, "block", "p"));
      const mark = await c.mark([L, c.card("a")], [L, c.card("b")]);
      const wrong = c.create("a", { prerequisites: two });
      c.refused(await c.send(L, wrong), "duplicate_prerequisite", twice);
      c.refused(await link(c, "b", 1, "p"), "duplicate_prerequisite", twice);
      await mark.nothingStored([{ by: L, message_id: wrong.message_id }]);
    },
  },

  "10.generation": {
    item: 10,
    title: "A write with a stale generation is refused",
    spec: "6.2 and 10",
    async run(c) {
      const { L, W } = c;
      await create(c, L, "p");
      const card_id = await create(c, L, "a");
      const old = { generation: 1 };
      c.equal((await claimAnd(c, W, "a", 1, "submitted")).card, { id: card_id, generation: 3, lease_epoch: 1 }, "the card in the receipt of its release");
      const now = { current: 3 };
      const claims = (generation: number, note: string) => c.call(W, "claim", { card_id, generation, lease_ms: LONG_MS }, { note });
      c.refused(await claims(1, "with the first generation"), "stale_generation", now);
      c.refused(await claims(4, "with a generation to come"), "stale_generation", now);
      c.refused(await link(c, "a", 1, "p"), "stale_generation", now);
      c.refused(await c.send(L, c.envelope("card.handoff", "@board", { to: W.id }, { card: { id: card_id, ...old } })), "stale_generation", now);
      c.refused(await move(c, L, "a", old, "canceled"), "stale_generation", now);

      const inTime = c.lease(SHORT_MS);
      const { card } = await claim(c, W, "a", 3, SHORT_MS);
      c.equal(card, { id: card_id, generation: 4, lease_epoch: 2 }, "the card in the receipt of the claim");
      c.refused(inTime(await move(c, W, "a", { ...card, generation: 3 }, "completed")), "stale_generation", { current: 4 });
      const beat = c.ok(inTime(await c.call(W, "heartbeat", { card_id, lease_epoch: 2 })));
      c.equal(beat.card, card, "the card in the receipt of the heartbeat");
      c.ok(await move(c, W, "a", card, "completed"));
    },
  },
  "10.epoch": {
    item: 10,
    title: "A write of the holder with a stale lease epoch is refused",
    spec: "6.2 and 10",
    async run(c) {
      const { L, W } = c;
      const card_id = await create(c, L, "a");
      const inTime = c.lease(SHORT_MS);
      const { card } = await claim(c, W, "a", 1, SHORT_MS);
      c.refused(inTime(await c.call(W, "heartbeat", { card_id, lease_epoch: 0 })), "stale_lease", { current: 1 });
      c.refused(inTime(await move(c, W, "a", { ...card, lease_epoch: 7 }, "completed")), "stale_lease", { current: 1 });
    },
  },
  "10.reclaim": {
    item: 10,
    title: "After another claim the writes of the old one fail",
    spec: "6.2, 6.5 and 10",
    async run(c) {
      const { L, W, R } = c;
      const card_id = await create(c, L, "a");
      const released = await claimAnd(c, W, "a", 1, "submitted");

      // The same agent claims it again. What it still holds of its first claim is old.
      let inTime = c.lease(SHORT_MS);
      const second = await claim(c, W, "a", released.card.generation, SHORT_MS);
      c.equal(second.card.lease_epoch, 2, "the lease epoch after the second claim");
      c.refused(inTime(await c.call(W, "heartbeat", { card_id, lease_epoch: 1 })), "stale_lease", { current: 2 });
      c.refused(inTime(await move(c, W, "a", { ...second.card, lease_epoch: 1 }, "completed")), "stale_lease", { current: 2 });
      const again = c.ok(inTime(await move(c, W, "a", second.card, "submitted")));

      inTime = c.lease(SHORT_MS);
      const third = await claim(c, R, "a", again.card.generation, SHORT_MS);
      c.refused(inTime(await c.call(W, "heartbeat", { card_id, lease_epoch: 2 })), "not_holder");
      c.refused(inTime(await move(c, W, "a", { ...third.card, lease_epoch: 2 }, "completed")), "role_denied");
      c.refused(inTime(await c.call(W, "claim", { card_id, generation: third.card.generation, lease_ms: LONG_MS })), "not_ready");
      c.ok(inTime(await move(c, R, "a", third.card, "completed")));
    },
  },

  "11.ready": {
    item: 11,
    title: "A card is ready once every prerequisite is completed",
    spec: "6.3, 10 and 11",
    async run(c) {
      const { L, W } = c;
      await create(c, L, "p1");
      await create(c, L, "p2");
      const card_id = await create(c, L, "d", waitsOn(c, "cancel", "p1"));
      // A prerequisite that comes later counts like one that was there from the start.
      const { card } = c.ok(await link(c, "d", 1, "p2"));
      const early = { message_id: c.mid(), card_id, generation: card.generation, lease_ms: LONG_MS };
      const waits = async (done: string, listed: string[]) => {
        c.equal(await ready(c, W), listed, `the cards that ready lists to the worker with ${done} completed`);
        c.refused(await c.call(W, "claim", early, { note: `with ${done} completed` }), "not_ready");
      };
      await waits("no prerequisite", ["p1", "p2"]);
      await claimAnd(c, W, "p1", 1, "completed");
      await waits("one of two prerequisites", ["p2"]);
      await claimAnd(c, W, "p2", 1, "completed");
      c.equal(await ready(c, W), ["d"], "the cards that ready lists to the worker with every prerequisite completed");
      // Nothing was stored of the refused claim, so the same bytes are a new write.
      c.ok(await c.call(W, "claim", early, { note: "the same as before" }));
    },
  },
  "11.block": {
    item: 11,
    title: "A card that waits with block stays when its prerequisite fails",
    spec: "6.3 and 6.6",
    async run(c) {
      const { L, W } = c;
      await create(c, L, "p");
      const card_id = await create(c, L, "d", waitsOn(c, "block", "p"));
      await claimAnd(c, W, "p", 1, "failed");
      await c.sleep(500);
      const found = (await c.drain(L)).filter(isCascade(c));
      if (found.length > 0) throw new Failed(`card.cascade for ${found[0]!.envelope.card.id}, which waits with on_failure block`);
      c.refused(await c.call(W, "claim", { card_id, generation: 1, lease_ms: LONG_MS }), "not_ready");
      c.ok(await move(c, L, "d", { generation: 1 }, "canceled"));
    },
  },
  "11.cascade-order": {
    item: 11,
    title: "Cascades come in the order of the spec",
    spec: "6.6",
    async run(c) {
      const { L, W } = c;
      await create(c, L, "root");
      // Not made in the order of their IDs, so that this cannot be where the order comes from. A dictionary has "a"
      // before "B", and in UTF-8 it comes after.
      for (const [name, on] of [["a", "root"], ["B", "root"], ["A1", "a"], ["z9", "B"]] as const) await create(c, L, name, waitsOn(c, "cancel", on));
      const { seq } = await claimAnd(c, W, "root", 1, "failed");
      const found = await cascades(c, 4);
      // First what waits on the root, by ID, then what waits on those, in their order.
      c.equal(found.map(({ envelope }) => envelope.card.id), ["B", "a", "z9", "A1"].map((name) => c.card(name)), "the order of the cascades");
      if (found[0]!.receipt.seq <= seq) throw new Failed(`a cascade with seq ${found[0]!.receipt.seq}, before the failure of its cause with seq ${seq}`);
    },
  },
  "11.cascade-bytes": {
    item: 11,
    title: "A cascade has the bytes of the spec, and spares a card that is over",
    spec: "6.6",
    async run(c) {
      const { L, W } = c;
      for (const name of ["root", "other", "third"]) await create(c, L, name);
      // The first in line, so its cascade would come before all others.
      await create(c, L, "a0", waitsOn(c, "cancel", "root"));
      for (const [name, on] of [["b1", "root"], ["c1", "b1"], ["d1", "other"]] as const) await create(c, L, name, waitsOn(c, "cancel", on));
      await create(c, L, "e1");
      c.ok(await link(c, "e1", 1, "third", { on_failure: "cancel" }));
      c.ok(await move(c, L, "a0", { generation: 1 }, "canceled"));
      await claimAnd(c, W, "root", 1, "failed");
      const found = await cascades(c, 2);
      for (const [name, to] of [["other", "canceled"], ["third", "rejected"]] as const) {
        c.ok(await move(c, L, name, { generation: 1 }, to));
        found.push(...(await cascades(c, 1)));
      }

      const causes = [["b1", "root"], ["c1", "b1"], ["d1", "other"], ["e1", "third"]] as const;
      c.equal(found.map(({ envelope }) => envelope.card.id), causes.map(([name]) => c.card(name)), "the cards of the cascades");
      for (const [i, [name, cause]] of causes.entries()) {
        const { envelope, receipt } = found[i]!;
        const want = await cascade(c.board, c.card(name), c.card(cause));
        c.equal(envelope, want, `the card.cascade of ${name}`);
        const { sender, message_id, card } = receipt;
        // The link has raised the generation of the last one.
        const generation = name === "e1" ? 3 : 2;
        c.equal({ sender, message_id, card }, { sender: "@board", message_id: want.message_id, card: { id: c.card(name), generation, lease_epoch: 0 } }, `the receipt of the card.cascade of ${name}`);
      }
    },
  },

  "13.claim": {
    item: 13,
    title: "A reviewer cannot claim the card",
    spec: "6.4 and 11",
    async run(c) {
      const { L, W, R } = c;
      const card_id = await create(c, L, "a", { reviewer: R.id });
      c.equal(await ready(c, R), [], "the cards that ready lists to their reviewer");
      const { details } = c.refused(await c.call(R, "claim", { card_id, generation: 1, lease_ms: LONG_MS }), "role_denied");
      // The spec does not say which values there are.
      if (typeof details?.role !== "string") throw new Failed("claim by the reviewer: role_denied without a role in its details");
      c.equal(await ready(c, W), ["a"], "the cards that ready lists to the worker");
    },
  },
  "13.complete": {
    item: 13,
    title: "Only the reviewer completes a card that has one",
    spec: "6.5 and 10",
    async run(c) {
      const { L, W, R } = c;
      const card_id = await create(c, L, "a", { reviewer: R.id });
      const first = await claim(c, W, "a", 1);
      c.refused(await move(c, W, "a", first.card, "completed"), "illegal_transition");
      const asked = c.ok(await move(c, W, "a", first.card, "input-required", { awaiting: "review" }));
      // The review ends the lease.
      c.refused(await c.call(W, "heartbeat", { card_id, lease_epoch: 1 }), "not_holder");
      c.refused(await move(c, W, "a", asked.card, "completed"), "role_denied");
      const back = c.ok(await move(c, R, "a", { generation: asked.card.generation }, "submitted"));
      const second = await claim(c, W, "a", back.card.generation);
      const again = c.ok(await move(c, W, "a", second.card, "input-required", { awaiting: "review" }));
      c.ok(await move(c, R, "a", { generation: again.card.generation }, "completed"));

      // An owner that holds its card does not get by, and neither does a holder that waits for input.
      await create(c, L, "b", { reviewer: R.id });
      const own = await claim(c, L, "b", 1);
      c.refused(await move(c, L, "b", own.card, "completed"), "illegal_transition");
      const waiting = c.ok(await move(c, L, "b", own.card, "input-required", { awaiting: "input" }));
      const early = await move(c, L, "b", waiting.card, "completed");
      // Section 6.5 has this pair of states only for the reviewer, and a server may see the agent as what is wrong.
      c.refused(early, early.out.error === "role_denied" ? "role_denied" : "illegal_transition");
    },
  },
  "13.no-reviewer": {
    item: 13,
    title: "A card without a reviewer has no review",
    spec: "6.5",
    async run(c) {
      const { L, W } = c;
      await create(c, L, "a");
      const { card } = await claim(c, W, "a", 1);
      c.refused(await move(c, W, "a", card, "input-required", { awaiting: "review" }), "illegal_transition");
      c.ok(await move(c, W, "a", card, "completed"));
    },
  },
} satisfies Record<string, CheckDef>;
