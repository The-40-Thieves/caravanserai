// Items 1 to 3 of section 16: who the sender is, and which edges let it write.

import type { CheckDef } from "../context";

export const identity = {
  "2.no-edge": {
    item: 2,
    title: "A write without an edge is refused",
    spec: "7 step 6",
    async run(c) {
      const { L, W, R, O } = c;
      const mark = await c.mark([O, c.card("x")]);
      const writes = [
        { by: O, envelope: c.envelope("message", L) },
        // The worker may message the lead, but not give it work.
        { by: W, envelope: c.envelope("assign", L) },
        // The lead may assign to the reviewer, which does not go the other way.
        { by: R, envelope: c.envelope("message", L) },
        { by: O, envelope: c.create("x") },
      ];
      for (const { by, envelope } of writes) c.refused(await c.send(by, envelope), "no_edge");
      // This also has the worker's message to the lead, for which there is an edge.
      await mark.nothingStored(writes.map(({ by, envelope }) => ({ by, message_id: envelope.message_id })));
    },
  },
} satisfies Record<string, CheckDef>;
