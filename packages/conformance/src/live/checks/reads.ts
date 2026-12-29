// Items 23 to 26 of section 16: what each agent may read, and what a refusal
// says about the next step.

import type { Agent, Out } from "../agent";
import { type CheckDef, type Ctx, MOST_PAGES, together } from "../context";
import { Failed, NotChecked } from "../outcome";
import { compareEdges, edgeDiff, type OwnEdge } from "../setup";
import { argsOf, claim, claimAnd, create, LEAST_MS, LONG_MS, move, otherStatus, OVER_MS, ready, waitsOn } from "./steps";

/** What `get_card` gives for this check's card `name`. */
const show = (c: Ctx, by: Agent, name: string, note?: string) => c.call(by, "get_card", { card_id: c.card(name) }, { note });

/** Whether `word` begins as `a` and `b` both do, up to the last character there that is no letter or digit: after it an ID may begin. */
function begins(word: string, a: string, b: string): boolean {
  let end = 0;
  for (let i = 0; i < a.length && a[i] === b[i]; i++) if (!/[\p{L}\p{N}]/u.test(a[i]!)) end = i + 1;
  return word.startsWith(a.slice(0, end));
}

const reversed = (text: string) => text.split("").reverse().join("");

/** Whether `word` says something else than `a` and `b`, which differ. An ID says nothing, but what is joined to it does. */
function tells(word: string, a: string, b: string): boolean {
  // Where only the numbers change, the rest says something.
  const [own, first, second] = [word, a, b].map((w) => w.replace(/\d+/g, "0")) as [string, string, string];
  if (first === second) return own !== first;
  return !begins(own, first, second) || !begins(reversed(own), reversed(first), reversed(second));
}

/** `text` with the words of `a` that differ between `a` and `b`. */
function maskedText(text: string, a: string, b: string): string {
  const [words, first, second] = [text, a, b].map((t) => t.split(/(\s+)/)) as [string[], string[], string[]];
  if (first.length !== second.length) throw new NotChecked("not_offered", "the refusals for two cards that do not exist have other words, so nothing shows whether one for a hidden card tells it apart");
  if (words.length !== first.length) return text;
  return words.map((word, i) => (first[i] === second[i] || tells(word, first[i]!, second[i]!) ? word : first[i])).join("");
}

/** `got` with what differs between `a` and `b`, two answers to the same question: a time or the ID of a request says nothing. */
function masked(got: unknown, a: unknown, b: unknown): unknown {
  if (JSON.stringify(a) === JSON.stringify(b) || typeof got !== typeof a) return got;
  if (typeof got === "string" && typeof a === "string" && typeof b === "string") return maskedText(got, a, b);
  const isObject = (value: unknown): value is Out => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(got) || !isObject(a) || !isObject(b)) return a;
  return Object.fromEntries(Object.keys({ ...got, ...a, ...b }).map((member) => [member, masked(got[member], a[member], b[member])]));
}

/** So often `hidden` compares before it fails: two random IDs can be alike by chance, and the third not. */
const TRIES = 3;

/** Fails unless `get_card` refuses this check's card `name` to `by` just as it refuses a card that does not exist. */
async function hidden(c: Ctx, by: Agent, name: string, note: string): Promise<void> {
  const ask = async (name: string, note: string): Promise<Out> => {
    const card = c.card(name);
    return JSON.parse(JSON.stringify(c.refused(await show(c, by, name, note), "unknown_card", { card })).replaceAll(card, "(its ID)"));
  };
  for (let n = 1; ; n++) {
    // The hidden one in the middle: a time that is the same before and after it is the same in it too.
    const [none, got, other] = [await ask("none", "no card"), await ask(name, note), await ask("nil", "no card")];
    try {
      return c.equal(masked(got, none, other), none, `the refusal to the ${by.role} for a card that is hidden (${note}), beside the one for no card`);
    } catch (e) {
      if (!(e instanceof Failed) || n === TRIES) throw e;
    }
  }
}

/** One page of `list_cards`, from this check's first card on. */
const list = async (c: Ctx, by: Agent, args: object = {}): Promise<{ cards: Out[]; next?: string }> =>
  c.ok(await c.call(by, "list_cards", { after: c.card(""), limit: 200, ...args })) as { cards: Out[]; next?: string };

/** This check's cards that `list_cards` shows, from as many pages as have them: a server may end a page early. */
async function listed(c: Ctx, by: Agent, args: object = {}): Promise<Out[]> {
  const own = c.card("");
  const found: Out[] = [];
  let after = own;
  for (let page = 0; page < MOST_PAGES; page++) {
    const { cards, next } = await list(c, by, { after, ...args });
    const mine = cards.filter(({ id }) => id.startsWith(own));
    found.push(...mine);
    if (next === undefined || mine.length < cards.length) break;
    after = next;
  }
  return found;
}

/** Every state that a card can have (section 6.1). */
const STATES = ["submitted", "working", "input-required", "completed", "failed", "canceled", "rejected"];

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
      await hidden(c, W, "d", "before the card is ready");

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
      await create(c, L, "held");
      const { card } = await claim(c, W, "held", 1);
      await hidden(c, R, "held", "a card of others");
      c.ok(await move(c, W, "held", card, "completed"));
      await hidden(c, R, "held", "a card of others that is over");
      await hidden(c, W, "held", "a card that it held");
      // A card is its owner's, and not that of the agent who made it.
      const handoff = c.envelope("card.handoff", "@board", { to: W.id }, { card: { id: await create(c, L, "given"), generation: 1 } });
      await claim(c, R, "given", c.ok(await c.send(L, handoff)).card.generation);
      c.equal(c.ok(await show(c, W, "given")).owner, W.id, "the owner of a card that was handed off");
      await hidden(c, L, "given", "a card that it has handed off");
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
      // As its card.expire leaves it, whether the board has written that by now or not. The worker is no longer its holder, but may claim it.
      const free = { id, state: "submitted", generation: 3, lease_epoch: 1, owner: L.id, title: "a", prerequisites: [] };
      for (const agent of [R, W, L]) {
        c.equal(c.ok(await show(c, agent, "a", "after its lease")), free, `the card after its lease, as the ${agent.role} sees it`);
        const { cards } = c.ok(await c.call(agent, "ready", { limit: 200 }));
        c.equal(cards.find((other: Out) => other.id === id)?.generation, free.generation, `the generation of the card in ready for the ${agent.role}`);
      }
      await claim(c, R, "a", free.generation);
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
      c.refused(await c.send(L, c.create("a")), "card_exists");
      const { supported } = c.refused(await c.send(L, c.envelope("message", W, {}, { v: 999 }), { note: "with v 999" }), "unsupported_version").details;
      if (!Array.isArray(supported) || !supported.includes(1)) throw new Failed(`unsupported_version: details.supported has no 1: ${c.short(JSON.stringify(supported) ?? "nothing")}`);
      const { epoch, cursor } = c.ok(await c.call(L, "inbox"));
      c.refused(await c.call(L, "ack", { epoch: "0".repeat(26), through: cursor }, { note: "with another epoch" }), "stale_epoch", { current: epoch });
      // What stands before the tools may refuse these two by itself, so it has no code then.
      const wrong: [code: string, note: string, more: object, status: number[]][] = [
        ["wrong_board", "for a board that does not exist", { board: "0".repeat(26) }, [401, 403, 404]],
        ["too_large", "with 300,000 characters", { payload: { text: "x".repeat(300_000) } }, [413]],
      ];
      for (const [code, note, more, statuses] of wrong) {
        const { status, call } = await c.raw(L, "send", argsOf(JSON.stringify({ ...c.envelope("message", W), ...more })), note);
        // A token may be good for the test board alone (section 7, step 1).
        if (call && !(code === "wrong_board" && call.error && call.out.error === "unauthenticated")) c.refused(call, code);
        if (!call && !statuses.includes(status)) throw otherStatus(status, `send by the lead (${note}): wanted ${code}, got HTTP ${status} without a tool result`);
      }

      for (const { tool, error, retry, wanted } of c.seen.refusals) {
        // A token that ran out while the call was held is good again in the next one.
        if (tool === "inbox" && error === "unauthenticated" && retry === "same") continue;
        c.equal(retry, wanted, `${tool}: ${error} with details.retry`);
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
      const row = ({ action, resource }: OwnEdge) => `${action} ${resource}`;
      const other: string[] = [];
      for (const agent of c.agents) {
        const out = c.ok(await c.call(agent, "whoami")) as { agent: string; board: string; edges: OwnEdge[]; complete: boolean };
        c.equal({ agent: out.agent, board: out.board }, { agent: agent.id, board: c.board }, `whoami of the ${agent.role}`);
        // This holds for any policy.
        if (out.edges.some((edge, i) => i > 0 && compareEdges(out.edges[i - 1]!, edge) >= 0)) throw new Failed(`the edges of the ${agent.role}: whoami has them out of order, or one twice: ${out.edges.map(row).join(", ")}`);
        const { missing, extra } = edgeDiff(ids, agent.id, out);
        const rows = [...missing.map((e) => `lacks ${row(e)}`), ...extra.map((e) => `has ${row(e)}, which is not in the policy of the test`)];
        if (rows.length > 0) other.push(`the edges of the ${agent.role}: whoami ${rows.join(", ")}`);
        else if (!out.complete) other.push(`whoami of the ${agent.role} says that its list is not complete`);
        else if (agent === W && !out.edges.some(({ resource }) => resource === "*")) other.push("the policy has a row for each agent in place of the *, so nothing shows how whoami returns one");
      }
      if (other.length === 0) return;
      // The guard has seen the right rows. Without them only the operator knows what the policy is.
      const isWrong = !c.options.policyIsSet && other.some((text) => text.startsWith("the edges"));
      throw isWrong ? new Failed(other.join(". ")) : new NotChecked("needs_setup", other.join(". "));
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
      const every = ["canceled", "done", "failed", "given", "handed", "held", "input", "open", "passed", "rejected", "review", "reviewed", "waits", "workers"];
      // The lead makes one card for the worker, and the worker one that it hands to the lead.
      const ofWorker = ["given", "workers"];
      const payload: Record<string, object> = { given: { owner: W.id }, held: { reviewer: R.id }, review: { reviewer: R.id }, reviewed: { reviewer: R.id, body: { note: "n" } }, waits: waitsOn(c, "block", "open") };
      for (const name of every) await create(c, ["handed", "workers"].includes(name) ? W : L, name, payload[name]);
      c.ok(await c.send(W, c.envelope("card.handoff", "@board", { to: L.id }, { card: { id: c.card("handed"), generation: 1 } })));
      await claim(c, W, "passed", 1, LEAST_MS);
      const over = performance.now() + OVER_MS;
      await claim(c, W, "held", 1);
      await claimAnd(c, W, "done", 1, "completed");
      await claimAnd(c, W, "failed", 1, "failed");
      for (const [name, awaiting] of [["input", "input"], ["review", "review"]] as const) {
        const { card } = await claim(c, W, name, 1);
        c.ok(await move(c, W, name, card, "input-required", { awaiting }));
      }
      for (const to of ["canceled", "rejected"]) c.ok(await move(c, L, to, { generation: 1 }, to));
      await c.sleep(Math.max(0, over - performance.now()));

      const own = c.card("");
      // Only the lead sees a card that waits or is over, and the outsider may claim none.
      const table: [agent: Agent, seen: string[], roles: Record<string, string[]>][] = [
        [L, every, { owner: every.filter((name) => !ofWorker.includes(name)), reviewer: [], holder: [], ready: ["given", "handed", "open", "passed", "reviewed", "workers"] }],
        [W, ["given", "handed", "held", "input", "open", "passed", "reviewed", "workers"], { owner: ofWorker, reviewer: [], holder: ["held", "input"], ready: ["given", "handed", "open", "passed", "reviewed", "workers"] }],
        [R, ["given", "handed", "held", "open", "passed", "review", "reviewed", "workers"], { owner: [], reviewer: ["held", "review", "reviewed"], holder: [], ready: ["given", "handed", "open", "passed", "workers"] }],
        [O, [], { owner: [], reviewer: [], holder: [], ready: [] }],
      ];
      const look = async ([agent, seen, roles]: (typeof table)[number]) => {
        const names = async (args?: object) => (await listed(c, agent, args)).map(({ id }) => id.slice(own.length));
        const cards: Out[] = [];
        for (const name of every) {
          const call = await show(c, agent, name);
          if (seen.includes(name)) cards.push(c.ok(call));
          else c.refused(call, "unknown_card");
        }
        const shown = await listed(c, agent);
        c.equal(shown.map(({ id }) => id), cards.map(({ id }) => id), `the cards that list_cards shows to the ${agent.role}, beside get_card`);
        for (const [i, card] of cards.entries()) {
          c.equal(shown[i], Object.fromEntries(LISTED.flatMap((member) => (card[member] === undefined ? [] : [[member, card[member]]]))), `card ${card.id} in the list of the ${agent.role}`);
        }
        for (const [role, want] of Object.entries(roles)) c.equal(await names({ role }), want, `the cards that list_cards shows to the ${agent.role} by role ${role}`);
        c.equal(await ready(c, agent), roles.ready, `the cards that ready lists to the ${agent.role}`);
        for (const state of STATES) {
          const want = cards.filter((card) => card.state === state).map(({ id }) => id.slice(own.length));
          c.equal(await names({ state }), want, `the cards that list_cards shows to the ${agent.role} by state ${state}`);
        }
        if (agent === R) c.equal(await names({ role: "reviewer", state: "submitted" }), ["reviewed"], "the cards that list_cards shows to the reviewer by role and state");
      };
      await together(table.map(look));
    },
  },
  "26.pages": {
    item: 26,
    title: "The pages of list_cards have every card once, in order",
    spec: "11, list_cards",
    async run(c) {
      const { L, W } = c;
      for (const name of ["b", "T10", "T2", "a", "T1"]) await create(c, L, name);
      // The lead may claim these two, so it sees them, but they are not its own. Together they fill a page.
      for (const name of ["T12", "T11"]) await create(c, W, name);
      const page = async (after: string, more: object) => {
        const { cards, next } = await list(c, L, { limit: 2, after, ...more });
        return { ids: cards.map(({ id }) => id as string), next };
      };
      const walk = async (names: string[], more: object, what: string) => {
        const order = names.map((name) => c.card(name));
        const found: string[] = [];
        for (let after = c.card(""); ; ) {
          const { ids, next } = await page(after, more);
          found.push(...ids);
          c.equal(found.slice(0, order.length), order.slice(0, found.length), `the cards on the pages of list_cards${what} so far`);
          if (found.length >= order.length) return;
          // A page may have fewer cards than it could, but not none.
          c.equal(next, ids.at(-1) ?? "the ID of a card", `next, on a page of list_cards${what} that more cards follow`);
          after = next!;
        }
      };
      await walk(["T1", "T10", "T2", "a", "b"], { role: "owner" }, " by role owner");
      await walk(["T1", "T10", "T11", "T12", "T2", "a", "b"], {}, "");
      // Cards of other checks and runs can come after the last one. Those are over, but for one that could not be canceled.
      const last = await page(c.card("a"), { role: "owner", state: "submitted" });
      c.equal(last.ids[0], c.card("b"), "the last open card of list_cards");
      if (last.ids.length === 1) c.equal(last.next, undefined, "next, on the last page of list_cards");
      const between = await page(c.card("T13"), { role: "owner" });
      c.equal(between.ids[0], c.card("T2"), "the first card after an ID that no card has");
    },
  },
} satisfies Record<string, CheckDef>;
