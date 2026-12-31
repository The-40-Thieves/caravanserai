// Every check of the live run fails on the fault that is made for it, and
// passes without it.

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CHECKS, type CheckId } from "../../src/live/items";
import { exitCode, type Report } from "../../src/live/report";
import { runLive } from "../../src/live/run";
import { EXPECTED, inTime, outcome } from "./expected";
import { accepts, FAULTS, GOOD } from "./faults";
import { built, type LiveHome, liveHome } from "./home";

// Each test starts a home of its own, which takes long on a busy machine.
setDefaultTimeout(180_000);

const part = (report: Report, id: CheckId) => report.items[CHECKS[id].item - 1]!.checks.find((c) => c.id === id)!;

describe.skipIf(!built)("each check and its fault", () => {
  let good: LiveHome;
  beforeAll(async () => {
    good = await liveHome();
  });
  afterAll(() => good?.close());

  test.each(Object.keys(CHECKS) as CheckId[])(
    "%s fails on its fault, and passes without it",
    async (id) => {
      const own = GOOD[id] && (await liveHome(GOOD[id]));
      const passed = await inTime(() => runLive((own ?? good).options({ only: [id] }))).finally(() => own?.close());
      expect(part(passed, id)).toEqual({ id, title: CHECKS[id].title, status: "passed", ms: expect.any(Number) });
      expect(passed.run).toMatchObject({ complete: true, ended: null });
      expect(passed.written.cards_left_open).toBe(0);

      const home = await liveHome(FAULTS[id]);
      try {
        // Some faults change the policy, and the guard would stop those.
        const failed = await inTime(() => runLive(home.options({ only: [id], policyIsSet: true })));
        expect(failed.run.ended).toBeNull();
        expect(part(failed, id)).toMatchObject({ status: "failed", reason: expect.stringMatching(FAULTS[id].says) });
        expect(failed.items[CHECKS[id].item - 1]!.status).toBe("failed");
        expect(failed.counts.failed).toBe(1);
        expect(exitCode(failed)).toBe(1);
      } finally {
        await home.close();
      }
    },
  );
});

describe.skipIf(!built)("a whole run against a wrong server", () => {
  let home: LiveHome | undefined;
  afterEach(() => home?.close());

  test("one fault leaves the other items as they were", async () => {
    const report = await inTime(async () => {
      await home?.close();
      home = await liveHome(FAULTS["8.missing"]);
      return runLive(home.options());
    });
    const { 8: wrong, ...others } = outcome(report);
    const { 8: _, ...expected } = EXPECTED;
    expect(others).toEqual(expected);
    expect(wrong).toMatchObject({ status: "failed" });
    expect(Object.keys(wrong!.open!)).toEqual(["8.missing"]);
    expect(exitCode(report)).toBe(1);
  });

  test("a server that takes every write fails each item that asks for a refusal", async () => {
    const wrong = (home = await liveHome(accepts(({ tool }) => ["send", "claim", "heartbeat", "transition", "link"].includes(tool))));
    const report = await inTime(() => runLive(wrong.options()));
    expect(report.run.ended).toBeNull();
    for (const item of [1, 2, 3, 4, 8, 9, 10, 11, 12, 13, 14, 16, 17, 24]) expect([item, report.items[item - 1]!.status]).toEqual([item, "failed"]);
    expect(exitCode(report)).toBe(1);
  });
});
