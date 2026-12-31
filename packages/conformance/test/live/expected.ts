// What a run against a good server gives: the status of each item, and why
// its parts that were not checked were not. In one place, so that no part can
// go missing without a word. The tests of the hosts in packages/cli and
// packages/worker compare with it too.

import type { ReasonKind, Status } from "../../src/live/outcome";
import { itemStatus, type PartStatus, type Report } from "../../src/live/report";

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

/** Whether the machine was too slow for a real lease of `report`. Such a check says nothing about the server. */
const isLate = ({ items }: Report): boolean => items.some(({ checks }) => checks.some(({ kind, reason }) => kind === "not_reached" && reason?.includes("the answers took too long for a lease")));

/** The checks of `report` that went wrong, and not for the time they took. An error of HTTP or a receipt that the server left out is no matter of time. */
const wrong = ({ items }: Report): string[] =>
  items.flatMap(({ checks }) => checks.flatMap(({ id, status, kind, reason }) => (status === "failed" || kind === "runner_error" || (kind === "not_reached" && /HTTP \d|left them out/.test(reason ?? "")) ? [id] : [])));

/**
 * The report of `run`, which is made again when the machine was too slow for
 * one of its real leases. A server that is wrong on purpose fails the same
 * checks again. A failure that does not come again must not be lost, so its
 * check stands in the last report in place of the one that went well.
 */
export async function inTime(run: () => Promise<Report>): Promise<Report> {
  const late: Report[] = [];
  for (;;) {
    const report = await run();
    if (late.length < 4 && isLate(report)) {
      late.push(report);
      continue;
    }
    const now = wrong(report);
    const lost = new Map(late.flatMap((earlier) => earlier.items.flatMap(({ checks }) => checks.filter(({ id }) => wrong(earlier).includes(id) && !now.includes(id)).map((check) => [check.id, check] as const))));
    // The totals follow the checks: the exit code and some tests go by them.
    const items = report.items.map((item) => {
      const checks = item.checks.map((check) => lost.get(check.id) ?? check);
      const count = (status: PartStatus) => checks.filter((check) => check.status === status).length;
      const parts = { passed: count("passed"), failed: count("failed"), not_checked: count("not_checked"), not_applicable: count("not_applicable") };
      return { ...item, status: itemStatus(checks.map(({ status }) => status)), parts, checks };
    });
    const total = (status: Status) => items.filter((item) => item.status === status).length;
    return { ...report, items, counts: { passed: total("passed"), failed: total("failed"), not_checked: total("not_checked") } };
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
