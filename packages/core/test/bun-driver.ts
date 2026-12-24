// Bun homes and board handles for the conformance drivers: the Bun driver
// (conformance.test.ts) and the driver that moves boards between a Bun home
// and a Durable Object home (packages/worker/test/cross-host.test.ts). A
// home is a BoardHost with the suite's test policy, its MCP tools, home
// route and A2A projection on one Bun.serve.

import type { BoardHandle, Wake, WakeEvent } from "@caravanserai/conformance/driver";
import { mcpAgent } from "@caravanserai/conformance/driver";
import { type AgentName, boardToken, boardTokenOf, type Knobs, THROWING_TOKEN, TOKENS, testPolicy, token } from "@caravanserai/conformance/policy";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { a2aHandler } from "../src/a2a";
import { homeHandler } from "../src/home";
import { BoardHost } from "../src/host";
import { mcpHandler } from "../src/mcp";

/** One BoardHost with its own directory, MCP endpoint and locators. */
export interface BunHome {
  dir: string;
  host: BoardHost;
  server: ReturnType<typeof Bun.serve>;
  url: URL;
  /** This home's HTTP origin, serving /mcp and /boards/{board}/home. */
  origin: string;
  locator: (board: string) => string;
  /** Knobs per board: host policy, which moves with the board. */
  knobs: Map<string, Knobs>;
  close(): Promise<void>;
}

const authenticate = (t: string) => {
  if (t === THROWING_TOKEN) throw new Error("token check unavailable");
  // Good at every endpoint of the host, for calls to its own board only.
  const bound = boardTokenOf(t);
  return bound ? { agent: bound.agent, boards: [bound.board] } : TOKENS[t];
};

/**
 * Start a home whose boards live at `https://<name>/boards/<board>`.
 * Homes that share `knobs` see the same policy for a board.
 */
export async function bunHome(name: string, wasm: Uint8Array, knobs = new Map<string, Knobs>()): Promise<BunHome> {
  const dir = mkdtempSync(join(tmpdir(), `caravanserai-conformance-${name}-`));
  const locator = (board: string) => `https://${name}/boards/${board}`;
  const host = await BoardHost.start({ dir, wasm, locator, policy: (id) => testPolicy(() => knobs.get(id)), warn: () => {} });
  const mcp = mcpHandler({ host, authenticate, onError: () => {} });
  const home = homeHandler(host);
  const a2a = a2aHandler({ host, locator, authenticate, onError: () => {} });
  const server = Bun.serve({ port: 0, fetch: async (req) => (await home(req)) ?? (await a2a(req)) ?? mcp(req) });
  const origin = `http://localhost:${server.port}`;
  return {
    dir,
    host,
    server,
    url: new URL(`${origin}/mcp`),
    origin,
    locator,
    knobs,
    async close() {
      server.stop(true);
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** A handle on `board` at `at`; `move` moves it on, and without it the handle refuses to. */
export function bunHandle(at: BunHome, board: string, key: string, move?: () => Promise<BoardHandle>): BoardHandle {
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
    async wake(agent: AgentName): Promise<Wake> {
      const events: WakeEvent[] = [];
      const stop = at.host.subscribe((e) => {
        if (e.board === board && e.recipient === agent) events.push(e);
      });
      return { events, close: () => void stop() };
    },
    async onWake(agent, seen) {
      // Called from the host's own publish, so `seen` runs before it returns.
      const stop = at.host.subscribe((e) => {
        if (e.board === board && e.recipient === agent) seen(e);
      });
      return { close: () => void stop() };
    },
    async holdCascades() {
      at.knobs.set(board, { ...at.knobs.get(board), hold_cascades: true });
    },
    boardToken: async (agent) => boardToken(agent, board),
    // Over HTTP, without a token, as any reader fetches it (section 12.3).
    async home() {
      const res = await fetch(`${at.origin}/boards/${board}/home`);
      if (res.status !== 200) throw new Error(`home record: ${res.status} ${await res.text()}`);
      return res.text();
    },
    async move() {
      if (!move) throw new Error(`this driver does not move boards from ${at.locator(board)}`);
      return move();
    },
  };
}
