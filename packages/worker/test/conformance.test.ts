// The conformance suite (THE-1933) against the Durable Object host: the
// fixture Worker under `wrangler dev`, its MCP tools per board, wake events
// from the partyline wake channel, and the fixture's test-only routes for
// policy knobs, the store dump and moving a board to the fixture's second
// home. Needs the release wasm build and Node.

import { runConformance } from "@caravanserai/conformance";
import { type BoardHandle, type HostDriver, mcpAgent, type Wake, type WakeEvent } from "@caravanserai/conformance/driver";
import { type AgentName, type Knobs, token } from "@caravanserai/conformance/policy";
import { afterAll, beforeAll, describe } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { freePort, partyline, startWrangler, WASM } from "./wrangler";

const present = existsSync(WASM);
/** The fixture's second home (test/fixture/main.ts). */
const HOME_B = "https://b.home.test";
if (!present && process.env.CI) throw new Error(`wasm module missing at ${WASM.pathname}`);

describe.skipIf(!present)("conformance: durable object host", () => {
  let wrangler: { child: ChildProcess; log: () => string } | undefined;
  let driver: HostDriver;

  beforeAll(async () => {
    const port = await freePort();
    wrangler = await startWrangler(port);
    const base = new URL(`http://127.0.0.1:${port}/`);
    const at = (prefix: string, path: string) => new URL(`${prefix}${path}`, base);
    const json = async <T>(r: Response, what: string): Promise<T> => {
      if (r.status !== 200) throw new Error(`${what}: ${r.status} ${await r.text()}`);
      return (await r.json()) as T;
    };

    // Home A is the fixture's root, home B its second home under /b; a
    // board moves from A to B (the fixture has no third home).
    const handle = (prefix: string, created: { board: string; key: string; locator: string }, knobs?: Knobs): BoardHandle => {
      const { board, key, locator } = created;
      const mcp = at(prefix, `/boards/${board}/mcp`);
      const hook = (what: string) => at(prefix, `/test/boards/${board}/${what}`);
      let current = knobs;
      const setKnobs = async (k: Knobs) => {
        const r = await fetch(hook("knobs"), { method: "POST", body: JSON.stringify(k) });
        if (r.status !== 204) throw new Error(`knobs: ${r.status} ${await r.text()}`);
        current = k;
      };
      return {
        board,
        key,
        locator,
        mcp,
        a2a: at(prefix, `/boards/${board}/a2a`),
        agentCard: at(prefix, `/boards/${board}/.well-known/agent-card.json`),
        agent: (name) => mcpAgent(mcp, token(name)),
        withToken: (t) => mcpAgent(mcp, t),
        knobs: setKnobs,
        async dump() {
          return json<{ receipts: string[]; envelopes: string[] }>(await fetch(hook("dump")), "dump");
        },
        async home() {
          // The real route: no token.
          const r = await fetch(at(prefix, `/boards/${board}/home`));
          if (r.status !== 200) throw new Error(`home: ${r.status} ${await r.text()}`);
          return r.text();
        },
        async move() {
          if (prefix !== "") throw new Error("the fixture moves boards from home A to home B only");
          const to = { board, key, locator: `${HOME_B}/boards/${board}` };
          // The new home makes the key the seed is sealed to (F-11).
          const { key: sealTo } = await json<{ key: string }>(await fetch(at("/b", `/test/boards/${board}/prepare`), { method: "POST" }), "prepare");
          const moved = await json<{ export: string; sealedSeed?: string }>(
            await fetch(hook("move"), { method: "POST", body: JSON.stringify({ locator: to.locator, to: sealTo }) }),
            "move",
          );
          const next = handle("/b", to);
          // The board's knobs are host policy: the new home gets the same.
          if (current) await next.knobs(current);
          await json(
            await fetch(at("/b", `/test/boards/${board}/import`), {
              method: "POST",
              body: JSON.stringify({ export: moved.export, locator: to.locator, sealedSeed: moved.sealedSeed }),
            }),
            "import",
          );
          // The old home deletes its copy of the key (section 12.4, step 5).
          const released = await fetch(hook("release"), { method: "POST" });
          if (released.status !== 204) throw new Error(`release: ${released.status} ${await released.text()}`);
          return next;
        },
        async wake(agent: AgentName): Promise<Wake> {
          const url = `ws://${base.host}${prefix}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?v=1&token=${token(agent)}`;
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
    };

    driver = {
      name: "durable-object",
      async board(): Promise<BoardHandle> {
        const created = await json<{ board: string; key: string; locator: string }>(
          await fetch(at("", "/test/boards"), { method: "POST" }),
          "board create",
        );
        return handle("", created);
      },
    };
  }, 150_000);

  afterAll(() => {
    wrangler?.child.kill();
  });

  runConformance(() => driver);
});
