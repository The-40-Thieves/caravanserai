// The MCP server's view of a failing host: an internal error with a fixed
// message, whatever text the host's failure carried.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, test } from "bun:test";
import { HostFailure, serverInstructions, TOOL_DEFINITIONS, type ToolHost } from "@caravanserai/core/tools";
import { InMemoryTransport } from "@modelcontextprotocol/server";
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
