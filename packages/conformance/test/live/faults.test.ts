// Every check of the live run fails on the fault that is made for it, and
// passes without it.

import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { CHECKS, type CheckId } from "../../src/live/items";
import { exitCode, type Report } from "../../src/live/report";
import { runLive } from "../../src/live/run";
import { EXPECTED, outcome } from "./expected";
import { accepts, FAULTS, GOOD, receiptWith } from "./faults";
import { type Answer, built, type LiveHome, liveHome } from "./home";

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
      const own = GOOD[id] && (await liveHome(GOOD[id]));
      const passed = await runLive((own ?? good).options({ only: [id] })).finally(() => own?.close());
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

describe.skipIf(!built)("14.segment names the check of section 8.5", () => {
  // The marker card has seqs 1 and 2, so 4 is the second of the three messages.
  const wrong: [check: number, what: string, change: (receipt: Answer["out"], envelope?: Answer["out"]) => unknown][] = [
    [1, "another key", (r) => (r.key = `ed25519:${"A".repeat(43)}`)],
    [2, "another board", (r) => (r.board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E")],
    [4, "a seq twice", (r) => (r.seq = 3)],
    [5, "another prev", (r) => (r.prev = `sha256:${"0".repeat(64)}`)],
    [6, "another committed_at", (r) => r.committed_at++],
    [7, "another envelope", (_, envelope) => envelope && (envelope.payload.n = 9)],
  ];
  test.each(wrong)("check %d: %s", async (check, _, change) => {
    const home = await liveHome(receiptWith(4, change));
    try {
      const report = await runLive(home.options({ only: ["14.segment"] }));
      // Another member changes the hash that the next receipt names, too.
      const found = check === 6 ? 5 : check;
      expect(part(report, "14.segment")).toMatchObject({ status: "failed", reason: expect.stringMatching(new RegExp(`^check ${found} of section 8\\.5: `)) });
      expect(report.chain).toBeNull();
    } finally {
      await home.close();
    }
  });
});

describe.skipIf(!built)("a whole run against a wrong server", () => {
  let home: LiveHome | undefined;
  afterEach(() => home?.close());

  test("one fault leaves the other items as they were", async () => {
    home = await liveHome(FAULTS["10.epoch"]);
    const report = await runLive(home.options());
    const { 10: wrong, ...others } = outcome(report);
    const { 10: _, ...expected } = EXPECTED;
    expect(others).toEqual(expected);
    expect(wrong).toMatchObject({ status: "failed" });
    expect(Object.keys(wrong!.open!)).toEqual(["10.epoch"]);
    expect(exitCode(report)).toBe(1);
  });

  test("a server that takes every write fails each item that asks for a refusal", async () => {
    home = await liveHome(accepts(({ tool }) => ["send", "claim", "heartbeat", "transition", "link"].includes(tool)));
    const report = await runLive(home.options());
    expect(report.run.ended).toBeNull();
    for (const item of [1, 2, 3, 4, 8, 9, 10, 11, 12, 13, 16, 17, 24]) expect([item, report.items[item - 1]!.status]).toEqual([item, "failed"]);
    expect(exitCode(report)).toBe(1);
  });
});
