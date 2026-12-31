// The conformance suite (THE-1933) against the Durable Object host: the
// fixture Worker under `wrangler dev`, its MCP tools per board, wake events
// from the partyline wake channel, and the fixture's test-only routes for
// policy knobs, the store dump and moving a board to the fixture's second
// home. Needs the release wasm build and Node.

import { runConformance } from "@caravanserai/conformance";
import { type BoardHandle, type HostDriver, OPTIONAL_HOOKS } from "@caravanserai/conformance/driver";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { FixtureHomes, type MoveFrom } from "./do-driver";
import { freePort, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// Bun kills every child process when a test runs out of time, so a case that
// did would take the shared `wrangler dev` with it and fail each case after
// it: allow for a slow machine. This sets the limit for this file only.
setDefaultTimeout(120_000);

describe.skipIf(!present)("conformance: durable object host", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let driver: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    const homes = new FixtureHomes(new URL(`http://127.0.0.1:${port}/`));

    // A board moves from home A to home B (the fixture has no third home).
    const toB = async ({ created, knobs }: MoveFrom): Promise<BoardHandle> => {
      const { board } = created;
      const locator = homes.locator("/b", board);
      // The new home makes the key the seed is sealed to (F-11).
      const sealTo = await homes.prepare("/b", board);
      const moved = await homes.moveOut("", board, locator, sealTo);
      // The board's knobs are host policy: the new home gets the same.
      if (knobs) await homes.setKnobs("/b", board, knobs);
      await homes.import("/b", board, moved, locator);
      await homes.release("", board);
      return homes.handle("/b", { ...created, locator }, undefined, knobs);
    };

    driver = {
      name: "durable-object",
      async board(): Promise<BoardHandle> {
        return homes.handle("", await homes.create(""), toB);
      },
    };
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  // The suite reports a case whose hook is missing as skipped, for drivers
  // that cannot offer it. This one can: nothing here may go unchecked.
  test("the driver has every optional hook, so no case is skipped", async () => {
    const board = await driver.board();
    expect(OPTIONAL_HOOKS.filter((hook) => board[hook] === undefined)).toEqual([]);
  });

  // The same for the arguments of `inbox` that a home may lack.
  test("inbox takes wait_ms and seen, so no case is skipped", async () => {
    const bob = await (await driver.board()).agent("bob");
    expect(["wait_ms", "seen"].filter((argument) => !bob.takes("inbox", argument))).toEqual([]);
    await bob.close();
  });

  runConformance(() => driver);
});
