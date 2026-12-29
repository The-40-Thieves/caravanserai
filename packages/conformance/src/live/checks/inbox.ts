// Items 16 and 27 of section 16: how an agent hears of a delivery, by a wake
// event or by an inbox call that waits. Events may be lost, and a server need
// not hold a call, so neither is a failure.

import { checkEvent } from "../../schemas";
import type { Agent, Out } from "../agent";
import { pathOf } from "../args";
import { type CheckDef, type Ctx, type Item, together } from "../context";
import type { Stream } from "../net";
import { Failed, messageOf, NotApplicable, NotChecked } from "../outcome";
import { claim, create, LONG_MS, SHORT_MS } from "./steps";

/** A frame of the partyline protocol, or undefined for any other text. */
function frameOf(text: string | undefined): { t?: unknown; event?: Out } | undefined {
  try {
    return text === undefined ? undefined : (JSON.parse(text) ?? undefined);
  } catch {
    return undefined;
  }
}

/** Do `run` with the wake stream of `agent`, once that has said hello. */
async function listening(c: Ctx, agent: Agent, run: (stream: Stream) => Promise<void>): Promise<void> {
  const { wakeUrl } = c.options;
  if (wakeUrl === undefined) throw new NotChecked("needs_setup", "needs the address of the wake stream");
  const url = new URL(wakeUrl);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${encodeURIComponent(agent.id)}`;
  url.searchParams.set("v", "1");
  const { callMs } = c.net.limits;
  const stream = c.net.stream(url, { authorization: `Bearer ${agent.token}` });
  try {
    const first = await stream.next(callMs);
    if (first === undefined && stream.ended === undefined) throw new NotChecked("not_reached", `the wake stream said nothing in ${callMs / 1000} s`);
    if (frameOf(first)?.t !== "hello") throw new NotChecked("not_offered", `there is no wake stream at ${pathOf(wakeUrl, c.board)} (${stream.ended ?? "it does not begin with hello"}). If it is elsewhere, give --wake-url`);
    await run(stream);
  } finally {
    stream.close();
  }
}

/**
 * Wait for the event of the delivery `want`, which `agent` has read. Others
 * may come before it, also a second time, but each must name a delivery to
 * the agent: a write without one has no event.
 */
async function heard(c: Ctx, stream: Stream, agent: Agent, want: Item): Promise<void> {
  const { wakeMs } = c.net.limits;
  const end = performance.now() + wakeMs;
  for (;;) {
    const text = await stream.next(Math.max(0, end - performance.now()));
    if (text === undefined) throw new NotChecked("not_offered", `the wake event did not come in ${wakeMs / 1000} s${stream.ended === undefined ? "" : ` (${stream.ended})`}, and a server may lose one`);
    const frame = frameOf(text);
    if (frame?.t !== "event") continue;
    try {
      checkEvent(frame.event);
    } catch (e) {
      throw new Failed(messageOf(e));
    }
    const { board, recipient, epoch, seq, dseq, kind, card } = frame.event!;
    c.equal({ board, recipient }, { board: c.board, recipient: agent.id }, `a wake event on the stream of the ${agent.role}`);
    // What the agent read before the run began is not known here.
    if (dseq <= agent.start) continue;
    const read = agent.deliveries.get(dseq);
    if (read === undefined || read.seq !== seq || read.kind !== kind) throw new Failed(`a wake event for ${kind} with seq ${seq} and dseq ${dseq}, which the ${agent.role} has not in its inbox`);
    const what = `the wake event with dseq ${dseq}, beside the inbox of the ${agent.role}`;
    c.equal(epoch, read.epoch, `${what}, member epoch`);
    // The schema does not ask for a card.
    if (card !== undefined) c.equal(card, read.card, `${what}, member card`);
    if (dseq === want.dseq) return;
  }
}

/** Send the lead a message from the worker about its card, and read it. Returns its delivery. */
async function tell(c: Ctx): Promise<Item> {
  const envelope = c.envelope("message", c.L, {}, { card: { id: c.card("a") } });
  c.ok(await c.send(c.W, envelope));
  const item = (await c.drain(c.L)).find((i) => i.envelope.message_id === envelope.message_id);
  if (item === undefined) throw new Failed("the message of the worker is not in the inbox of the lead");
  return item;
}

/** Have the worker claim this check's card, which has a reviewer. Returns what sends its heartbeat, which makes the lease long, so that it cannot pass and make a delivery of its own. */
async function holding(c: Ctx): Promise<() => Promise<Out>> {
  const { L, W, R } = c;
  const card_id = await create(c, L, "a", { reviewer: R.id });
  const inTime = c.lease(SHORT_MS);
  const { card } = await claim(c, W, "a", 1, SHORT_MS);
  return async () => c.ok(inTime(await c.call(W, "heartbeat", { card_id, lease_epoch: card.lease_epoch, lease_ms: LONG_MS })));
}

/** Much longer than HELD_MS. */
const WAIT_MS = 20_000;
/** An answer that takes so much longer than one without a wait was held, when that happens twice in a row. */
const HELD_MS = 1_500;
/** An answer that takes so much longer than one without a wait may have been held. */
const WAITED_MS = 200;
/** So often in a row a call that waited may come back early, just when the delivery comes and without it. */
const EARLY = 3;

/** A page of the worker's inbox. */
const page = async (c: Ctx, args: object = {}): Promise<Out> => c.ok(await c.call(c.W, "inbox", { ...args }, { note: JSON.stringify(args) }));

/** The same, from a call that must not be held. */
async function soon(c: Ctx, args: object): Promise<Out> {
  for (let again = false; ; again = true) {
    await page(c);
    const plain = c.W.took;
    const out = await page(c, args);
    if (c.W.took < plain + HELD_MS) return out;
    if (again) throw new Failed(`inbox by the worker (${JSON.stringify(args)}): the answer took ${Math.round(c.W.took)} ms, and ${Math.round(plain)} ms without a wait, with a delivery there from the start`);
  }
}

/** Send the worker a message. */
const post = async (c: Ctx): Promise<Out> => c.ok(await c.send(c.L, c.envelope("message", c.W)));

/** Ends a check that needs a server whose inbox takes `wait_ms`. */
async function needsWait({ W }: Ctx): Promise<void> {
  if (!(await W.takes("inbox", "wait_ms"))) throw new NotApplicable("the server does not list wait_ms");
}

export const inbox = {
  "16.heartbeat": {
    item: 16,
    title: "A heartbeat has a receipt and no delivery",
    spec: "9.1",
    async run(c) {
      const beat = await holding(c);
      // Both would hear of another write on the card.
      const others = [c.L, c.R];
      const before: number[] = [];
      for (const agent of others) {
        await c.drain(agent);
        before.push(c.ok(await c.call(agent, "inbox")).cursor);
      }
      await beat();
      for (const [i, agent] of others.entries()) {
        const { message_id } = c.ok(await c.send(c.W, c.envelope("message", agent)));
        const { items } = c.ok(await c.call(agent, "inbox"));
        c.equal(items.map((item: Item) => item.envelope.message_id), [message_id], `the inbox of the ${agent.role} after a heartbeat and a message`);
        // One that the server keeps to itself would leave a gap.
        c.equal(items[0].dseq, before[i]! + 1, `the dseq of the message to the ${agent.role} after a heartbeat`);
      }
    },
  },
  "16.wake": {
    item: 16,
    title: "A delivery has a wake event",
    spec: "9.3",
    async run(c) {
      const { L } = c;
      await create(c, L, "a");
      await listening(c, L, async (stream) => heard(c, stream, L, await tell(c)));
    },
  },
  "16.wake-refused": {
    item: 16,
    title: "A refused write and a heartbeat have no wake event",
    spec: "9.1 and 9.3",
    async run(c) {
      const { L, O } = c;
      const beat = await holding(c);
      await c.drain(L);
      // A host may refuse the heartbeat before this. A stream need not last long, so the wait comes first.
      await c.sleep(SHORT_MS / 10);
      await listening(c, L, async (stream) => {
        c.refused(await c.send(O, c.envelope("message", L)), "no_edge");
        await beat();
        await heard(c, stream, L, await tell(c));
      });
    },
  },

  "27.arrives": {
    item: 27,
    title: "A delivery that comes during the wait is returned",
    spec: "11, inbox",
    async run(c) {
      await needsWait(c);
      const { W } = c;
      const { arriveMs } = c.net.limits;
      let late = 0;
      for (let n = 1; ; n++) {
        await page(c);
        const plain = W.took;
        const send = async () => {
          // The call that waits is with the server by then. Not always after the same time: a server may hold no call for longer than that.
          await c.sleep(plain + 300 * n);
          const from = performance.now();
          const { message_id } = await post(c);
          return { message_id, from, at: performance.now() };
        };
        const wait = async () => {
          const answers: { out: Out; asked: number; at: number }[] = [];
          for (const end = performance.now() + arriveMs; ; await c.sleep(100)) {
            const out = await page(c, { wait_ms: WAIT_MS });
            answers.push({ out, asked: W.asked, at: W.asked + W.took });
            // An early answer with nothing new is allowed.
            if (out.items.length > 0 || performance.now() >= end) return answers;
          }
        };
        const both = [send(), wait()] as const;
        await together<unknown>([...both]);
        const [sent, answers] = [await both[0], await both[1]];
        const { out } = answers.at(-1)!;
        const what = `the page of an inbox call that waited${answers.length > 1 ? ", after others" : ""}`;
        for (const answer of [...answers.filter(({ asked }) => asked >= sent.at), answers.at(-1)!]) c.equal(answer.out.items.map((i: Item) => i.envelope.message_id), [sent.message_id], what);
        c.equal(out, await page(c), "the page of the inbox call that waited, beside one without a wait");
        // How long each call was held with the delivery there. An empty page that comes late was held too.
        const ms = Math.max(...answers.map(({ asked, at }) => at - Math.max(asked, sent.at)));
        late = ms < plain + HELD_MS ? 0 : late + 1;
        // Its page may be older than the delivery that ended its wait. Or the server has answered early, which it may do for any reason.
        const isOld = answers.some(({ out, asked, at }) => out.items.length === 0 && asked < sent.from && at > sent.from && at - asked > plain + WAITED_MS);
        if (late === 0 && !isOld) return;
        if (late === 2) throw new Failed(`an inbox call that waited was held for ${Math.round(ms)} ms after the delivery was there, and one without a wait took ${Math.round(plain)} ms`);
        if (n === EARLY) throw new NotChecked("not_offered", `each call that waited when the delivery came gave a page without it, ${EARLY} times in a row. A server may answer early, but a page that it read before the wait is wrong, and the two look the same`);
        await c.drain(W);
      }
    },
  },
  "27.not-held": {
    item: 27,
    title: "A call is not held while something new is there",
    spec: "11, inbox",
    async run(c) {
      await needsWait(c);
      await post(c);
      await post(c);
      const all = await page(c);
      c.equal(await soon(c, { wait_ms: WAIT_MS }), all, "the page with a wait, beside one without");
      // Also when the page has no room for what is new.
      const seen = all.items[0]?.dseq ?? 0;
      c.equal(await soon(c, { wait_ms: WAIT_MS, seen, limit: 1 }), await page(c, { limit: 1 }), "a page of one with a wait and seen, beside one without");
    },
  },
  "27.same-page": {
    item: 27,
    title: "wait_ms and seen change nothing on the page",
    spec: "11, inbox",
    async run(c) {
      await needsWait(c);
      const empty = await page(c);
      c.equal(empty.items, [], "the items of an empty inbox");
      for (const wait_ms of [0, 300]) c.equal(await page(c, { wait_ms }), empty, `an empty page with a wait_ms of ${wait_ms}`);
      await post(c);
      const one = await page(c);
      const seen = one.items[0]?.dseq ?? 0;
      for (const args of [{ seen }, { wait_ms: 300, seen }]) c.equal(await page(c, args), one, `the page with ${JSON.stringify(args)}, beside one without`);
    },
  },
  "27.range": {
    item: 27,
    title: "A wait_ms or seen out of range is refused by name",
    spec: "11, inbox, and 10",
    async run(c) {
      await needsWait(c);
      const wrong: [path: string, args: object][] = [
        ...[-1, 1.5, 50_001, "5"].map((wait_ms): [string, object] => ["wait_ms", { wait_ms }]),
        // The last one is 2^53.
        ...[-1, 1.5, "5", 9_007_199_254_740_992].map((seen): [string, object] => ["seen", { wait_ms: 1, seen }]),
      ];
      for (const [path, args] of wrong) c.refused(await c.call(c.W, "inbox", { ...args }, { note: JSON.stringify(args) }), "bad_request", { path });
    },
  },
  "27.unlisted": {
    item: 27,
    title: "A server that does not list wait_ms refuses it by name",
    spec: "11, inbox, and 15.2",
    async run(c) {
      if (await c.W.takes("inbox", "wait_ms")) throw new NotApplicable("the server lists wait_ms");
      c.refused(await c.call(c.W, "inbox", { wait_ms: 1 }, { note: "with wait_ms, which its tool list does not have" }), "bad_request", { path: "wait_ms" });
      await page(c);
    },
  },
} satisfies Record<string, CheckDef>;
