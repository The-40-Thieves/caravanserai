// What a run against a good server gives: the status of each item, and why
// its parts that were not checked were not. In one place, so that no part can
// go missing without a word. The tests of the hosts in packages/cli and
// packages/worker compare with it too.

import type { ReasonKind, Status } from "../../src/live/outcome";
import type { Report } from "../../src/live/report";

type Outcome = Readonly<Record<number, { status: Status; open?: Record<string, ReasonKind | "not_applicable"> }>>;

/** The first run on a board, with every input there is: 13 items passed, and 14 not checked. */
export const EXPECTED: Outcome = {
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
  14: { status: "not_checked", open: { "14.tamper": "other_surface" } },
  15: { status: "not_checked", open: { "15.hold": "needs_setup", "15.deny": "needs_setup" } },
  16: { status: "not_checked", open: { "16.before-commit": "needs_hook" } },
  17: { status: "not_checked", open: { "17.vectors": "other_surface" } },
  18: { status: "not_checked", open: { "18.frames": "other_surface" } },
  19: { status: "not_checked", open: { "19.peer-policy": "other_surface" } },
  20: { status: "not_checked", open: { "20.moved": "needs_setup" } },
  21: { status: "not_checked", open: { "21.choice": "other_surface" } },
  22: { status: "not_checked", open: { "22.query": "other_surface" } },
  23: { status: "passed" },
  24: { status: "not_checked", open: { "24.other-codes": "needs_setup" } },
  25: { status: "not_checked", open: { "25.incomplete": "needs_setup" } },
  26: { status: "passed" },
  // Its inbox takes wait_ms, so the check for a server without it has no use.
  27: { status: "passed", open: { "27.unlisted": "not_applicable" } },
};

/** The same with the four tokens that a run needs and no more: 12 and 15. */
export const FOUR_TOKENS: Outcome = {
  ...EXPECTED,
  1: { status: "not_checked", open: { "1.restricted": "needs_setup", "1.bad-subject": "needs_setup", "1.check-unavailable": "needs_setup" } },
};

/** What a later run on the same board gives where the first gave `first`: it does not see the receipt with seq 1. */
export const again = (first: Outcome): Outcome => ({ ...first, 14: { status: "not_checked", open: { "14.segment": "needs_setup", "14.tamper": "other_surface" } } });

/** The report of `run`, which is made again when the machine was too slow for one of its real leases: such a report says nothing about the server. */
export async function inTime(run: () => Promise<Report>): Promise<Report> {
  for (let tries = 1; ; tries++) {
    const report = await run();
    if (tries === 5 || !report.items.some(({ checks }) => checks.some(({ reason }) => reason?.includes("the answers took too long for a lease")))) return report;
  }
}

/** A report in the form of EXPECTED. A part that should have worked shows what it says. */
export const outcome = ({ items }: Report) =>
  Object.fromEntries(
    items.map(({ item, status, checks }) => {
      const open = checks.filter((c) => c.status !== "passed").map(({ id, kind, status, reason }) => [id, status === "failed" || kind === "not_reached" || kind === "runner_error" ? `${kind ?? status}: ${reason}` : (kind ?? status)]);
      return [item, { status, ...(open.length > 0 && { open: Object.fromEntries(open) }) }];
    }),
  );
