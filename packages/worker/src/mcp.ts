// The MCP server for one request: the eleven tools over a ToolHost, with the
// agent taken from the request's authInfo. No Workers imports, so it runs
// (and is tested) anywhere.

import type { CallerHold } from "@caravanserai/core/hold";
import { callTool, HostFailure, serverInstructions, TOOL_DEFINITIONS, type ToolHost } from "@caravanserai/core/tools";
import { McpServer, type AuthInfo, type ListToolsResult } from "@modelcontextprotocol/server";

/**
 * An SDK v2 MCP server with the eleven tools, registered as raw handlers so
 * their JSON Schemas are the spec's own. The agent comes from the request's
 * authInfo, which the Worker filled in from the verified token, and so does
 * the board its instructions name. `hold` makes what goes with an `inbox`
 * call, if that call waits.
 */
export function toolServer(
  host: ToolHost,
  authInfo: AuthInfo | undefined,
  info: { name: string; version: string },
  hold?: () => CallerHold,
): McpServer {
  const agent = authInfo?.extra?.agent;
  if (typeof agent !== "string") throw new Error("MCP request without an authenticated agent");
  const board = authInfo?.extra?.board;
  const instructions = serverInstructions(agent, typeof board === "string" ? board : undefined);
  const mcp = new McpServer(info, { capabilities: { tools: {} }, instructions });
  const server = mcp.server;
  // The spec schemas are plain JSON Schema objects; the SDK types them narrower.
  const tools = TOOL_DEFINITIONS.map((t) => ({ ...t })) as unknown as ListToolsResult["tools"];
  server.setRequestHandler("tools/list", async () => ({ tools }));
  server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args } = request.params;
    const caller = name === "inbox" ? hold?.() : undefined;
    let result;
    try {
      result = await callTool(host, agent, name, args, caller?.hold);
    } catch (e) {
      // Not a refusal of the call: report it as an internal error so a
      // client retries rather than treating it as final. The message is
      // fixed whatever the host put in the failure: the host reports the
      // detail itself (boardTools sends it to onError).
      if (e instanceof HostFailure) throw new Error("the board is unavailable");
      throw e;
    } finally {
      caller?.end();
    }
    const definition = TOOL_DEFINITIONS.find((t) => t.name === name);
    return server.projectCallToolResult(
      { ...result, content: [{ type: "text", text: JSON.stringify(result.structuredContent) }] },
      definition?.outputSchema,
    );
  });
  return mcp;
}
