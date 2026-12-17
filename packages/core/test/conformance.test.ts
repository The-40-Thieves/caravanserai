// The conformance suite (THE-1933) against the Bun host: BoardHosts with the
// suite's test policy, their MCP tools over Streamable HTTP, wake events from
// each host's own subscription, and the board's SQLite file read back for the
// chain checks. Two hosts run side by side, A and B, so a board created on A
// can move to B the way an operator would (section 12.4): A's move(), B's
// import() with the board's seed sealed to B's prepareImport() key, then A's releaseKey(). Needs the release
// wasm build.

import { runConformance } from "@caravanserai/conformance";
import type { BoardHandle, HostDriver, Wake, WakeEvent } from "@caravanserai/conformance/driver";
import { mcpAgent } from "@caravanserai/conformance/driver";
import { type AgentName, type Knobs, THROWING_TOKEN, TOKENS, testPolicy, token } from "@caravanserai/conformance/policy";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { a2aHandler } from "../src/a2a";
import { homeHandler } from "../src/home";
import { BoardHost } from "../src/host";
import { mcpHandler } from "../src/mcp";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

/** One BoardHost with its own directory, MCP endpoint and locators. */
interface Home {
  dir: string;
  host: BoardHost;
  server: ReturnType<typeof Bun.serve>;
  url: URL;
  /** This home's HTTP origin, serving /mcp and /boards/{board}/home. */
  origin: string;
  locator: (board: string) => string;
}

describe.skipIf(!present)("conformance: bun host", () => {
  const wasm = present ? readFileSync(WASM) : new Uint8Array();
  // Knobs are per board and shared by both hosts, so they move with the board.
  const knobs = new Map<string, Knobs>();
  let a: Home;
  let b: Home;
  let driver: HostDriver;

  async function home(name: string): Promise<Home> {
    const dir = mkdtempSync(join(tmpdir(), `caravanserai-conformance-${name}-`));
    const locator = (board: string) => `https://${name}.test/boards/${board}`;
    const host = await BoardHost.start({ dir, wasm, locator, policy: (id) => testPolicy(() => knobs.get(id)) });
    const mcp = mcpHandler({
      host,
      authenticate: (t) => {
        if (t === THROWING_TOKEN) throw new Error("token check unavailable");
        return TOKENS[t];
      },
      onError: () => {},
    });
    const home = homeHandler(host);
    const a2a = a2aHandler({
      host,
      locator,
      authenticate: (t) => {
        if (t === THROWING_TOKEN) throw new Error("token check unavailable");
        return TOKENS[t];
      },
      onError: () => {},
    });
    const server = Bun.serve({ port: 0, fetch: async (req) => (await home(req)) ?? (await a2a(req)) ?? mcp(req) });
    const origin = `http://localhost:${server.port}`;
    return { dir, host, server, url: new URL(`${origin}/mcp`), origin, locator };
  }

  /** A handle on `board` at `at`. Only a board on A can move (to B). */
  function handle(at: Home, board: string, key: string): BoardHandle {
    return {
      board,
      key,
      locator: at.locator(board),
      mcp: at.url,
      a2a: new URL(`${at.origin}/boards/${board}/a2a`),
      agentCard: new URL(`${at.origin}/boards/${board}/.well-known/agent-card.json`),
      agent: (name) => mcpAgent(at.url, token(name)),
      withToken: (t) => mcpAgent(at.url, t),
      async knobs(k) {
        knobs.set(board, k);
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
      async wake(agent: AgentName): Promise<Wake> {
        const events: WakeEvent[] = [];
        const stop = at.host.subscribe((e) => {
          if (e.board === board && e.recipient === agent) events.push(e);
        });
        return { events, close: () => void stop() };
      },
      // Over HTTP, without a token, as any reader fetches it (section 12.3).
      async home() {
        const res = await fetch(`${at.origin}/boards/${board}/home`);
        if (res.status !== 200) throw new Error(`home record: ${res.status} ${await res.text()}`);
        return res.text();
      },
      async move() {
        if (at !== a) throw new Error("this driver moves boards from host A to host B only");
        const to = b.locator(board);
        const moved = await a.host.move(board, to, await b.host.prepareImport(board));
        await b.host.import(board, moved.export, to, moved.sealedSeed);
        await a.host.releaseKey(board);
        return handle(b, board, key);
      },
    };
  }

  beforeAll(async () => {
    a = await home("a");
    b = await home("b");
    driver = {
      name: "bun",
      async board(): Promise<BoardHandle> {
        const { board, key } = await a.host.create();
        return handle(a, board, key);
      },
    };
  });

  afterAll(async () => {
    for (const h of [a, b]) {
      if (!h) continue;
      h.server.stop(true);
      await h.host.close();
      rmSync(h.dir, { recursive: true, force: true });
    }
  });

  runConformance(() => driver);
});
