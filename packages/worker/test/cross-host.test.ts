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
import { testPolicy } from "@caravanserai/conformance/policy";
import { BoardHost } from "@caravanserai/core/host";
import { withMaxExport } from "@caravanserai/core/seal";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BunHome, bunHandle, bunHome } from "../../core/test/bun-driver";
import { FixtureHomes, type MoveFrom } from "./do-driver";
import { hostSigner } from "./fixture/signer";
import { freePort, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

// Bun kills every child process when a test runs out of time, so a case that
// did would take the shared `wrangler dev` with it and fail each case after
// it: allow for a slow machine. This sets the limit for this file only.
setDefaultTimeout(120_000);

describe.skipIf(!present)("conformance across host kinds", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let bun: BunHome | undefined;
  let homes: FixtureHomes;
  let bunToDo: HostDriver;
  let doToBun: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    homes = new FixtureHomes(new URL(`http://127.0.0.1:${port}/`));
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

  test("a Bun board too large for the Durable Object home stays, by the limit in that home's key", async () => {
    const { host, locator } = bun!;
    const { board } = await host.create();
    const send = (id: string, text: string) => host.send("alice", { v: 1, board, message_id: id, recipient: "bob", kind: "message", payload: { text } });
    for (let i = 0; i < 36; i++) expect(await send(`m${i}`, "x".repeat(250_000))).toHaveProperty("ok");
    const to = await homes.prepare("", board);
    const refused = await host.move(board, homes.locator("", board), to).catch((e: unknown) => e);
    expect(refused).toMatchObject({ response: { error: "export_too_large", details: { limit: 8 * 1024 * 1024 } } });
    expect(await send("after", "")).toHaveProperty("ok");
    expect(JSON.parse(await host.home(board))).toMatchObject({ home: locator(board) });
  });

  test("a board a host signer signs for moves by the new home's key, whose limit either home holds it to", async () => {
    const dir = mkdtempSync(join(tmpdir(), "caravanserai-signed-"));
    const host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: () => testPolicy(() => undefined), signer: hostSigner, warn: () => {} });
    try {
      const { board, key } = await host.create();
      const locator = homes.locator("/s", board);
      const to = await homes.prepare("/s", board);
      expect(to).toMatch(/^x25519:[A-Za-z0-9_-]{43};max-export=8388608$/);
      const small = withMaxExport(to.split(";")[0]!, 100);
      const refusal = { error: "export_too_large", details: { limit: 100 } };
      // The Bun home: refused over the key's limit, moved within it.
      expect(await host.move(board, locator, small).catch((e: unknown) => e)).toMatchObject({ response: refusal });
      const moved = await host.move(board, locator, to);
      expect(moved).not.toHaveProperty("sealedSeed");
      await homes.import("/s", board, moved, locator);
      // The Durable Object home does the same.
      const next = `https://next.home.test/boards/${board}`;
      const refused = await homes.hook("/s", board, "move", { locator: next, to: small });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ during: "move", refused: refusal });
      const record = async () => (await fetch(homes.url("/s", `/boards/${board}/home`))).json();
      expect(await record()).toMatchObject({ home: locator, key });
      expect(await homes.moveOut("/s", board, next, to)).not.toHaveProperty("sealedSeed");
      expect(await record()).toMatchObject({ home: next, key });
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("bun home to durable object home", () => CASES.homes!(() => bunToDo));
  describe("durable object home to bun home", () => CASES.homes!(() => doToBun));
});
