// The conformance suite (THE-1933) against the Bun host: BoardHosts with the
// suite's test policy, their MCP tools over Streamable HTTP, wake events from
// each host's own subscription, and the board's SQLite file read back for the
// chain checks (the homes and handles are in bun-driver.ts). Two hosts run
// side by side, A and B, so a board created on A can move to B the way an
// operator would (section 12.4): A's move(), B's import() with the board's
// seed sealed to B's prepareImport() key, then A's releaseKey(). Needs the
// release wasm build.

import { runConformance } from "@caravanserai/conformance";
import { type BoardHandle, type HostDriver, OPTIONAL_HOOKS } from "@caravanserai/conformance/driver";
import type { Knobs } from "@caravanserai/conformance/policy";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { type BunHome, bunHandle, bunHome } from "./bun-driver";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("conformance: bun host", () => {
  let a: BunHome | undefined;
  let b: BunHome | undefined;
  let driver: HostDriver;

  beforeAll(async () => {
    const wasm = readFileSync(WASM);
    // Knobs are per board and shared by both hosts, so they move with the board.
    const knobs = new Map<string, Knobs>();
    const from = await bunHome("a.test", wasm, knobs);
    const to = await bunHome("b.test", wasm, knobs);
    a = from;
    b = to;
    driver = {
      name: "bun",
      async board(): Promise<BoardHandle> {
        const { board, key } = await from.host.create();
        // A board on A moves to B; one on B moves no further.
        return bunHandle(from, board, key, async () => {
          const locator = to.locator(board);
          const moved = await from.host.move(board, locator, await to.host.prepareImport(board));
          await to.host.import(board, moved.export, locator, moved.sealedSeed);
          await from.host.releaseKey(board);
          return bunHandle(to, board, key);
        });
      },
    };
  });

  // Every case leaves a board or more, and a Windows runner on CI can take over
  // the usual 5 seconds to close the stores of them all.
  afterAll(async () => {
    for (const h of [a, b]) await h?.close();
  }, 30_000);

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
