// Board handles on the fixture Worker's homes under `wrangler dev`, for the
// conformance drivers: the Durable Object driver (conformance.test.ts) and
// the driver that moves boards between a Bun home and a Durable Object home
// (cross-host.test.ts); the Bun side of that one is packages/core/test/bun-driver.ts. Home A is the fixture's root, home B its second home
// under /b (test/fixture/main.ts).

import { type BoardHandle, mcpAgent, type Wake, type WakeEvent } from "@caravanserai/conformance/driver";
import { type AgentName, boardToken, type Knobs, token } from "@caravanserai/conformance/policy";
import { partyline } from "./wrangler";

/** A board as a home created or imported it. */
export interface Created {
  board: string;
  key: string;
  locator: string;
}

/** What a move needs from the handle it starts at. */
export interface MoveFrom {
  created: Created;
  /** The board's knobs, if any were set: host policy moves with the board. */
  knobs: Knobs | undefined;
  /** POST to one of the board's test routes at this home. */
  hook: (what: string, body?: unknown) => Promise<Response>;
}

/** The fixture's homes, reached at `base`. */
export class FixtureHomes {
  constructor(readonly base: URL) {}

  url(prefix: string, path: string): URL {
    return new URL(`${prefix}${path}`, this.base);
  }

  /** The locator the fixture's home at `prefix` gives `board`. */
  locator(prefix: string, board: string): string {
    return `https://${prefix.slice(1) || "a"}.home.test/boards/${board}`;
  }

  async json<T>(r: Response, what: string): Promise<T> {
    if (r.status !== 200) throw new Error(`${what}: ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
  }

  /** POST to a board's test route at the home at `prefix`. */
  hook(prefix: string, board: string, what: string, body?: unknown): Promise<Response> {
    return fetch(this.url(prefix, `/test/boards/${board}/${what}`), {
      method: "POST",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  /** Create a board at the home at `prefix`. */
  async create(prefix: string): Promise<Created> {
    return this.json<Created>(await fetch(this.url(prefix, "/test/boards"), { method: "POST" }), "board create");
  }

  /** The key a board moving to the home at `prefix` is sealed to (F-11). */
  async prepare(prefix: string, board: string): Promise<string> {
    return (await this.json<{ key: string }>(await this.hook(prefix, board, "prepare"), "prepare")).key;
  }

  /** Import a moved board at the home at `prefix`. */
  async import(prefix: string, board: string, moved: { export: string; sealedSeed?: string }, locator: string): Promise<void> {
    await this.json(await this.hook(prefix, board, "import", { export: moved.export, locator, sealedSeed: moved.sealedSeed }), "import");
  }

  /** Move a board out of the home at `prefix` to `locator`, sealing its seed to `to`. */
  async moveOut(prefix: string, board: string, locator: string, to: string): Promise<{ export: string; sealedSeed?: string }> {
    return this.json(await this.hook(prefix, board, "move", { locator, to }), "move");
  }

  /** The old home deletes its copy of the key (section 12.4, step 5). */
  async release(prefix: string, board: string): Promise<void> {
    const r = await this.hook(prefix, board, "release");
    if (r.status !== 204) throw new Error(`release: ${r.status} ${await r.text()}`);
  }

  async setKnobs(prefix: string, board: string, k: Knobs): Promise<void> {
    const r = await this.hook(prefix, board, "knobs", k);
    if (r.status !== 204) throw new Error(`knobs: ${r.status} ${await r.text()}`);
  }

  /**
   * A handle on a board at the home at `prefix`. `move` moves it on; the
   * handle refuses to move when it is not given.
   */
  handle(prefix: string, created: Created, move?: (from: MoveFrom) => Promise<BoardHandle>, knobs?: Knobs): BoardHandle {
    const { board, key, locator } = created;
    const mcp = this.url(prefix, `/boards/${board}/mcp`);
    let current = knobs;
    return {
      board,
      key,
      locator,
      mcp,
      a2a: this.url(prefix, `/boards/${board}/a2a`),
      agentCard: this.url(prefix, `/boards/${board}/.well-known/agent-card.json`),
      agent: (name) => mcpAgent(mcp, token(name)),
      withToken: (t) => mcpAgent(mcp, t),
      knobs: async (k: Knobs) => {
        await this.setKnobs(prefix, board, k);
        current = k;
      },
      boardToken: async (agent) => boardToken(agent, board),
      holdCascades: async () => {
        const held = { ...current, hold_cascades: true };
        await this.setKnobs(prefix, board, held);
        current = held;
      },
      onWake: async (agent, seen) => {
        const url = `ws://${this.base.host}${prefix}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?v=1&token=${token(agent)}`;
        const socket = partyline(url, (f) => {
          if (f.t === "event") seen(f.event as WakeEvent);
        });
        await socket.until(() => socket.frames.some((f) => f.t === "hello"), "hello");
        return { close: () => socket.close() };
      },
      dump: async () => this.json<{ receipts: string[]; envelopes: string[] }>(await fetch(this.url(prefix, `/test/boards/${board}/dump`)), "dump"),
      home: async () => {
        // The real route: no token.
        const r = await fetch(this.url(prefix, `/boards/${board}/home`));
        if (r.status !== 200) throw new Error(`home: ${r.status} ${await r.text()}`);
        return r.text();
      },
      move: async () => {
        if (!move) throw new Error(`this driver does not move boards from home ${prefix || "A"}`);
        return move({ created, knobs: current, hook: (what, body) => this.hook(prefix, board, what, body) });
      },
      wake: async (agent: AgentName): Promise<Wake> => {
        const url = `ws://${this.base.host}${prefix}/boards/${board}/partyline/wake/${encodeURIComponent(agent)}?v=1&token=${token(agent)}`;
        const socket = partyline(url);
        await socket.until(() => socket.frames.some((f) => f.t === "hello"), "hello");
        const events: WakeEvent[] = [];
        // Copy events out as they arrive; frames is appended in place.
        let seen = 0;
        const copy = () => {
          for (; seen < socket.frames.length; seen++) {
            const f = socket.frames[seen]!;
            if (f.t === "event") events.push(f.event as WakeEvent);
          }
        };
        const pump = setInterval(copy, 10);
        return {
          events,
          close() {
            clearInterval(pump);
            // Frames that arrived since the last tick are events too.
            copy();
            socket.close();
          },
        };
      },
    };
  }
}
