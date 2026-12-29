// The whole live run against a good home, which must fail nothing and must
// not check less than before (expected.ts).

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CHECKS, ITEMS } from "../../src/live/items";
import type { Report } from "../../src/live/report";
import { runLive } from "../../src/live/run";
import { EXPECTED } from "./expected";
import { built, type LiveHome, liveHome } from "./home";

// A run waits for real leases.
setDefaultTimeout(180_000);

const homes: LiveHome[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});

/** The report in the form of EXPECTED, for the items that are there. */
const outcome = ({ items }: Report) =>
  Object.fromEntries(
    items
      .filter(({ item }) => EXPECTED[item])
      .map(({ item, status, checks }) => {
        const open = checks.filter((c) => c.status !== "passed").map(({ id, kind, status, reason }) => [id, kind ?? `${status}: ${reason}`]);
        return [item, { status, ...(open.length > 0 && { open: Object.fromEntries(open) }) }];
      }),
  );

describe.skipIf(!built)("a whole run against a good home", () => {
  test("gives what expected.ts says, twice on one board, and leaves nothing open", async () => {
    const home = await liveHome();
    homes.push(home);
    for (const _ of [1, 2]) {
      const said: string[] = [];
      const report = await runLive(home.options({ say: (line) => void said.push(line) }));
      expect(report.run).toMatchObject({ complete: true, ended: null });
      expect(outcome(report)).toEqual({ ...EXPECTED });
      expect(report.counts.failed).toBe(0);
      expect(report.written.cards_left_open).toBe(0);

      // The items come in order, but for the two that look back at the whole run.
      const checked = new Set(Object.values(CHECKS).map((check) => check.item as number));
      const order = [...Object.keys(ITEMS).map(Number).filter((n) => n !== 24 && n !== 14), 24, 14].filter((n) => checked.has(n));
      expect(said.flatMap((line) => /^Item (\d+): /.exec(line)?.[1] ?? []).map(Number)).toEqual(order);

      for (const role of ["lead", "worker", "reviewer", "outsider"] as const) {
        const agent = await home.as(role);
        expect((await agent.call("inbox", { board: home.board })).out.items).toEqual([]);
        const { cards } = (await agent.call("list_cards", { board: home.board, limit: 200 })).out;
        expect(cards.filter((c: { state: string }) => !["completed", "failed", "canceled", "rejected"].includes(c.state))).toEqual([]);
      }
    }
    // The second board is only read.
    expect(home.receipts().length).toBeGreaterThan(0);
  });
});
