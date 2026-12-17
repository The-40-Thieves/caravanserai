// Conformance items 20 and 21 (the `homes` cases) for a board that moves
// across host kinds (THE-2021): from a Bun home to a Durable Object home,
// and from a Durable Object home to a Bun home. The Bun home is a BoardHost
// in this process (packages/core/test/bun-driver.ts); the Durable Object
// home is the fixture Worker under `wrangler dev` (do-driver.ts). Both run
// the suite's test policy and tokens, so an agent's calls mean the same at
// either home. Needs the release wasm build and Node.
//
// A move that fails part way fails the test: the board is left where the
// failing step left it, as an operator would find it, and the next test
// makes a new board.

import { CASES } from "@caravanserai/conformance";
import type { BoardHandle, HostDriver } from "@caravanserai/conformance/driver";
import { afterAll, beforeAll, describe } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { type BunHome, bunHandle, bunHome } from "../../core/test/bun-driver";
import { FixtureHomes, type MoveFrom } from "./do-driver";
import { freePort, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("conformance across host kinds", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let bun: BunHome | undefined;
  let bunToDo: HostDriver;
  let doToBun: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    const homes = new FixtureHomes(new URL(`http://127.0.0.1:${port}/`));
    const at = await bunHome("bun.home.test", readFileSync(WASM));
    bun = at;

    // The Bun home to the fixture's home A: the operator's four steps.
    const toDurableObject = async (board: string, key: string): Promise<BoardHandle> => {
      const locator = homes.locator("", board);
      const moved = await at.host.move(board, locator, await homes.prepare("", board));
      const knobs = at.knobs.get(board);
      if (knobs) await homes.setKnobs("", board, knobs);
      await homes.import("", board, moved, locator);
      await at.host.releaseKey(board);
      return homes.handle("", { board, key, locator }, undefined, knobs);
    };

    // The fixture's home A to the Bun home.
    const toBun = async ({ created, knobs }: MoveFrom): Promise<BoardHandle> => {
      const { board, key } = created;
      const locator = at.locator(board);
      const moved = await homes.moveOut("", board, locator, await at.host.prepareImport(board));
      if (knobs) at.knobs.set(board, knobs);
      await at.host.import(board, moved.export, locator, moved.sealedSeed);
      await homes.release("", board);
      return bunHandle(at, board, key);
    };

    bunToDo = {
      name: "bun to durable object",
      async board() {
        const { board, key } = await at.host.create();
        return bunHandle(at, board, key, () => toDurableObject(board, key));
      },
    };
    doToBun = {
      name: "durable object to bun",
      async board() {
        return homes.handle("", await homes.create(""), toBun);
      },
    };
  }, 150_000);

  afterAll(async () => {
    wrangler?.child.kill();
    await bun?.close();
  });

  describe("bun home to durable object home", () => CASES.homes!(() => bunToDo));
  describe("durable object home to bun home", () => CASES.homes!(() => doToBun));
});
