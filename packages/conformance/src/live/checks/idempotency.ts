// Items 4 to 6 of section 16: a message ID names one envelope for good. The
// same envelope again gets its first receipt, and another one a conflict.

import type { Value } from "@caravanserai/jcs";
import { H } from "../../verify";
import type { Agent, Call, Out } from "../agent";
import type { CheckDef, Ctx, Envelope } from "../context";
import { Failed, NotChecked } from "../outcome";
import { claim, create, LEAST_MS, SHORT_MS } from "./steps";

/** `call` must give the receipt `first`, in every byte of its canonical form. */
const sameReceipt = (c: Ctx, call: Call, first: Out, what: string) => c.equal(c.ok(call), first, `the receipt of ${what}`);

/** The envelope that a tool builds (section 11). */
const built = (c: Ctx, message_id: string, kind: string, card: object, payload: object): Envelope => ({ v: 1, board: c.board, message_id, recipient: "@board", kind, card, payload });

export const idempotency = {
  "4.payload": {
    item: 4,
    title: "The same message ID with another envelope is a conflict, and for each sender it is another ID",
    spec: "7 step 4 and 10",
    async run(c) {
      const { L, W } = c;
      const card = { id: await create(c, L, "a") };
      const envelope = c.envelope("message", W, { a: 1 });
      const first = c.ok(await c.send(L, envelope));
      c.equal(first.envelope, await H({ ...envelope, sender: L.id } as unknown as Value), "the envelope hash in the receipt");
      const others: [note: string, change: object][] = [
        ["another payload", { payload: { a: 2 } }],
        ["another kind", { kind: "assign" }],
        ["a card", { card }],
        ["a reply_to", { reply_to: c.mid() }],
      ];
      for (const [note, change] of others) c.refused(await c.send(L, { ...envelope, ...change }, { note: `a used message ID and ${note}` }), "conflict", { stored: first.envelope });
      // Two agents that use one ID have two envelopes.
      const { message_id } = envelope;
      const own = c.ok(await c.send(W, { ...c.envelope("message", L), message_id }, { note: "a message ID that the lead has used" }));
      c.equal({ sender: own.sender, seq: own.seq }, { sender: W.id, seq: first.seq + 1 }, "the receipt of the worker for a message ID that the lead has used");
      sameReceipt(c, await c.send(L, envelope), first, "the lead's envelope again, after the worker has used its message ID");
    },
  },
  "4.recipient": {
    item: 4,
    title: "With another recipient too, before the edge check",
    spec: "7 step 4 and 10",
    async run(c) {
      const { L, W, R, O } = c;
      const envelope = c.envelope("message", W);
      const { envelope: stored } = c.ok(await c.send(L, envelope));
      // The lead has an edge to neither.
      for (const agent of [R, O]) c.refused(await c.send(L, { ...envelope, recipient: agent.id }, { note: "a used message ID" }), "conflict", { stored });
    },
  },
  "4.tool": {
    item: 4,
    title: "A tool call with a used message ID and other arguments is a conflict",
    spec: "7 step 4, 10 and 11",
    async run(c) {
      const { L, W } = c;
      const card_id = await create(c, L, "a");
      const used = { message_id: c.mid(), card_id };
      const { envelope: stored, card } = c.ok(await c.call(W, "claim", { ...used, generation: 1, lease_ms: 60_000 }));
      const others: [note: string, args: object][] = [
        ["another lease_ms", { generation: 1, lease_ms: 30_000 }],
        ["no lease_ms", { generation: 1 }],
        ["the new generation", { generation: card.generation, lease_ms: 60_000 }],
      ];
      for (const [note, args] of others) c.refused(await c.call(W, "claim", { ...used, ...args }, { note: `a used message ID and ${note}` }), "conflict", { stored });
    },
  },

  "5.send": {
    item: 5,
    title: "The same envelope again gives the first receipt",
    spec: "3.3 and 7 step 4",
    async run(c) {
      const { L, W } = c;
      const envelope = c.envelope("message", W, { text: "hello", n: 1 });
      const first = c.ok(await c.send(L, envelope));
      sameReceipt(c, await c.send(L, envelope), first, "the same envelope again");
      const turned = Object.fromEntries(Object.entries({ ...envelope, payload: { n: 1, text: "hello" } }).reverse()) as Envelope;
      sameReceipt(c, await c.send(L, turned), first, "the same envelope with its members in another order");
      sameReceipt(c, await c.send(L, { ...envelope, sender: L.id }), first, "the same envelope with its sender");
      const next = c.envelope("message", W);
      c.equal(c.ok(await c.send(L, next)).seq, first.seq + 1, "the seq of the next write");
      c.equal((await c.drain(W)).map((item) => item.envelope.message_id), [envelope.message_id, next.message_id], "the messages in the inbox of the worker");
    },
  },
  "5.tools": {
    item: 5,
    title: "A tool call again gives the first receipt, also through send",
    spec: "7 step 4 and 11",
    async run(c) {
      const { L, W } = c;
      const [a, b] = [await create(c, L, "a"), await create(c, L, "b")];
      const [m1, m2, m3, m4] = [c.mid(), c.mid(), c.mid(), c.mid()];
      const link = c.ok(await c.call(L, "link", { message_id: m1, card_id: a, generation: 1, prerequisite: b }));
      const inTime = c.lease(SHORT_MS);
      const claimed = { message_id: m2, card_id: b, generation: 1, lease_ms: SHORT_MS };
      const claim = c.ok(await c.call(W, "claim", claimed));
      const { generation, lease_epoch } = claim.card;
      const beaten = { message_id: m3, card_id: b, lease_epoch };
      const beat = c.ok(inTime(await c.call(W, "heartbeat", beaten)));
      const done = c.ok(await c.call(W, "transition", { message_id: m4, card_id: b, generation, lease_epoch, to: "completed" }));

      // The card is over now, so as new writes all of these would be refused.
      const again: [by: Agent, envelope: Envelope, first: Out][] = [
        [L, built(c, m1, "card.link", { id: a, generation: 1 }, { prerequisite: b }), link],
        [W, built(c, m2, "card.claim", { id: b, generation: 1 }, { lease_ms: SHORT_MS }), claim],
        [W, built(c, m3, "card.heartbeat", { id: b, lease_epoch }, {}), beat],
        [W, built(c, m4, "card.transition", { id: b, generation, lease_epoch }, { to: "completed" }), done],
      ];
      for (const [by, envelope, first] of again) sameReceipt(c, await c.send(by, envelope), first, `the ${envelope.kind} again through send`);
      sameReceipt(c, await c.call(W, "claim", claimed), claim, "the claim again");
      sameReceipt(c, await c.call(W, "heartbeat", beaten), beat, "the heartbeat again");
    },
  },

  "6.limited": {
    item: 6,
    title: "At a limit the same call still gives its first receipt",
    spec: "7 steps 4 and 5",
    async run(c) {
      const { L, W } = c;
      const card_id = await create(c, L, "a");
      const inTime = c.lease(LEAST_MS);
      const { card } = await claim(c, W, "a", 1, LEAST_MS);
      // A heartbeat right after the claim could itself meet the limit.
      await c.sleep(150);
      const beat = () => ({ message_id: c.mid(), card_id, lease_epoch: card.lease_epoch, lease_ms: 60_000 });
      const h1 = beat();
      const first = c.ok(inTime(await c.call(W, "heartbeat", h1)));
      // The limit is what this is about, so it is not waited out.
      const second = await c.call(W, "heartbeat", beat(), { waits: false });
      if (!second.error) throw new NotChecked("not_offered", "the server does not limit heartbeats");
      c.refused(second, "rate_limited");
      const repeated = await c.call(W, "heartbeat", h1, { waits: false });
      if (repeated.error) throw new Failed(`the heartbeat again at the limit: wanted its first receipt, got ${repeated.out.error}`);
      sameReceipt(c, repeated, first, "the heartbeat again at the limit");
      // The limit must still have been there, or this shows nothing.
      const third = await c.call(W, "heartbeat", beat(), { waits: false });
      if (!third.error) throw new NotChecked("not_reached", "the limit for heartbeats was over before the heartbeat was sent again");
      c.refused(third, "rate_limited");
    },
  },
} satisfies Record<string, CheckDef>;
