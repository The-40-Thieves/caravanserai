// The live run of the conformance package (its src/live) against the Durable
// Object host: the fixture Worker under `wrangler dev`, with a home whose
// policy and tokens are in a store. Needs the release wasm build and Node.

import { ulid } from "@caravanserai/core/ulid";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { homeUrlOf, wakeUrlOf } from "../../conformance/src/live/args";
import { exitCode } from "../../conformance/src/live/report";
import { runLive } from "../../conformance/src/live/run";
import { liveEdges } from "../../conformance/src/live/setup";
import { FOUR_TOKENS, inTime, outcome } from "../../conformance/test/live/expected";
import { configHome, doc } from "./config-home";
import { freePort, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// A run waits for real leases.
setDefaultTimeout(300_000);

const IDS = { lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer", outsider: "cv-outsider" };

describe.skipIf(!present)("the live conformance run: durable object host", () => {
  let wrangler: Awaited<ReturnType<typeof startWrangler>> | undefined;
  let base: URL;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    base = new URL(`http://127.0.0.1:${port}/`);
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  test("a clean run", async () => {
    const home = configHome(base, "/l");
    await home.tokens(...Object.values(IDS));
    const tokens = { lead: `tok-${IDS.lead}`, worker: `tok-${IDS.worker}`, reviewer: `tok-${IDS.reviewer}`, outsider: `tok-${IDS.outsider}` };
    let board!: string;
    // Each run has a board of its own, as a later one on the same board gives less.
    const report = await inTime(async () => {
      board = ulid();
      await home.policy(board, doc(liveEdges(IDS)));
      const { key, locator } = await home.tryCreate(board);
      const url = new URL(`/l/boards/${board}/mcp`, base);
      // The events are not lost, only late when the machine is slow.
      return runLive({ url, board, key, home: locator, tokens, homeUrl: homeUrlOf(url, board), wakeUrl: wakeUrlOf(url, board), limits: { wakeMs: 30_000 } });
    });
    expect(report.run.ended).toBeNull();
    // Item 16 has only its gap open: the wake events came.
    expect(outcome(report)).toEqual(FOUR_TOKENS);
    expect(report.counts).toEqual({ passed: 12, failed: 0, not_checked: 15 });
    expect(report.written.cards_left_open).toBe(0);
    expect(exitCode(report)).toBe(0);
    expect((await home.boardErrors(board)).errors).toEqual([]);
    // The fixture gives this home no name for its MCP server, on purpose.
    expect((await home.errors()).filter(({ during }) => during !== "server name")).toEqual([]);
  });
});
