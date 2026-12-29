// The MCP endpoint for the Bun host: Streamable HTTP, stateless (a server and
// transport per request), the eleven tools from tools.ts and nothing else.
// Authentication is the token check of spec section 14, and its agent id is
// the sender of every call. The Origin check and the `moved` refusal come
// before it.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type CallerHold, callerHold } from "./hold";
import { MAX_BODY_BYTES, readBody, type TokenResult, tooLarge, type Verified, verified } from "./request";
import { resourceMetadataUrl } from "./resource-metadata";
import { callTool, envelopeBoard, HostFailure, onlyBoards, serverInstructions, TOOL_DEFINITIONS, type ToolHost } from "./tools";

export { MAX_BODY_BYTES, type TokenResult, type TokenStanding, type Verified } from "./request";

/**
 * The most bytes read of a request without a bearer token, which can only be
 * told that a board moved or that it needs a token. Room for a `send` of the
 * largest envelope (section 3.1).
 */
const MAX_TOKENLESS_BODY_BYTES = 512 * 1024;

export type McpOptions = {
  host: ToolHost;
  /**
   * Called when `authenticate` throws ("token check", the request gets a
   * 503, or an `inbox` call that waited an internal error) or the host fails
   * a tool call ("call", the client gets an internal error with a fixed
   * message). Default: console.error.
   */
  onError?: (error: unknown, during: "token check" | "call") => void;
  /**
   * This endpoint's own public address, `{origin}/boards/{board}/mcp`, when
   * its metadata is published (`resourceMetadataHandler` in
   * @caravanserai/core/resource-metadata). A 401 then names the document, so
   * that a client finds your OAuth issuer. Leave it out for static tokens.
   * The token check does not read it: give the same address to
   * `authenticate` of @caravanserai/standalone. Throws a TypeError unless it
   * is an https URL, or http on a loopback host, in its normal form: lower
   * case, no default port.
   */
  resource?: string;
  /** Server name and version reported in the MCP handshake. */
  name?: string;
  version?: string;
  /**
   * Hostnames of the browser Origins this endpoint accepts, on any port. A
   * request without an Origin always passes. A list replaces the default:
   * localhost, 127.0.0.1 and [::1]. List your public hostname if a page there
   * calls the board. `{scheme}://*`, such as `moz-extension://*`, stands for
   * every origin of that scheme; it does not work for http and https. An
   * Origin without a hostname, such as `null` or `file://`, is always refused.
   */
  allowedOriginHostnames?: readonly string[];
} & (
  | {
      /** The one board this handler serves: a call naming another is refused with `wrong_board`. */
      board: string;
      /** The token check, as below, told the board. A token accepted only for other boards is refused. */
      authenticate: (token: string, board: string) => TokenResult | Promise<TokenResult>;
    }
  | {
      board?: undefined;
      /**
       * The token check (section 14): the agent id for a bearer token, or
       * what the check verified, or undefined to refuse; throw when the
       * check itself fails. A token accepted for some boards only acts on
       * those: a call naming another is refused with `wrong_board`.
       * An `inbox` call that waited has its token checked once more before
       * it gets its page, so the check must take the same token twice.
       * `expiresAt` and `standing` in its answer end such a wait on time.
       * Standalone defaults: `authenticate` in
       * @caravanserai/standalone/tokens.
       */
      authenticate: (token: string) => TokenResult | Promise<TokenResult>;
    }
);

/** The token check that follows the wait of an `inbox` call failed: a host failure, reported as what it is. */
class TokenCheckFailed extends HostFailure {}

const DEFAULT_INFO = { name: "caravanserai", version: "1" } as const;

const LOCAL_ORIGINS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"];

/**
 * The 403 for a request from a page whose Origin is not in `allowed`, with the
 * body that the Durable Object host gives. A page that got a name of its own to
 * point here (DNS rebinding) sends that name as its Origin, so it is refused too.
 */
function refusedOrigin(req: Request, allowed: readonly string[]): Response | undefined {
  const origin = req.headers.get("origin");
  if (!origin) return undefined;
  const url = URL.parse(origin);
  let message = `Invalid Origin header: ${origin}`;
  if (url && url.hostname !== "") {
    if (allowed.includes(url.hostname)) return undefined;
    if (!/^https?:$/.test(url.protocol) && allowed.includes(`${url.protocol}//*`)) return undefined;
    message = `Invalid Origin: ${url.hostname}`;
  }
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status: 403 });
}

/** `metadata` is the URL of the endpoint's resource metadata, if it has any (RFC 9728 section 5.1). */
function unauthenticated(message: string, metadata?: string): Response {
  const challenge = 'Bearer realm="caravanserai"' + (metadata === undefined ? "" : `, resource_metadata="${metadata}"`);
  return Response.json({ error: "unauthenticated", message }, { status: 401, headers: { "WWW-Authenticate": challenge } });
}

/**
 * The MCP server for one authenticated agent. The tools are registered as raw
 * handlers so their JSON Schemas are the spec's own, not converted from zod.
 * `onError` gets every host failure; the client gets a fixed message, as the
 * failure's text can carry internals (paths, SQL). `board` is the one board
 * the server is for, if there is only one: its instructions then name it.
 * `hold` makes what goes with an `inbox` call on the board it is given, if
 * that call waits.
 */
export function toolServer(
  host: ToolHost,
  agent: string,
  info: { name: string; version: string } = DEFAULT_INFO,
  onError: (error: unknown) => void = (e) => console.error("MCP tool call failed", e),
  board?: string,
  hold?: (board: string) => CallerHold,
): McpServer {
  const mcp = new McpServer(info, { capabilities: { tools: {} }, instructions: serverInstructions(agent, board) });
  const server = mcp.server;
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...TOOL_DEFINITIONS] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const caller = name === "inbox" && typeof args?.board === "string" ? hold?.(args.board) : undefined;
    try {
      const result = await callTool(host, agent, name, args, caller?.hold);
      // structuredContent for clients that read it; the same JSON as text for those that do not.
      return { ...result, content: [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }] };
    } catch (e) {
      // A host failure is not a refusal of the call: report it as an
      // internal error so a client retries rather than treating it as final.
      onError(e);
      throw new Error("the board is unavailable");
    } finally {
      caller?.end();
    }
  });
  return mcp;
}

/**
 * The boards a request's tool calls name. One endpoint can serve every
 * board, so the board is read from the JSON-RPC body: each `tools/call` (a
 * single message or any member of a batch) names it in `arguments.board`, or
 * for `send` in `arguments.envelope.board`. Other messages (initialize,
 * tools/list) name none.
 */
function namedBoards(body: unknown): string[] {
  const boards: string[] = [];
  for (const m of Array.isArray(body) ? body : [body]) {
    if (m === null || typeof m !== "object" || (m as { method?: unknown }).method !== "tools/call") continue;
    const params = (m as { params?: { name?: unknown; arguments?: unknown } }).params;
    const args = params?.arguments as Record<string, unknown> | undefined;
    if (args === null || typeof args !== "object") continue;
    const board = typeof args.board === "string" ? args.board : params?.name === "send" ? envelopeBoard(args.envelope) : undefined;
    if (typeof board === "string") boards.push(board);
  }
  return boards;
}

/** A JSON string that is a board id, in the body itself or in an envelope given as text. */
const BOARD_STRING = /"([0-9A-HJKMNP-TV-Z]{26})\\?"/g;

/** A request body, parsed at most once, and only when asked for. */
class Body {
  #parsed: { value: unknown } | undefined;

  constructor(readonly text: string) {}

  /** The parsed body; null, which is no JSON-RPC message, for text that is not JSON. */
  get value(): unknown {
    if (!this.#parsed) {
      try {
        this.#parsed = { value: JSON.parse(this.text) };
      } catch {
        this.#parsed = { value: null };
      }
    }
    return this.#parsed.value;
  }
}

/**
 * The first board the request's calls name that has moved, and where to.
 * The body is parsed only on a host with moved boards, and then only if one
 * of their ids is somewhere in its text or the text holds a \u escape, which
 * could spell one: a caller nobody has checked yet costs one scan of it, or
 * at most one parse.
 */
async function movedBoard(host: ToolHost, body: Body): Promise<[board: string, home: string] | undefined> {
  if (!host.moved || host.anyMoved?.() === false) return undefined;
  if (!body.text.includes("\\u")) {
    let named = false;
    for (const id of new Set([...body.text.matchAll(BOARD_STRING)].map((m) => m[1]!))) named ||= (await host.moved(id)) !== undefined;
    if (!named) return undefined;
  }
  for (const board of new Set(namedBoards(body.value))) {
    const home = await host.moved(board);
    if (home !== undefined) return [board, home];
  }
  return undefined;
}

/** A fetch handler serving the MCP endpoint. Mount it at your MCP path. */
export function mcpHandler(options: McpOptions): (req: Request) => Promise<Response> {
  const { host, board } = options;
  const info = { name: options.name ?? DEFAULT_INFO.name, version: options.version ?? DEFAULT_INFO.version };
  const origins = [...(options.allowedOriginHostnames ?? LOCAL_ORIGINS)];
  const metadata = options.resource === undefined ? undefined : resourceMetadataUrl(options.resource);
  const report = (e: unknown, during: "token check" | "call") => {
    try {
      (options.onError ?? ((err, what) => console.error(`MCP ${what} failed`, err)))(e, during);
    } catch {
      // A broken reporter must not turn the answer into a failed request.
    }
  };
  return async (req) => {
    const refused = refusedOrigin(req, origins);
    if (refused) return refused;
    const token = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    let body: Body | undefined;
    if (req.method === "POST") {
      const limit = token === undefined ? MAX_TOKENLESS_BODY_BYTES : MAX_BODY_BYTES;
      // A body that breaks off is no JSON-RPC message; the transport says so.
      const text = await readBody(req, limit).catch(() => "");
      if (text === undefined) return tooLarge(limit);
      body = new Body(text);
    }
    // Section 10 step 1: a call to a moved board is answered with `moved`
    // before the token check, so any caller learns where the board went.
    let moved: [board: string, home: string] | undefined;
    if (board !== undefined) {
      const home = await host.moved?.(board);
      if (home !== undefined) moved = [board, home];
    } else if (body) {
      moved = await movedBoard(host, body);
    }
    if (moved) {
      return Response.json({ error: "moved", message: `board ${moved[0]} has moved`, details: { home: moved[1] } }, { status: 409 });
    }
    if (token === undefined) return unauthenticated("a bearer token is required", metadata);
    const check = async (): Promise<Verified | undefined> =>
      verified(await (options.board === undefined ? options.authenticate(token) : options.authenticate(token, options.board)), board);
    let who: Verified | undefined;
    const asked = Date.now();
    try {
      who = await check();
    } catch (e) {
      // A check that failed (an unreachable JWKS, say) says nothing about
      // the token: fail closed with 503, not a 401 that would send the
      // client off to get a new token.
      report(e, "token check");
      // Section 14: the body of this 503 is host-defined.
      return Response.json({ error: "unavailable", message: "token check failed" }, { status: 503 });
    }
    if (who === undefined) return unauthenticated("token refused", metadata);

    const boards = board !== undefined ? [board] : who.boards;
    const again = () => check().catch((e) => Promise.reject(new TokenCheckFailed("token check failed", { cause: e })));
    const hold = (on: string) => callerHold(who, { board: on, asked, again, left: req.signal });
    const failed = (e: unknown) => (e instanceof TokenCheckFailed ? report(e.cause, "token check") : report(e, "call"));
    const server = toolServer(boards ? onlyBoards(host, boards) : host, who.agent, info, failed, boards?.length === 1 ? boards[0] : undefined, hold);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // Answer with plain JSON: no call streams progress.
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, body && { parsedBody: body.value });
    } finally {
      // Stateless: this pair served its one request.
      void server.close();
    }
  };
}
