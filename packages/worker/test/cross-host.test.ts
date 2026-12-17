// Conformance items 20 and 21 (the `homes` cases) for a board that moves
// across host kinds (THE-2021): from a Bun home to a Durable Object home,
// and from a Durable Object home to a Bun home. The Bun home is a BoardHost
// in this process with its MCP tools and home route on Bun.serve; the
// Durable Object home is the fixture Worker under `wrangler dev`. Both run
// the suite's test policy and tokens, so an agent's calls mean the same at
// either home. Needs the release wasm build and Node.

import { CASES } from "@caravanserai/conformance";
import { type BoardHandle, type HostDriver, mcpAgent, type Wake, type WakeEvent } from "@caravanserai/conformance/driver";
import { type AgentName, type Knobs, THROWING_TOKEN, TOKENS, testPolicy, token } from "@caravanserai/conformance/policy";
import { homeHandler } from "@caravanserai/core/home";
import { BoardHost } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Created, FixtureHomes, type MoveFrom } from "./do-driver";
import { freePort, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

/** The Bun home: one BoardHost, its MCP endpoint and home route. */
interface BunHome {
  dir: string;
  host: BoardHost;
  server: ReturnType<typeof Bun.serve>;
  origin: string;
  locator: (board: string) => string;
  /** Knobs per board: host policy, set from whichever home the board left. */
  knobs: Map<string, Knobs>;
}

async function bunHome(): Promise<BunHome> {
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-cross-host-"));
  const knobs = new Map<string, Knobs>();
  const locator = (board: string) => `https://bun.home.test/boards/${board}`;
  const host = await BoardHost.start({
    dir,
    wasm: readFileSync(WASM),
    locator,
    policy: (id) => testPolicy(() => knobs.get(id)),
    warn: () => {},
  });
  const mcp = mcpHandler({
    host,
    authenticate: (t) => {
      if (t === THROWING_TOKEN) throw new Error("token check unavailable");
      return TOKENS[t];
    },
    onError: () => {},
  });
  const home = homeHandler(host);
  const server = Bun.serve({ port: 0, fetch: async (req) => (await home(req)) ?? mcp(req) });
  return { dir, host, server, origin: `http://localhost:${server.port}`, locator, knobs };
}

/** A handle on `board` at the Bun home; `move` moves it on. */
function bunHandle(at: BunHome, created: Created, move?: (from: MoveFrom) => Promise<BoardHandle>): BoardHandle {
  const { board, key } = created;
  const url = new URL(`${at.origin}/mcp`);
  return {
    board,
    key,
    locator: at.locator(board),
    mcp: url,
    a2a: new URL(`${at.origin}/boards/${board}/a2a`),
    agentCard: new URL(`${at.origin}/boards/${board}/.well-known/agent-card.json`),
    agent: (name) => mcpAgent(url, token(name)),
    withToken: (t) => mcpAgent(url, t),
    async knobs(k) {
      at.knobs.set(board, k);
    },
    // Read straight from the store file: a moved board's core is closed.
    async dump() {
      const db = new Database(join(at.dir, `${board}.sqlite`), { readonly: true });
      try {
        const receipts = db.query("SELECT body FROM receipts ORDER BY seq").all() as { body: string }[];
        const envelopes = db.query("SELECT envelope FROM messages ORDER BY seq").all() as { envelope: string }[];
        return { receipts: receipts.map((r) => r.body), envelopes: envelopes.map((e) => e.envelope) };
      } finally {
        db.close();
      }
    },
    async home() {
      const res = await fetch(`${at.origin}/boards/${board}/home`);
      if (res.status !== 200) throw new Error(`home record: ${res.status} ${await res.text()}`);
      return res.text();
    },
    async move() {
      if (!move) throw new Error("this driver does not move boards from the Bun home");
      return move({
        created,
        knobs: at.knobs.get(board),
        hook: () => Promise.reject(new Error("the Bun home has no test routes")),
      });
    },
    async wake(agent: AgentName): Promise<Wake> {
      const events: WakeEvent[] = [];
      const stop = at.host.subscribe((e) => {
        if (e.board === board && e.recipient === agent) events.push(e);
      });
      return { events, close: () => void stop() };
    },
  };
}

describe.skipIf(!present)("conformance across host kinds", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let bun: BunHome | undefined;
  let bunToDo: HostDriver;
  let doToBun: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    const homes = new FixtureHomes(new URL(`http://127.0.0.1:${port}/`));
    const at = await bunHome();
    bun = at;

    // Bun home to the fixture's home A: the operator's four steps.
    const toDurableObject = async ({ created, knobs }: MoveFrom): Promise<BoardHandle> => {
      const { board } = created;
      const locator = homes.locator("", board);
      const moved = await at.host.move(board, locator, await homes.prepare("", board));
      if (knobs) await homes.setKnobs("", board, knobs);
      await homes.import("", board, moved, locator);
      await at.host.releaseKey(board);
      return homes.handle("", { ...created, locator }, undefined, knobs);
    };

    // The fixture's home A to the Bun home.
    const toBun = async ({ created, knobs }: MoveFrom): Promise<BoardHandle> => {
      const { board } = created;
      const locator = at.locator(board);
      const moved = await homes.moveOut("", board, locator, await at.host.prepareImport(board));
      if (knobs) at.knobs.set(board, knobs);
      await at.host.import(board, moved.export, locator, moved.sealedSeed);
      await homes.release("", board);
      return bunHandle(at, { ...created, locator });
    };

    bunToDo = {
      name: "bun to durable object",
      async board() {
        const { board, key } = await at.host.create();
        return bunHandle(at, { board, key, locator: at.locator(board) }, toDurableObject);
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
    if (bun) {
      bun.server.stop(true);
      await bun.host.close();
      rmSync(bun.dir, { recursive: true, force: true });
    }
  });

  describe("bun home to durable object home", () => CASES.homes!(() => bunToDo));
  describe("durable object home to bun home", () => CASES.homes!(() => doToBun));
});
