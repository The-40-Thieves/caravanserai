// Item 8 of section 16: which message a reply and a cancel may name. A wrong
// one is refused with its reason, stores nothing, and closes nothing.

import type { Agent } from "../agent";
import type { CheckDef, Ctx, Envelope } from "../context";

/** A reply to the message `to` of the lead. */
const reply = (c: Ctx, kind: "progress" | "result" | "message", to: string | undefined, status = "completed"): Envelope =>
  c.envelope(kind, c.L, kind === "result" ? { status } : {}, to === undefined ? {} : { reply_to: to });

/** Send an envelope that must commit. Returns its message ID. */
async function sent(c: Ctx, by: Agent, envelope: Envelope): Promise<string> {
  c.ok(await c.send(by, envelope));
  return envelope.message_id;
}

const assign = (c: Ctx, to: Agent): Promise<string> => sent(c, c.L, c.envelope("assign", to));

/** Each of the envelopes that `by` sends must be refused for its reason, and store nothing. */
async function refuses(c: Ctx, by: Agent, details: { reason: string; retry?: string }, wrong: [envelope: Envelope, note: string][]): Promise<void> {
  const mark = await c.mark();
  for (const [envelope, note] of wrong) c.refused(await c.send(by, envelope, { note }), "invalid_reply", details);
  await mark.nothingStored(wrong.map(([{ message_id }]) => ({ by, message_id })));
}

/** The agent `by` can still answer the lead's assign `work`. */
async function answers(c: Ctx, by: Agent, work: string): Promise<void> {
  c.ok(await c.send(by, reply(c, "result", work), { note: "after the refusals" }));
}

export const replies = {
  "8.missing": {
    item: 8,
    title: "A reply that names no message is refused",
    spec: "5.3 rule 0",
    async run(c) {
      const { W } = c;
      const work = await assign(c, W);
      await refuses(c, W, { reason: "missing" }, [
        [reply(c, "result", undefined), "without reply_to"],
        [reply(c, "progress", undefined), "without reply_to"],
      ]);
      await answers(c, W, work);
    },
  },
  "8.not-found": {
    item: 8,
    title: "A reply to a message that its recipient never sent is refused",
    spec: "5.3 rule 1",
    async run(c) {
      const { L, W } = c;
      const work = await assign(c, W);
      const own = await sent(c, W, c.envelope("message", L));
      await refuses(c, W, { reason: "not_found" }, [
        [reply(c, "result", c.mid()), "to an ID that nobody used"],
        [reply(c, "result", own), "to a message of its own"],
        [reply(c, "message", c.mid()), "to an ID that nobody used"],
      ]);
      await answers(c, W, work);
    },
  },
  "8.not-addressed": {
    item: 8,
    title: "A reply to a message for someone else is refused",
    spec: "5.3 rule 2",
    async run(c) {
      const { W, R } = c;
      const work = await assign(c, R);
      await refuses(c, W, { reason: "not_addressed" }, [
        [reply(c, "result", work), "to an assign for the reviewer"],
        [reply(c, "message", work), "to an assign for the reviewer"],
      ]);
      await answers(c, R, work);
    },
  },
  "8.kind-mismatch": {
    item: 8,
    title: "A result or progress for what is no assign is refused",
    spec: "5.3 rule 3",
    async run(c) {
      const { L, W } = c;
      const note = await sent(c, L, c.envelope("message", W));
      const work = await assign(c, W);
      const cancel = await sent(c, L, c.envelope("cancel", W, { target: work }));
      await refuses(c, W, { reason: "kind_mismatch" }, [
        [reply(c, "result", note), "to a message"],
        [reply(c, "progress", note), "to a message"],
        [reply(c, "result", cancel), "to a cancel"],
      ]);
      await answers(c, W, work);
    },
  },
  "8.closed": {
    item: 8,
    title: "Nothing follows the result",
    spec: "5.3 rule 4 and 10",
    async run(c) {
      const { W } = c;
      const wrong: [Envelope, string][] = [];
      // Each status closes the assign.
      for (const status of ["completed", "failed", "canceled", "rejected"]) {
        const work = await assign(c, W);
        await sent(c, W, reply(c, "result", work, status));
        for (const kind of ["result", "progress"] as const) wrong.push([reply(c, kind, work), `after the result ${status}`]);
      }
      await refuses(c, W, { reason: "closed", retry: "no" }, wrong);
    },
  },
  "8.cancel-target": {
    item: 8,
    title: "A cancel names an open assign from its sender to its recipient",
    spec: "5.1",
    async run(c) {
      const { L, W, R } = c;
      const cancel = (target?: string) => c.envelope("cancel", W, target === undefined ? {} : { target });
      const message = await sent(c, L, c.envelope("message", W));
      const elsewhere = await assign(c, R);
      const foreign = await sent(c, R, c.envelope("assign", W));
      const done = await assign(c, W);
      await sent(c, W, reply(c, "result", done));
      const open = await assign(c, W);
      await sent(c, L, cancel(open));
      await refuses(c, L, { reason: "cancel_target" }, [
        [cancel(), "without a target"],
        [cancel(c.mid()), "of an ID that nobody used"],
        [cancel(message), "of a message"],
        [cancel(elsewhere), "of an assign to the reviewer"],
        [cancel(foreign), "of an assign from the reviewer"],
        [cancel(done), "of an assign that has its result"],
      ]);
      c.ok(await c.send(L, cancel(open), { note: "a second time" }));
      await answers(c, W, open);
    },
  },
} satisfies Record<string, CheckDef>;
