// The conformance suite (THE-1933) against the Bun host: a BoardHost with the
// suite's test policy, its MCP tools over Streamable HTTP, wake events from
// the host's own subscription, and the board's SQLite file read back for the
// chain checks. Needs the release wasm build.

import { runConformance } from "@caravanserai/conformance";
import type { BoardHandle, HostDriver, Wake, WakeEvent } from "@caravanserai/conformance/driver";
import { mcpAgent } from "@caravanserai/conformance/driver";
import { type AgentName, type Knobs, THROWING_TOKEN, TOKENS, testPolicy, token } from "@caravanserai/conformance/policy";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardHost } from "../src/host";
import { mcpHandler } from "../src/mcp";

const WASM = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("conformance: bun host", () => {
  let dir: string;
  let host: BoardHost;
  let server: ReturnType<typeof Bun.serve>;
  let driver: HostDriver;
  const knobs = new Map<string, Knobs>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "caravanserai-conformance-"));
    host = await BoardHost.start({ dir, wasm: readFileSync(WASM), policy: (b) => testPolicy(() => knobs.get(b)) });
    const fetch = mcpHandler({
      host,
      authenticate: (t) => {
        if (t === THROWING_TOKEN) throw new Error("token check unavailable");
        return TOKENS[t];
      },
      onError: () => {},
    });
    server = Bun.serve({ port: 0, fetch });
    const url = new URL(`http://localhost:${server.port}/mcp`);
    driver = {
      name: "bun",
      async board(): Promise<BoardHandle> {
        const { board, key } = await host.create();
        return {
          board,
          key,
          agent: (name) => mcpAgent(url, token(name)),
          withToken: (t) => mcpAgent(url, t),
          async knobs(k) {
            knobs.set(board, k);
          },
          async dump() {
            const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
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
            const stop = host.subscribe((e) => {
              if (e.board === board && e.recipient === agent) events.push(e);
            });
            return { events, close: () => void stop() };
          },
        };
      },
    };
  });

  afterAll(async () => {
    server?.stop(true);
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  runConformance(() => driver);
});
