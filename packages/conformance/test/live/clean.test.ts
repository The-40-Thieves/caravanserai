// The whole live run against a good home, which must fail nothing and must
// not check less than before (expected.ts).

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ITEMS, RECEIPTS } from "../../src/live/items";
import { exitCode } from "../../src/live/report";
import { runLive } from "../../src/live/run";
import { again, EXPECTED, inTime, outcome } from "./expected";
import { built, IDS, type LiveHome, liveHome } from "./home";

// A run waits for real leases, and may have to be made again.
setDefaultTimeout(300_000);

const homes: LiveHome[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});

describe.skipIf(!built)("a whole run against a good home", () => {
  test("gives what expected.ts says, twice on one board, and leaves nothing open", async () => {
    let home!: LiveHome;
    for (const expected of [EXPECTED, again(EXPECTED)]) {
      let said: string[] = [];
      const report = await inTime(async () => {
        // Only the first run on a board gives what EXPECTED says.
        if (expected === EXPECTED) homes.push((home = await liveHome()));
        said = [];
        return runLive(home.options({ say: (line) => void said.push(line) }));
      });
      expect(report.run).toMatchObject({ complete: true, ended: null });
      expect(outcome(report)).toEqual(expected);
      expect(report.counts).toEqual({ passed: 13, failed: 0, not_checked: 14 });
      expect(exitCode(report)).toBe(0);
      expect(report.items.flatMap(({ checks }) => checks).find(({ id }) => id === "24.other-codes")?.reason).toMatch(/^these codes were not met: unauthenticated, moved, .+\. They need /);
      expect(report.written.cards_left_open).toBe(0);
      // The number that the command and the README name is near enough.
      expect(Math.abs(report.written.receipts - RECEIPTS)).toBeLessThan(15);

      // The items come in order, but for the two that look back at the whole run.
      const gapsOnly = [7, 15, 18, 19, 20, 22];
      const order = [...Object.keys(ITEMS).map(Number).filter((n) => ![24, 14, ...gapsOnly].includes(n)), 24, 14];
      expect(said.flatMap((line) => /^Item (\d+): /.exec(line)?.[1] ?? []).map(Number)).toEqual(order);

      for (const role of ["lead", "worker", "reviewer", "outsider"] as const) {
        const agent = await home.as(role);
        expect((await agent.call("inbox", { board: home.board })).out.items).toEqual([]);
        const { cards } = (await agent.call("list_cards", { board: home.board, limit: 200 })).out;
        expect(cards.filter((c: { state: string }) => !["completed", "failed", "canceled", "rejected"].includes(c.state))).toEqual([]);
      }
    }
    // Nobody but the four and the board has written.
    const senders = new Set(home.receipts().map(({ sender }) => sender));
    expect([...senders].sort()).toEqual(["@board", IDS.lead, IDS.reviewer, IDS.worker]);
  });
});
