// The conformance suite (THE-1933) against the Durable Object host: the
// fixture Worker under `wrangler dev`, its MCP tools per board, wake events
// from the partyline wake channel, and the fixture's test-only routes for
// policy knobs and the store dump. Needs the release wasm build and Node.

import { runConformance } from "@caravanserai/conformance";
import { type BoardHandle, type HostDriver, mcpAgent, type Wake, type WakeEvent } from "@caravanserai/conformance/driver";
import { type AgentName, token } from "@caravanserai/conformance/policy";
import { afterAll, beforeAll, describe } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { freePort, partyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("conformance: durable object host", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let driver: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    const base = new URL(`http://127.0.0.1:${port}/`);
    driver = {
      name: "durable-object",
      async board(): Promise<BoardHandle> {
        const created = await fetch(new URL("/test/boards", base), { method: "POST" });
        if (created.status !== 200) throw new Error(`board create: ${created.status} ${await created.text()}`);
        const { board, key } = (await created.json()) as { board: string; key: string };
        const mcp = new URL(`/boards/${board}/mcp`, base);
        const hook = (what: string) => new URL(`/test/boards/${board}/${what}`, base);
        return {
          board,
          key,
          agent: (name) => mcpAgent(mcp, token(name)),
          withToken: (t) => mcpAgent(mcp, t),
          async knobs(k) {
            const r = await fetch(hook("knobs"), { method: "POST", body: JSON.stringify(k) });
            if (r.status !== 204) throw new Error(`knobs: ${r.status} ${await r.text()}`);
          },
          async dump() {
            const r = await fetch(hook("dump"));
            if (r.status !== 200) throw new Error(`dump: ${r.status} ${await r.text()}`);
            return (await r.json()) as { receipts: string[]; envelopes: string[] };
          },
          async wake(agent: AgentName): Promise<Wake> {
            const url = `ws://${base.host}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?v=1&token=${token(agent)}`;
            const socket = partyline(url);
            await socket.until(() => socket.frames.some((f) => f.t === "hello"), "hello");
            const events: WakeEvent[] = [];
            // Copy events out as they arrive; frames is appended in place.
            let seen = 0;
            const pump = setInterval(() => {
              for (; seen < socket.frames.length; seen++) {
                const f = socket.frames[seen]!;
                if (f.t === "event") events.push(f.event as WakeEvent);
              }
            }, 10);
            return {
              events,
              close() {
                clearInterval(pump);
                socket.close();
              },
            };
          },
        };
      },
    };
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  runConformance(() => driver);
});
