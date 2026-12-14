// The MCP endpoint for the Bun host: Streamable HTTP, stateless (a server and
// transport per request), the eight tools from tools.ts and nothing else.
// Authentication is the token check of spec section 14, and its agent id is
// the sender of every call. Only the `moved` refusal comes before it.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { callTool, HostFailure, TOOL_DEFINITIONS, type ToolHost } from "./tools";

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;

export interface McpOptions {
  host: ToolHost;
  /**
   * The token check (section 14): the agent id for a bearer token, or
   * undefined to refuse; throw when the check itself fails. Standalone
   * defaults: `authenticate` in @caravanserai/standalone/tokens.
   */
  authenticate: (token: string) => string | undefined | Promise<string | undefined>;
  /** Called when `authenticate` throws (the request gets a 503). Default: console.error. */
  onError?: (error: unknown) => void;
  /** Server name and version reported in the MCP handshake. */
  name?: string;
  version?: string;
}

const DEFAULT_INFO = { name: "caravanserai", version: "1" } as const;

function unauthenticated(message: string): Response {
  return Response.json(
    { error: "unauthenticated", message },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="caravanserai"' } },
  );
}

/**
 * The MCP server for one authenticated agent. The tools are registered as raw
 * handlers so their JSON Schemas are the spec's own, not converted from zod.
 */
export function toolServer(host: ToolHost, agent: string, info: { name: string; version: string } = DEFAULT_INFO): McpServer {
  const mcp = new McpServer(info, { capabilities: { tools: {} } });
  const server = mcp.server;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOL_DEFINITIONS] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await callTool(host, agent, request.params.name, request.params.arguments);
      // structuredContent for clients that read it; the same JSON as text for those that do not.
      return { ...result, content: [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }] };
    } catch (e) {
      // A host failure is not a refusal of the call: report it as an
      // internal error so a client retries rather than treating it as final.
      if (e instanceof HostFailure) throw new Error(`board host failed: ${e.message}`);
      throw e;
    }
  });
  return mcp;
}

/**
 * The boards a request's tool calls name. The board is not in the URL (one
 * endpoint serves every board), so it is read from the JSON-RPC body: each
 * `tools/call` (a single message or any member of a batch) names it in
 * `arguments.board`, or for `send` in `arguments.envelope.board`. Other
 * messages (initialize, tools/list) name none.
 */
async function namedBoards(req: Request): Promise<string[]> {
  let body: unknown;
  try {
    body = await req.clone().json();
  } catch {
    return [];
  }
  const boards: string[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m === null || typeof m !== "object" || (m as { method?: unknown }).method !== "tools/call") continue;
    const params = (m as { params?: { name?: unknown; arguments?: unknown } }).params;
    const args = params?.arguments as Record<string, unknown> | undefined;
    if (args === null || typeof args !== "object") continue;
    if (typeof args.board === "string") boards.push(args.board);
    else if (params?.name === "send") {
      let envelope = args.envelope;
      if (typeof envelope === "string") {
        try {
          envelope = JSON.parse(envelope);
        } catch {
          continue;
        }
      }
      const board = (envelope as { board?: unknown } | null)?.board;
      if (typeof board === "string") boards.push(board);
    }
  }
  return boards;
}

/** A fetch handler serving the MCP endpoint. Mount it at your MCP path. */
export function mcpHandler(options: McpOptions): (req: Request) => Promise<Response> {
  const info = { name: options.name ?? DEFAULT_INFO.name, version: options.version ?? DEFAULT_INFO.version };
  return async (req) => {
    // Section 10 step 1: a call to a moved board is answered with `moved`
    // before the token check, so any caller learns where the board went.
    if (options.host.moved && req.method === "POST") {
      for (const board of await namedBoards(req)) {
        const home = await options.host.moved(board);
        if (home !== undefined) {
          return Response.json({ error: "moved", message: `board ${board} has moved`, details: { home } }, { status: 409 });
        }
      }
    }
    const header = req.headers.get("authorization") ?? "";
    const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    if (!match) return unauthenticated("a bearer token is required");
    let agent: string | undefined;
    try {
      agent = await options.authenticate(match[1]!);
    } catch (e) {
      // A check that failed (an unreachable JWKS, say) says nothing about
      // the token: fail closed with 503, not a 401 that would send the
      // client off to get a new token.
      try {
        (options.onError ?? ((err) => console.error("token check failed", err)))(e);
      } catch {
        // A broken reporter must not turn the 503 into a failed request.
      }
      // Section 14: the body of this 503 is host-defined.
      return Response.json({ error: "unavailable", message: "token check failed" }, { status: 503 });
    }
    if (agent === undefined || !AGENT_ID.test(agent)) return unauthenticated("token refused");

    const server = toolServer(options.host, agent, info);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // Answer with plain JSON: no call streams progress.
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      // Stateless: this pair served its one request.
      void server.close();
    }
  };
}
