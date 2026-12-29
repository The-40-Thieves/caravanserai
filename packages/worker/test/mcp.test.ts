// The MCP server's view of a failing host: an internal error with a fixed
// message, whatever text the host's failure carried. And the Bun host's Origin
// check, which has to answer as the one of the SDK that this host runs.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, test } from "bun:test";
import { HostFailure, serverInstructions, TOOL_DEFINITIONS, type ToolHost } from "@caravanserai/core/tools";
import { mcpHandler } from "@caravanserai/core/mcp";
import { InMemoryTransport, localhostAllowedOrigins, originValidationResponse } from "@modelcontextprotocol/server";
import { toolServer } from "../src/mcp";

const BOARD = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("toolServer", () => {
  test("a host failure reaches the client as a fixed message", async () => {
    const fail = async () => {
      throw new HostFailure("SQLITE_CORRUPT at /var/do/board.sqlite");
    };
    const host = { send: fail, inbox: fail, ack: fail, ready: fail, getCard: fail, listCards: fail, whoami: fail } as unknown as ToolHost;
    const authInfo = { token: "t", clientId: "c", scopes: [], extra: { agent: "bob", board: BOARD } };
    const server = toolServer(host, authInfo, { name: "test", version: "0" });
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    await server.connect(serverEnd);
    const client = new Client({ name: "test", version: "0" });
    // The v2 transport speaks the same messages; only its types differ.
    await client.connect(clientEnd as never);
    expect(client.getInstructions()).toBe(serverInstructions("bob", BOARD));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.annotations as unknown)).toEqual(TOOL_DEFINITIONS.map((t) => t.annotations));
    const failure = await client.callTool({ name: "inbox", arguments: { board: BOARD } }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("the board is unavailable");
    expect((failure as Error).message).not.toContain("SQLITE");
    await client.close();
  });
});

describe("the Origin check of the Bun host", () => {
  const ORIGINS = [
    undefined, "", "null", "file://", "no url", "localhost", "http://localhost", "http://localhost:3000", "https://localhost.", "HTTPS://LOCALHOST",
    "https://127.0.0.1:1", "http://127.1", "http://[::1]:9", "https://app.example", "https://app.example:8443", "https://sub.app.example",
    "https://localhost.evil.example", "https://app.example@evil.example", "moz-extension://4e1c0f5a", "chrome-extension://4e1c0f5a",
  ];
  const LISTS = [undefined, [], ["app.example"], ["4e1c0f5a"], ["moz-extension://*"], ["https://*", "*"], ["https://app.example"], ["null", "null://*", "file://", "file://*", ""]];

  test("gives the status and body of the SDK's, for every Origin and list", async () => {
    let refused = 0;
    for (const list of LISTS) {
      const handle = mcpHandler({ host: {} as ToolHost, authenticate: () => undefined, ...(list && { allowedOriginHostnames: list }) });
      for (const origin of ORIGINS) {
        const req = () => new Request("http://localhost/mcp", { headers: origin === undefined ? {} : { origin } });
        const theirs = originValidationResponse(req(), list ?? localhostAllowedOrigins());
        const ours = await handle(req());
        // One that passes goes on to the token check, and has no token.
        expect([list, origin, ours.status]).toEqual([list, origin, theirs?.status ?? 401]);
        if (!theirs) continue;
        refused++;
        expect(await ours.json()).toEqual(await theirs.json());
      }
    }
    expect(refused).toBeGreaterThan(LISTS.length);
    expect(refused).toBeLessThan(LISTS.length * (ORIGINS.length - 2));
  });
});
