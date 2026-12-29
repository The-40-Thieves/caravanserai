// Items 23 to 26 of section 16: what each agent may read, and what a refusal
// says about the next step.

import { type Agent, type Out, retryClass } from "../agent";
import type { CheckDef, Ctx } from "../context";
import { Failed } from "../outcome";
import { edgeDiff, ownEdges } from "../setup";
import { claim, claimAnd, create, LEAST_MS, LONG_MS, move, OVER_MS, ready, waitsOn } from "./steps";

/** What `get_card` gives for this check's card `name`. */
const show = (c: Ctx, by: Agent, name: string, note?: string) => c.call(by, "get_card", { card_id: c.card(name) }, { note });

/** One page of `list_cards`, from this check's first card on. */
const list = async (c: Ctx, by: Agent, args: object = {}): Promise<{ cards: Out[]; next?: string }> =>
  c.ok(await c.call(by, "list_cards", { after: c.card(""), limit: 200, ...args })) as { cards: Out[]; next?: string };

/** The members of a card record that `list_cards` has too. */
const LISTED = ["id", "state", "generation", "title", "owner", "reviewer", "holder", "awaiting"];

export const reads = {
  "23.parties": {
    item: 23,
    title: "A card is shown whole to its parties and to those who may claim it",
    spec: "11, get_card",
    async run(c) {
      const { L, W, R } = c;
      const body = { text: "caf\u00e9", n: 1.5, list: [null, { deep: true }] };
      const waits = waitsOn(c, "cancel", "p");
      await create(c, L, "p");
      const id = await create(c, L, "d", { reviewer: R.id, body, ...waits });
      const open = { id, state: "submitted", generation: 1, lease_epoch: 0, owner: L.id, reviewer: R.id, title: "d", body, ...waits };
      for (const agent of [L, R]) c.equal(c.ok(await show(c, agent, "d")), open, `the card as the ${agent.role} sees it`);
      c.refused(await show(c, W, "d", "before the card is ready"), "unknown_card", { card: id });

      await claimAnd(c, W, "p", 1, "completed");
      c.equal(c.ok(await show(c, W, "d", "once the card is ready")), open, "the card as the worker sees it once it is ready");

      await claim(c, W, "d", 1);
      const { lease_expires_at, ...held } = c.ok(await show(c, W, "d"));
      c.equal(held, { ...open, state: "working", generation: 2, lease_epoch: 1, holder: W.id }, "the card as its holder sees it");
      if (typeof lease_expires_at !== "number") throw new Failed("the card as its holder sees it has no lease_expires_at");
      for (const agent of [L, R]) c.equal(c.ok(await show(c, agent, "d")), { ...held, lease_expires_at }, `the claimed card as the ${agent.role} sees it`);
    },
  },
  "23.hidden": {
    item: 23,
    title: "A hidden card is refused like one that does not exist",
    spec: "11, get_card",
    async run(c) {
      const { L, W, R } = c;
      const id = await create(c, L, "held");
      await claim(c, W, "held", 1);
      const hidden = c.refused(await show(c, R, "held", "a card of others"), "unknown_card", { card: id });
      const none = c.refused(await show(c, R, "none", "no card"), "unknown_card", { card: c.card("none") });
      c.equal(hidden, JSON.parse(JSON.stringify(none).replaceAll(c.card("none"), id)), "the refusal for a card of others, beside the one for no card");
    },
  },
  "23.passed-lease": {
    item: 23,
    title: "A card whose lease has passed is shown as free",
    spec: "6.6 and 11, get_card",
    async run(c) {
      const { L, W, R } = c;
      const id = await create(c, L, "a");
      await claim(c, W, "a", 1, LEAST_MS);
      await c.sleep(OVER_MS);
      const card = c.ok(await show(c, R, "a", "after its lease"));
      c.equal({ state: card.state, holder: card.holder ?? null, lease_expires_at: card.lease_expires_at ?? null }, { state: "submitted", holder: null, lease_expires_at: null }, "the card after its lease");
      const { cards } = c.ok(await c.call(R, "ready", { limit: 200 }));
      c.equal(cards.find((other: Out) => other.id === id)?.generation, card.generation, "the generation of the card in ready");
      c.ok(await c.call(R, "claim", { card_id: id, generation: card.generation, lease_ms: LONG_MS }));
    },
  },

  "24.retry": {
    item: 24,
    title: "Every refusal of the run has the retry class of its code",
    spec: "10, details.retry",
    async run(c) {
      const { L, W, R } = c;
      c.refused(await c.send(L, c.envelope("message", R)), "no_edge");
      const card_id = await create(c, L, "a");
      c.refused(await c.call(W, "claim", { card_id, generation: 9 }), "stale_generation");
      c.refused(await c.call(W, "inbox", { limit: 0 }), "bad_request");
      c.refused(await c.call(W, "heartbeat", { card_id, lease_epoch: 0 }), "not_holder");
      // One code with two classes, by the state that the card has.
      const { card } = await claim(c, W, "a", 1);
      c.refused(await move(c, W, "a", card, "input-required", { awaiting: "review" }), "illegal_transition", { from: "working" });
      const { card: over } = c.ok(await move(c, L, "a", { generation: card.generation }, "canceled"));
      c.refused(await move(c, L, "a", { generation: over.generation }, "rejected"), "illegal_transition", { from: "canceled" });
      const work = c.envelope("assign", W);
      c.ok(await c.send(L, work));
      const result = () => c.envelope("result", L, { status: "completed" }, { reply_to: work.message_id });
      c.ok(await c.send(W, result()));
      c.refused(await c.send(W, result()), "invalid_reply", { reason: "closed" });

      for (const { tool, out } of c.seen.refusals) {
        const got = out.details?.retry;
        // A token that ran out while the call was held is good again in the next one.
        if (tool === "inbox" && out.error === "unauthenticated" && got === "same") continue;
        c.equal(got, retryClass(out), `${tool}: ${out.error} with details.retry`);
      }
    },
  },

  "25.own-rows": {
    item: 25,
    title: "whoami lists the edges of its caller",
    spec: "11, whoami",
    async run(c) {
      const { L, W, R } = c;
      const ids = { lead: L.id, worker: W.id, reviewer: R.id };
      for (const agent of c.agents) {
        const out = c.ok(await c.call(agent, "whoami")) as { agent: string; board: string; edges: { action: string; resource: string }[]; complete: boolean };
        c.equal({ agent: out.agent, board: out.board }, { agent: agent.id, board: c.board }, `whoami of the ${agent.role}`);
        const { missing, extra } = edgeDiff(ids, agent.id, out);
        const rows = [...missing.map((e) => `lacks ${e.action} ${e.resource}`), ...extra.map((e) => `has ${e.action} ${e.resource}, which is not in the policy of the test`)];
        if (rows.length > 0) throw new Failed(`the edges of the ${agent.role}: whoami ${rows.join(", ")}`);
        // The rows are the right ones, so all that can be wrong is their order.
        const rowsOf = (edges: { action: string; resource: string }[]) => edges.map((e) => `${e.action} ${e.resource}`);
        const got = rowsOf(out.edges);
        const sorted = ownEdges(ids, agent.id).map((want) => rowsOf(want).filter((row) => got.includes(row)).join());
        if (!sorted.includes(got.join())) throw new Failed(`the edges of the ${agent.role}: whoami has them out of order, or one twice`);
      }
    },
  },
  "25.no-one-else": {
    item: 25,
    title: "whoami does not answer for another agent",
    spec: "11, whoami, and 15.2",
    async run(c) {
      const { L, O } = c;
      c.refused(await c.call(O, "whoami", { agent: L.id }, { note: "for the lead" }), "bad_request", { path: "agent" });
    },
  },

  "26.same-cards": {
    item: 26,
    title: "list_cards shows what get_card shows, by role and state",
    spec: "11, list_cards",
    async run(c) {
      const { L, W, R, O } = c;
      await create(c, L, "held", { reviewer: R.id });
      await create(c, L, "open");
      await create(c, L, "reviewed", { reviewer: R.id, body: { note: "n" } });
      await create(c, L, "waits", waitsOn(c, "block", "open"));
      await create(c, W, "workers");
      await claim(c, W, "held", 1);

      const own = c.card("");
      const every = ["held", "open", "reviewed", "waits", "workers"];
      const isOwn = ({ id }: Out) => id.startsWith(own);
      const names = async (by: Agent, args?: object) => (await list(c, by, args)).cards.filter(isOwn).map(({ id }) => id.slice(own.length));
      // Only the lead sees the card that waits, and the outsider may claim none.
      const table: [agent: Agent, seen: string[], roles: Record<string, string[]>][] = [
        [L, every, { owner: ["held", "open", "reviewed", "waits"], reviewer: [], holder: [], ready: ["open", "reviewed", "workers"] }],
        [W, ["held", "open", "reviewed", "workers"], { owner: ["workers"], reviewer: [], holder: ["held"], ready: ["open", "reviewed", "workers"] }],
        [R, ["held", "open", "reviewed", "workers"], { owner: [], reviewer: ["held", "reviewed"], holder: [], ready: ["open", "workers"] }],
        [O, [], { owner: [], reviewer: [], holder: [], ready: [] }],
      ];
      for (const [agent, seen, roles] of table) {
        const cards: Out[] = [];
        for (const name of every) {
          const call = await show(c, agent, name);
          if (seen.includes(name)) cards.push(c.ok(call));
          else c.refused(call, "unknown_card");
        }
        const shown = (await list(c, agent)).cards.filter(isOwn);
        c.equal(shown.map(({ id }) => id), cards.map(({ id }) => id), `the cards that list_cards shows to the ${agent.role}, beside get_card`);
        for (const [i, card] of cards.entries()) {
          c.equal(shown[i], Object.fromEntries(LISTED.flatMap((member) => (card[member] === undefined ? [] : [[member, card[member]]]))), `card ${card.id} in the list of the ${agent.role}`);
        }
        for (const [role, want] of Object.entries(roles)) c.equal(await names(agent, { role }), want, `the cards that list_cards shows to the ${agent.role} by role ${role}`);
        c.equal(await ready(c, agent), roles.ready, `the cards that ready lists to the ${agent.role}`);
        for (const state of ["submitted", "working"]) {
          const want = cards.filter((card) => card.state === state).map(({ id }) => id.slice(own.length));
          c.equal(await names(agent, { state }), want, `the cards that list_cards shows to the ${agent.role} by state ${state}`);
        }
      }
      c.equal(await names(R, { role: "reviewer", state: "submitted" }), ["reviewed"], "the cards that list_cards shows to the reviewer by role and state");
    },
  },
  "26.pages": {
    item: 26,
    title: "The pages of list_cards have every card once, in order",
    spec: "11, list_cards",
    async run(c) {
      const { L } = c;
      for (const name of ["b", "T10", "T2", "a", "T1"]) await create(c, L, name);
      const order = ["T1", "T10", "T2", "a", "b"].map((name) => c.card(name));
      const page = async (after: string, more: object = {}) => {
        const { cards, next } = await list(c, L, { role: "owner", limit: 2, after, ...more });
        if (cards.length > 2) throw new Failed(`list_cards with a limit of 2 gave ${cards.length} cards`);
        return { ids: cards.map(({ id }) => id as string), next };
      };
      // A page may have fewer cards than it could, but not none.
      const found: string[] = [];
      let after = c.card("");
      while (found.length < order.length) {
        const { ids, next } = await page(after);
        found.push(...ids);
        c.equal(found.slice(0, order.length), order.slice(0, found.length), "the cards on the pages of list_cards so far");
        if (found.length >= order.length) break;
        c.equal(next, ids.at(-1) ?? "the ID of a card", "next, on a page of list_cards that more cards follow");
        after = next!;
      }
      // Cards of other checks and runs can come after the last one. Those are over, but for one that could not be canceled.
      const last = await page(c.card("a"), { state: "submitted" });
      c.equal(last.ids[0], c.card("b"), "the last open card of list_cards");
      if (last.ids.length === 1) c.equal(last.next, undefined, "next, on the last page of list_cards");
      const between = await page(c.card("T11"));
      c.equal(between.ids[0], c.card("T2"), "the first card after an ID that no card has");
    },
  },
} satisfies Record<string, CheckDef>;
