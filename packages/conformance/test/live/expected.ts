// What a run against a good server gives, with every input there is: the
// status of each item, and why its parts that were not checked were not. In
// one place, so that no part can go missing without a word.

import type { ReasonKind, Status } from "../../src/live/outcome";
import type { Report } from "../../src/live/report";

export const EXPECTED: Readonly<Record<number, { status: Status; open?: Record<string, ReasonKind> }>> = {
  1: { status: "passed" },
  2: { status: "passed" },
  3: { status: "passed" },
  4: { status: "passed" },
  5: { status: "passed" },
  6: { status: "not_checked", open: { "6.revoked": "needs_setup" } },
  7: { status: "not_checked", open: { "7.reentrant": "needs_hook" } },
  8: { status: "passed" },
  9: { status: "passed" },
  10: { status: "passed" },
  11: { status: "passed" },
  12: { status: "not_checked", open: { "12.replayed": "needs_hook", "12.stale-epoch": "needs_hook", "12.expiry-alone": "needs_hook" } },
  13: { status: "passed" },
};

/** The report in the form of EXPECTED, for the items that are there. */
export const outcome = ({ items }: Report) =>
  Object.fromEntries(
    items
      .filter(({ item }) => EXPECTED[item])
      .map(({ item, status, checks }) => {
        const open = checks.filter((c) => c.status !== "passed").map(({ id, kind, status, reason }) => [id, kind ?? `${status}: ${reason}`]);
        return [item, { status, ...(open.length > 0 && { open: Object.fromEntries(open) }) }];
      }),
  );
