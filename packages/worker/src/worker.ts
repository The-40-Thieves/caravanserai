// The Worker in front of the board objects. Each board is one OAuth
// protected resource, `https://{host}/boards/{board}`: a token is bound to
// one board (its audience), checked by workers-oauth-provider's
// OAuthResourceServer before anything else runs. Under the resource:
//
//   /boards/{board}/mcp                   the eight tools (MCP, Streamable HTTP)
//   /boards/{board}/partyline/wake/{agent} the agent's wake events (partyline v1)
//
// The MCP server is built per request by the agents SDK's createMcpHandler;
// its tools call the board object over RPC with the authenticated agent id.

import { callTool, HostFailure, TOOL_DEFINITIONS, type ToolHost } from "@caravanserai/core/tools";
import { ULID } from "@caravanserai/core/ulid";
import {
  OAuthResourceServer,
  type OAuthResourceAuth,
  type OAuthResourceContext,
  type OAuthResourceTokenValidator,
} from "@cloudflare/workers-oauth-provider";
import { McpServer, type AuthInfo, type ListToolsResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { CHANNEL, CLOSE } from "./hub";
import { AGENT_HEADER, type BoardRpc, closedSocket } from "./object";

type Json = Record<string, unknown>;

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;
const BOARD_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})(\/.*)?$/;
const METADATA_PATH = /^\/\.well-known\/oauth-protected-resource\/boards\/([0-9A-HJKMNP-TV-Z]{26})$/;

export interface BoardWorkerOptions<Env, Props> {
  /** The Durable Object namespace of the board objects. */
  boards: (env: Env) => DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
  /** Issuers of tokens for the boards, published in each board's resource metadata. */
  authorizationServers: (env: Env) => string[];
  /**
   * The token check (spec section 14): validates a bearer token for one
   * board's resource. See OAuthResourceServerOptions.validateToken.
   */
  validateToken: (env: Env, request: Request) => OAuthResourceTokenValidator<Props>;
  /**
   * The agent id a validated token speaks for. Default: the token's subject
   * (`userId`). A result outside the agent_id grammar is refused.
   */
  identify?: (auth: OAuthResourceAuth, props: Props) => string | undefined;
  /**
   * Browser Origins the MCP endpoint accepts. Requests without an Origin
   * are always accepted. Default: localhost-class Origins only.
   */
  allowedOriginHostnames?: string[];
  /** Scopes a client asks for first (published, not enforced). */
  requiredScopes?: string[];
  /** Server name and version reported in the MCP handshake. */
  name?: string;
  version?: string;
}

function unauthenticated(message: string): Response {
  return Response.json(
    { error: "unauthenticated", message },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
  );
}

function wrongBoard(board: string): Json {
  return { error: "wrong_board", message: `board ${board} is not served at this resource`, status: 400 };
}

function isUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/**
 * The tools' view of one board object. The token is bound to this board, so
 * a call naming another board is refused, never routed. A failed RPC is a
 * host failure, which the transport reports as an internal error.
 */
export function boardTools(board: string, stub: BoardRpc): ToolHost {
  const rpc = async (call: () => Promise<Json>): Promise<Json> => {
    try {
      return await call();
    } catch (e) {
      throw new HostFailure(e instanceof Error ? e.message : String(e));
    }
  };
  return {
    send: (agent, envelope) => rpc(() => stub.send(agent, envelope)),
    inbox: async (b, agent, limit) => (b === board ? rpc(() => stub.inbox(agent, limit)) : wrongBoard(b)),
    ack: async (b, agent, epoch, through) => (b === board ? rpc(() => stub.ack(agent, epoch, through)) : wrongBoard(b)),
    ready: async (b, agent, limit) => (b === board ? rpc(() => stub.ready(agent, limit)) : wrongBoard(b)),
  };
}

/**
 * An SDK v2 MCP server with the eight tools, registered as raw handlers so
 * their JSON Schemas are the spec's own. The agent comes from the request's
 * authInfo, which the Worker filled in from the verified token.
 */
export function toolServer(host: ToolHost, authInfo: AuthInfo | undefined, info: { name: string; version: string }): McpServer {
  const agent = authInfo?.extra?.agent;
  if (typeof agent !== "string") throw new Error("MCP request without an authenticated agent");
  const mcp = new McpServer(info, { capabilities: { tools: {} } });
  const server = mcp.server;
  // The spec schemas are plain JSON Schema objects; the SDK types them narrower.
  const tools = TOOL_DEFINITIONS.map((t) => ({ ...t })) as unknown as ListToolsResult["tools"];
  server.setRequestHandler("tools/list", async () => ({ tools }));
  server.setRequestHandler("tools/call", async (request) => {
    const { name, arguments: args } = request.params;
    let result;
    try {
      result = await callTool(host, agent, name, args);
    } catch (e) {
      // Not a refusal of the call: report it as an internal error so a
      // client retries rather than treating it as final.
      if (e instanceof HostFailure) throw new Error(`board host failed: ${e.message}`);
      throw e;
    }
    const definition = TOOL_DEFINITIONS.find((t) => t.name === name);
    return server.projectCallToolResult(
      { ...result, content: [{ type: "text", text: JSON.stringify(result.structuredContent) }] },
      definition?.outputSchema,
    );
  });
  return mcp;
}

/** The Worker's fetch handler, serving every board behind its own resource. */
export function boardWorker<Env extends object = Cloudflare.Env, Props = unknown>(
  options: BoardWorkerOptions<Env, Props>,
): ExportedHandler<Env> {
  const info = { name: options.name ?? "caravanserai", version: options.version ?? "1" };
  const identify = options.identify ?? ((auth: OAuthResourceAuth) => auth.userId);

  const handler = {
    async fetch(request: Request, env: Env, ctx: OAuthResourceContext<Props>): Promise<Response> {
      const url = new URL(request.url);
      const [, board, rest = ""] = BOARD_PATH.exec(url.pathname) ?? [];
      if (!board) return new Response("Not Found", { status: 404 });
      let agent: string | undefined;
      try {
        agent = identify(ctx.auth, ctx.props);
      } catch {
        agent = undefined;
      }
      if (agent === undefined || !AGENT_ID.test(agent)) {
        return isUpgrade(request) ? closedSocket(CLOSE.unauthorized, "token refused") : unauthenticated("token refused");
      }
      const stub = options.boards(env).getByName(board);

      if (rest === "/mcp") {
        const host = boardTools(board, stub);
        const mcp = createMcpHandler((mctx) => toolServer(host, mctx.authInfo, info), {
          route: "/mcp",
          responseMode: "json",
          // Requests without an Origin (agents, daemons) always pass; browser
          // Origins are checked against this list (default: localhost-class).
          ...(options.allowedOriginHostnames && { allowedOriginHostnames: options.allowedOriginHostnames }),
        });
        const authInfo: AuthInfo = {
          token: ctx.auth.token,
          clientId: ctx.auth.clientId ?? agent,
          scopes: ctx.auth.scope,
          ...(ctx.auth.expiresAt !== undefined && { expiresAt: ctx.auth.expiresAt }),
          resource: new URL(ctx.auth.audience),
          extra: { agent, board },
        };
        // The handler serves one exact route; the board is already chosen.
        const inner = new URL(request.url);
        inner.pathname = "/mcp";
        return mcp.fetch(new Request(inner, request), { authInfo });
      }

      const wake = /^\/partyline\/([^/]+)\/([^/]+)$/.exec(rest);
      if (wake) {
        if (!isUpgrade(request)) return new Response("expected a WebSocket upgrade", { status: 426 });
        let channel: string;
        let id: string;
        try {
          channel = decodeURIComponent(wake[1]!);
          id = decodeURIComponent(wake[2]!);
        } catch {
          return closedSocket(CLOSE.malformed, "malformed path");
        }
        if (channel !== CHANNEL) return closedSocket(CLOSE.malformed, "unknown channel");
        // An agent reads only its own wake events.
        if (id !== agent) return closedSocket(CLOSE.forbidden, "not this agent's channel");
        // A fresh request: only what the object needs, nothing the client sent
        // besides the connect parameters.
        const forward = new URL(request.url);
        forward.searchParams.delete("token");
        return stub.fetch(new Request(forward, { headers: { upgrade: "websocket", [AGENT_HEADER]: agent } }));
      }

      return new Response("Not Found", { status: 404 });
    },
  };

  function resourceServer(origin: string, board: string, issuers: string[]): OAuthResourceServer<Env, Props> {
    return new OAuthResourceServer<Env, Props>({
      resourceMetadata: {
        resource: `${origin}/boards/${board}`,
        authorization_servers: issuers,
        resource_name: `caravanserai board ${board}`,
      },
      ...(options.requiredScopes && { requiredScopes: options.requiredScopes }),
      handler,
      validateToken: options.validateToken,
    });
  }

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const board = BOARD_PATH.exec(url.pathname)?.[1] ?? METADATA_PATH.exec(url.pathname)?.[1];
      if (!board || !ULID.test(board)) return new Response("Not Found", { status: 404 });
      const server = resourceServer(url.origin, board, options.authorizationServers(env));

      let incoming = request;
      if (isUpgrade(request) && !request.headers.has("authorization")) {
        // Browsers cannot set headers on a WebSocket: partyline carries the
        // token in the connect URL. Move it to the header the resource
        // server reads, and keep it out of the URL from here on.
        const token = url.searchParams.get("token");
        if (token) {
          const headers = new Headers(request.headers);
          headers.set("authorization", `Bearer ${token}`);
          url.searchParams.delete("token");
          incoming = new Request(url, { headers });
        }
      }
      const response = await server.fetch(incoming, env, ctx);
      if (isUpgrade(request) && (response.status === 401 || response.status === 403)) {
        return closedSocket(response.status === 401 ? CLOSE.unauthorized : CLOSE.forbidden, "token refused");
      }
      return response;
    },
  };
}
