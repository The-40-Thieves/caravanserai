// Item 27 of the suite (src/cases/inbox.ts) at a home that lacks `wait_ms`
// and `seen`: both hosts here have them, so no run of the suite meets one.

import { expect, test } from "bun:test";
import { refusesWaitItLacks } from "../src/cases/inbox";
import { mcpAgent } from "../src/driver";
import { needArgument } from "../src/optional";

const board = "01JF3Q2Z8X5V7W9Y0A1B2C3D4E";

/** Run `use` with a client of a home whose `inbox` takes only `board` and `limit`, and answers `wait_ms` with `refusal`. */
async function olderHome(refusal: object, use: (agent: Awaited<ReturnType<typeof mcpAgent>>) => Promise<void>): Promise<void> {
  const inputSchema = { type: "object", additionalProperties: false, required: ["board"], properties: { board: { type: "string" }, limit: { type: "integer" } } };
  const page = { structuredContent: { epoch: board, cursor: 0, items: [] } };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await req.json()) as { id?: number; method: string; params?: { arguments?: object } };
      if (id === undefined) return new Response(null, { status: 202 });
      const results: Record<string, object> = {
        initialize: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } },
        "tools/list": { tools: [{ name: "inbox", inputSchema }] },
        "tools/call": { content: [], ...("wait_ms" in (params?.arguments ?? {}) ? { isError: true, structuredContent: refusal } : page) },
      };
      return Response.json({ jsonrpc: "2.0", id, result: results[method] });
    },
  });
  const agent = await mcpAgent(new URL(`http://127.0.0.1:${server.port}/mcp`), "token-of-bob");
  try {
    await use(agent);
  } finally {
    await agent.close();
    await server.stop(true);
  }
}

const refusal = (path: string) => ({ error: "bad_request", message: `unknown argument ${path}`, details: { path, retry: "changed" } });

test("a home without the arguments passes when it refuses them by name, and skips the cases that need them", async () => {
  await olderHome(refusal("wait_ms"), async (agent) => {
    expect(["limit", "wait_ms", "seen", "toString"].filter((argument) => agent.takes("inbox", argument))).toEqual(["limit"]);
    expect(agent.takes("no_such_tool", "limit")).toBe(false);
    needArgument(agent, "inbox", "limit");
    expect(() => needArgument(agent, "inbox", "wait_ms")).toThrow("the server's inbox takes no wait_ms");
    await refusesWaitItLacks(agent, board);
  });
});

test("a home whose refusal does not name the argument does not pass", async () => {
  await olderHome(refusal("limit"), async (agent) => {
    await expect(refusesWaitItLacks(agent, board)).rejects.toThrow();
  });
});
