// Every check of the live run fails on the fault that is made for it, and
// passes without it.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CHECKS, type CheckId } from "../../src/live/items";
import { exitCode, type Report } from "../../src/live/report";
import { runLive } from "../../src/live/run";
import { FAULTS } from "./faults";
import { built, type LiveHome, liveHome } from "./home";

// Each test starts a home of its own, which takes long on a busy machine.
setDefaultTimeout(60_000);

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
      const passed = await runLive(good.options({ only: [id] }));
      expect(part(passed, id)).toEqual({ id, status: "passed", ms: expect.any(Number) });
      expect(passed.run).toMatchObject({ complete: true, ended: null });
      expect(passed.written.cards_left_open).toBe(0);

      const home = await liveHome(FAULTS[id]);
      try {
        // Some faults change the policy, and the guard would stop those.
        const failed = await runLive(home.options({ only: [id], policyIsSet: true }));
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
