// The Origin check that the MCP, A2A and wake endpoints share (origin.ts):
// one table, and the same decision at each. Needs no wasm.

import { describe, expect, test } from "bun:test";
import { a2aHandler } from "../src/a2a";
import { mcpHandler } from "../src/mcp";
import { type WakeData, wakeHandler } from "../src/wake";

const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MOVED = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const AT = `http://localhost/boards/${BOARD}`;

type Asked = { origin?: string | undefined; token?: boolean };

/** The three endpoints with one set of options, and how often a token was checked. */
function endpoints(allowedOriginHostnames?: readonly string[]) {
  let checks = 0;
  const options = {
    authenticate: () => {
      checks++;
      return "alice";
    },
    ...(allowedOriginHostnames && { allowedOriginHostnames }),
  };
  const host = {
    moved: (board: string) => (board === MOVED ? `https://b.test/boards/${MOVED}` : undefined),
    has: (board: string) => board === BOARD,
    unavailable: () => new Map(),
    cards: async () => ({ ok: { cards: [], total: 0, more: false } }),
  } as never;
  const mcp = mcpHandler({ host, ...options });
  const a2a = a2aHandler({ host, ...options });
  const wake = wakeHandler({ host, ...options });
  const headers = ({ origin, token = true }: Asked) => ({ ...(origin !== undefined && { origin }), ...(token && { authorization: "Bearer t" }) });
  const post = (url: string, method: string, asked: Asked) =>
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "a2a-version": "1.0", ...headers(asked) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    });
  return {
    checks: () => checks,
    mcp: (asked: Asked) => mcp(post(`${AT}/mcp`, "tools/list", asked)),
    a2a: async (asked: Asked, at = AT) => (await a2a(post(`${at}/a2a`, "ListTasks", asked)))!,
    card: async (asked: Asked) => (await a2a(new Request(`${AT}/.well-known/agent-card.json`, { headers: headers(asked) })))!,
    /** What the socket carries once it is accepted. */
    async wake(asked: Asked, at = AT): Promise<WakeData> {
      let data: WakeData | undefined;
      const upgrade = (_: Request, given: { data: WakeData }) => ((data = given.data), true);
      const req = new Request(`${at}/partyline/wake/alice?v=1`, { headers: { upgrade: "websocket", ...headers(asked) } });
      expect(await wake.fetch(req, { upgrade })).toBeNull();
      return data!;
    },
    plainWake: async (asked: Asked) =>
      (await wake.fetch(new Request(`${AT}/partyline/wake/alice?v=1`, { headers: headers(asked) }), { upgrade: () => false }))!,
  };
}

const REFUSED = { code: 4403, reason: "origin refused" };

describe("the Origin check of the MCP, A2A and wake endpoints", () => {
  const LISTED = ["app.example", "moz-extension://*"];
  const HOSTNAME = (name: string) => `Invalid Origin: ${name}`;
  const HEADER = (value: string) => `Invalid Origin header: ${value}`;
  /** A list, an Origin, and the message of its refusal; without one it passes. */
  const TABLE: [list: readonly string[] | undefined, origin: string | undefined, refusal?: string][] = [
    [undefined, undefined],
    [undefined, ""],
    [undefined, "http://localhost:3000"],
    [undefined, "https://127.0.0.1:1"],
    [undefined, "http://[::1]:9"],
    [undefined, "https://app.example", HOSTNAME("app.example")],
    [undefined, "https://localhost.app.example", HOSTNAME("localhost.app.example")],
    [undefined, "https://boards.me.workers.dev", HOSTNAME("boards.me.workers.dev")],
    [undefined, "null", HEADER("null")],
    [undefined, "file://", HEADER("file://")],
    [undefined, "no url", HEADER("no url")],
    [LISTED, undefined],
    [LISTED, "https://app.example"],
    [LISTED, "https://app.example:8443"],
    [LISTED, "moz-extension://4e1c0f5a"],
    [LISTED, "chrome-extension://4e1c0f5a", HOSTNAME("4e1c0f5a")],
    [LISTED, "https://other.example", HOSTNAME("other.example")],
    [LISTED, "http://localhost:3000", HOSTNAME("localhost")],
    [LISTED, "null", HEADER("null")],
    [[], undefined],
    [[], "http://localhost:3000", HOSTNAME("localhost")],
  ];

  for (const [list, origin, refusal] of TABLE) {
    const what = `${origin === undefined ? "no Origin" : JSON.stringify(origin)} with ${list ? `the list ${JSON.stringify(list)}` : "the default"}`;
    test(`${what} ${refusal ? "is refused" : "passes"} at each`, async () => {
      const at = endpoints(list);
      const [mcp, a2a, wake] = [await at.mcp({ origin }), await at.a2a({ origin }), await at.wake({ origin })];
      if (refusal === undefined) {
        expect([mcp.status, a2a.status]).toEqual([200, 200]);
        expect(await mcp.json()).toMatchObject({ result: { tools: expect.any(Array) } });
        expect(await a2a.json()).toMatchObject({ result: { tasks: [] } });
        expect(wake).toMatchObject({ board: BOARD, agent: "alice" });
        expect(at.checks()).toBe(3);
        return;
      }
      const plain = await at.plainWake({ origin });
      expect([mcp.status, a2a.status, plain.status]).toEqual([403, 403, 403]);
      expect(await mcp.json()).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: refusal }, id: null });
      for (const res of [a2a, plain]) expect(await res.json()).toEqual({ error: "invalid_origin", message: refusal });
      expect(wake).toEqual({ refuse: REFUSED });
      // The token was not looked at.
      expect(at.checks()).toBe(0);
    });
  }

  test("an Origin is refused before the token, a moved board and an unknown one", async () => {
    const at = endpoints();
    const asked = { origin: "https://app.example", token: false };
    expect([(await at.mcp(asked)).status, (await at.a2a(asked)).status, (await at.plainWake(asked)).status]).toEqual([403, 403, 403]);
    expect(await at.wake(asked)).toEqual({ refuse: REFUSED });
    for (const board of [MOVED, "01ARZ3NDEKTSV4RRFFQ69G5FAX"]) {
      const url = `http://localhost/boards/${board}`;
      expect((await at.a2a(asked, url)).status).toBe(403);
      expect(await at.wake(asked, url)).toEqual({ refuse: REFUSED });
    }
  });

  test("the Agent Card is public: any Origin reads it, whatever the list", async () => {
    for (const list of [undefined, LISTED, []]) {
      for (const origin of [undefined, "https://other.example", "null", "no url"]) {
        const res = await endpoints(list).card({ origin, token: false });
        expect([list, origin, res.status]).toEqual([list, origin, 200]);
        expect(await res.json()).toHaveProperty("supportedInterfaces");
      }
    }
  });
});
