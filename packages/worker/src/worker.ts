// The Worker in front of the board objects. Each board is an OAuth protected
// resource, `https://{host}/boards/{board}`, and so is its MCP endpoint: a
// token is bound to one board (its audience), checked by
// workers-oauth-provider's OAuthResourceServer before anything else runs. A
// token for the board's address is good at every endpoint under it, one for
// the MCP endpoint's address only there. Under the board:
//
//   /boards/{board}/mcp                   the eleven tools (MCP, Streamable HTTP)
//   /boards/{board}/partyline/wake/{agent} the agent's wake events (partyline v1)
//   /boards/{board}/a2a                   cards as A2A tasks (JSON-RPC, read-only)
//
// and outside it, with no token: `/boards/{board}/home`, the board's newest
// home record (section 12.3), and `/boards/{board}/.well-known/agent-card.json`,
// the board's A2A Agent Card. The routes that need a token refuse a browser
// Origin that is not allowed before anything else. A board that has moved
// (section 12.4) then refuses every request under it but `/home` with `moved`,
// before the token check.
//
// The MCP server is built per request by the agents SDK's createMcpHandler;
// its tools call the board object over RPC with the authenticated agent id.

import { A2A_PATH, AGENT_CARD_PATH, a2aCall, type AgentCardOptions, agentCardResponse, type CardSigner } from "@caravanserai/core/a2a";
import { ULID } from "@caravanserai/core/ulid";
import {
  OAuthError,
  OAuthResourceServer,
  type OAuthResourceAuth,
  type OAuthResourceContext,
  type OAuthResourceTokenValidator,
} from "@cloudflare/workers-oauth-provider";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { callerHold, type Verified } from "@caravanserai/core/hold";
import { CHANNEL, CLOSE } from "@caravanserai/core/hub";
import { LOCAL_ORIGINS, originError, originRpcError, refusedOrigin } from "@caravanserai/core/origin";
import { HostFailure } from "@caravanserai/core/tools";
import { AGENT_HEADER, type BoardRpc, closedSocket, EXPIRES_HEADER, movedRefusal } from "./object";
import { withBody } from "./body";
import { toolServer } from "./mcp";
import { serverName, type ServerNameOption } from "./name";
import { type OriginOption, originOf, type ServedAt } from "./origin";
import { boardTasks, boardTools } from "./tools";

export { toolServer } from "./mcp";
export { boardTasks, boardTools } from "./tools";

type Json = Record<string, unknown>;

/** How old the check of a token may be, in ms, when the call it lets in starts its work. */
const CHECK_MS = 1_000;

/** The spec's agent_id grammar (section 2). `@board` and other board names never match. */
const AGENT_ID = /^[A-Za-z0-9._:/+-][A-Za-z0-9._:@/+-]{0,255}$/;
const BOARD_PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})(\/.*)?$/;
/** The MCP endpoint, under a board's address. A protected resource of its own. */
const MCP_PATH = "/mcp";
const METADATA_PATH = /^\/\.well-known\/oauth-protected-resource\/boards\/([0-9A-HJKMNP-TV-Z]{26})(\/mcp)?$/;

/** The board's address, for either resource of the board. A board id never ends in `/mcp`. */
const boardAddress = (resource: string) => (resource.endsWith(MCP_PATH) ? resource.slice(0, -MCP_PATH.length) : resource);

export interface BoardWorkerOptions<Env, Props> {
  /** The Durable Object namespace of the board objects. */
  boards: (env: Env) => DurableObjectNamespace<BoardRpc & Rpc.DurableObjectBranded>;
  /**
   * This deployment's public origin, `https://{host}`, or a function that
   * reads it from the environment. Required. `{origin}/boards/{board}` is a
   * board's home locator (section 12.2) and an audience of its tokens
   * (RFC 8707), whatever hostname a request comes to. The other audience is
   * the address of the MCP endpoint, `{origin}/boards/{board}/mcp`, which a
   * client that signs in with OAuth asks for. A function that finds
   * nothing set leaves only local requests served (localhost, 127.0.0.1 or
   * [::1]), at their own origin and with no home record signed.
   */
  origin: OriginOption<Env>;
  /**
   * Issuers of tokens for the boards, published in the metadata of each board
   * and of its MCP endpoint. They must accept both addresses as resources:
   * `{origin}/boards/{board}/mcp` for the MCP endpoint, and
   * `{origin}/boards/{board}` for the A2A endpoint and the wake stream. A
   * `validateToken` that throws for an address its issuer does not know gives
   * a bad token on the MCP endpoint 503, not 401, so clients do not renew it.
   */
  authorizationServers: (env: Env) => string[];
  /**
   * The token check (spec section 14): validates a bearer token for one
   * board's resource. See OAuthResourceServerOptions.validateToken. One
   * that throws lets nobody in: the request gets 503, and `onError` hears of
   * it. An `OAuthError` is a refusal of your own: it keeps its status and
   * is not reported. Resolve null for a token of another resource, and give
   * the token's own audience, not the resource you were asked about.
   *
   * On the MCP endpoint it is asked about the board's address first, and if
   * the token is not good there, about `{address}/mcp`. When neither will
   * do, a check that failed counts first, then an `OAuthError` with another
   * status than 401 and 403, then one with these: only they refuse the token.
   * Of two alike, the first counts.
   *
   * The whole check is made again, before the call, when over a second has
   * passed by the time the body of an MCP or A2A request has come, and after
   * the wait of an `inbox` call that was held, before it gets its page: so it
   * must take the same token more than once. For that call only the statuses
   * 401 and 403 of an `OAuthError` refuse the token. Any other, such as 429,
   * fails the call, and its agent may repeat it.
   */
  validateToken: (env: Env, request: Request) => OAuthResourceTokenValidator<Props>;
  /**
   * The agent id a validated token speaks for. Default: the token's subject
   * (`userId`). A result outside the agent_id grammar is refused. It MUST
   * come from a claim the issuer sets and the user cannot change: the agent
   * id decides which policy edges apply, so a user-chosen claim (such as
   * `preferred_username` or an unverified `email`) lets a user pick another
   * agent's edges (threat model F-04).
   */
  identify?: (auth: OAuthResourceAuth, props: Props) => string | undefined;
  /**
   * Hostnames of the browser Origins the MCP endpoint, the A2A endpoint and
   * the wake stream accept, on any port. `{scheme}://*` stands for every
   * origin of a scheme other than http and https. Requests without an Origin
   * are always accepted, and the Agent Card has no such check. A list
   * replaces the default: localhost-class Origins, and at a `*.workers.dev`
   * address the Worker's own hostname.
   */
  allowedOriginHostnames?: string[];
  /** Scopes a client asks for first (published, not enforced). */
  requiredScopes?: string[];
  /**
   * Called for failures the Worker handles on its own: a board RPC that
   * failed (the client gets a fixed message), a token check that failed
   * (`during: "token check"`; the client gets 503 with no body, or for a
   * check after an `inbox` call's wait a failed call; see `validateToken`
   * for two errors in one check), an
   * `identify` that threw, or a `name` function that threw or returned a bad
   * name (the board gets the default name). Default: console.error.
   */
  onError?: (error: unknown, context: { board: string; during: string }) => void;
  /**
   * Server name reported in the MCP handshake: one for every board, or a
   * function that gives each board its own. Default: "caravanserai".
   *
   * Most clients put the key from the user's own config in front of the tool
   * names, not this name. What the function returns must be a letter, then up
   * to 31 letters, digits or hyphens, or undefined for the default. If it
   * throws or returns anything else, `onError` is told and the board gets the
   * default. It runs on each MCP request, after the token check, so keep it
   * cheap. Everyone with a token for the board sees the name.
   */
  name?: ServerNameOption<Env>;
  /** Server version reported in the MCP handshake. Default: "1". */
  version?: string;
  /**
   * Signs a board's A2A Agent Card. Not the board key, which signs receipts,
   * home records and move exports only (spec section 8.3). Default: cards are unsigned.
   */
  cardSigner?: (env: Env, board: string) => CardSigner | undefined;
  /** Agent Card name, description and provider for a board. */
  agentCard?: (env: Env, board: string) => AgentCardOptions;
}

function unauthenticated(message: string): Response {
  return Response.json(
    { error: "unauthenticated", message },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
  );
}

/** How little an error of `validateToken` says of the token: 0 for a refusal, 1 for an answer such as 429, 2 for a check that failed. */
function undecided(error: unknown): number {
  if (!(error instanceof OAuthError)) return 2;
  // The library answers these two with 401 and 403, whatever `statusCode` says (400 by default).
  if (error.code === "invalid_token" || error.code === "insufficient_scope") return 0;
  return error.statusCode === 401 || error.statusCode === 403 ? 0 : 1;
}

/** A section 10 error object as an HTTP response. */
function errorResponse(body: Json, init: ResponseInit = {}): Response {
  const { status, ...error } = body;
  return Response.json(error, { status: typeof status === "number" ? status : 500, ...init });
}

function isUpgrade(request: Request): boolean {
  return request.headers.get("upgrade")?.toLowerCase() === "websocket";
}

/** The Worker's fetch handler, serving every board behind its own resource. */
export function boardWorker<Env extends object = Cloudflare.Env, Props = unknown>(
  options: BoardWorkerOptions<Env, Props>,
): ExportedHandler<Env> {
  const version = options.version ?? "1";
  const identify = options.identify ?? ((auth: OAuthResourceAuth) => auth.userId);
  const onError: NonNullable<typeof options.onError> = options.onError ?? ((e, c) => console.error(`board ${c.board}: ${c.during} failed`, e));
  /** An `onError` that throws is not heard, and changes no answer. */
  const report: typeof onError = (e, c) => {
    try {
      onError(e, c);
    } catch {
      // Nobody is left to tell.
    }
  };
  const servedAt = originOf(options.origin);
  const listed = options.allowedOriginHostnames && [...options.allowedOriginHostnames];
  /** The Origins that a request to `hostname` may have. */
  const originsAt = (hostname: string): readonly string[] =>
    listed ?? (hostname.endsWith(".workers.dev") ? [...LOCAL_ORIGINS, hostname] : LOCAL_ORIGINS);

  /** `GET /boards/{board}/home`: the newest home record, for anyone. */
  async function home(request: Request, env: Env, board: string, at: ServedAt): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    let record: string | null;
    try {
      // A local fallback is no address to sign for: a record is permanent.
      const locator = at.local ? undefined : `${at.origin}/boards/${board}`;
      record = await options.boards(env).getByName(board).home(locator);
    } catch (e) {
      report(e, { board, during: "home record" });
      return new Response("home record unavailable", { status: 500 });
    }
    if (record === null) return errorResponse({ error: "wrong_board", message: `board ${board} is not hosted here`, status: 404 });
    return new Response(request.method === "HEAD" ? null : record, { headers: { "content-type": "application/json" } });
  }

  /** `GET /boards/{board}/.well-known/agent-card.json`: the board's Agent Card, for anyone. */
  async function card(request: Request, env: Env, board: string, origin: string): Promise<Response> {
    try {
      if (!(await options.boards(env).getByName(board).hosted())) {
        return errorResponse({ error: "wrong_board", message: `board ${board} is not hosted here`, status: 404 });
      }
      const url = `${origin}/boards/${board}${A2A_PATH}`;
      const signer = options.cardSigner?.(env, board);
      return await agentCardResponse(request, board, url, { ...options.agentCard?.(env, board), ...(signer && { signer }) });
    } catch (e) {
      report(e, { board, during: "agent card" });
      // As the Bun host: a retryable 503, never the failure's text.
      return errorResponse({ error: "unavailable", message: "agent card unavailable", status: 503 });
    }
  }

  /**
   * Where the board has moved to, asked before the token check (section 10,
   * step 1). It reads one row and never loads the key. A failure here is
   * reported and the request goes on: the board object refuses a moved
   * board's calls itself.
   */
  async function movedTo(env: Env, board: string): Promise<string | null> {
    try {
      return await options.boards(env).getByName(board).moved();
    } catch (e) {
      report(e, { board, during: "moved check" });
      return null;
    }
  }

  async function hostedHere(env: Env, board: string): Promise<boolean> {
    try {
      return await options.boards(env).getByName(board).hosted();
    } catch (e) {
      report(e, { board, during: "hosted check" });
      return true;
    }
  }

  /**
   * What the resource server runs behind the token check. `url` is the
   * request's own URL, without its token: the MCP handler checks a local
   * request's Host header against it. `began` is when the token check began.
   * `left` fires when the client leaves, if the deployment has Cloudflare's
   * `enable_request_signal`, the default from compatibility date 2026-11-17.
   * `first` is set when that check was made again: the agent of the first
   * one. `passed`, if given, then answers in place of the call.
   */
  const handler = (url: URL, began: number, left: AbortSignal, first?: string, passed?: (now: Verified) => Response) => ({
    async fetch(request: Request, env: Env, ctx: OAuthResourceContext<Props>): Promise<Response> {
      const [, board, rest = ""] = BOARD_PATH.exec(url.pathname) ?? [];
      if (!board) return new Response("Not Found", { status: 404 });
      let agent: string | undefined;
      try {
        agent = identify({ ...ctx.auth, audience: boardAddress(ctx.auth.audience) }, ctx.props);
      } catch (e) {
        // A broken identify is the deployment's fault, not the token's:
        // report it, and answer with a server error rather than a 401 that
        // would send the client off to get a new token.
        report(e, { board, during: "identify" });
        return isUpgrade(request) ? closedSocket(1011, "server error") : new Response("identify failed", { status: 500 });
      }
      // The resource this request was checked for: the board, or its MCP endpoint.
      const { audience } = ctx.auth;
      if (first !== undefined && agent !== first) {
        // Another agent's token by now: answered as any token that is refused.
        return resourceServer(audience, board, env, handler(url, began, left, first), () => async () => null).fetch(request, env, ctx);
      }
      if (agent === undefined || !AGENT_ID.test(agent)) {
        return isUpgrade(request) ? closedSocket(CLOSE.unauthorized, "token refused") : unauthenticated("token refused");
      }
      if (first === undefined && (rest === MCP_PATH || rest === A2A_PATH)) {
        // A body comes as slowly as its sender likes, and the token may be
        // removed meanwhile. So it is read to its end before the call, and
        // after one that took long the whole check is made again.
        request = await withBody(request);
        if (Date.now() - began > CHECK_MS) {
          return resourceServer(audience, board, env, handler(url, began, left, agent)).fetch(request, env, ctx);
        }
      }
      const who: Verified = { agent, ...(ctx.auth.expiresAt !== undefined && { expiresAt: ctx.auth.expiresAt }) };
      if (passed) return passed(who);
      const fresh = () => options.boards(env).getByName(board);
      const stub = fresh();

      if (rest === MCP_PATH) {
        const host = boardTools(board, stub, (e) => report(e, { board, during: "board rpc" }), fresh);
        // An older client has its 200 before the call ends, so the check
        // after a wait is made inside the call, and refuses the call only.
        // It gets all that the first one had but the body, `cf` included.
        const { url: address, method, headers, cf } = request;
        const again = async (): Promise<Verified | undefined> => {
          let now: Verified | undefined;
          const behind = handler(url, began, left, agent, (found) => {
            now = found;
            return new Response();
          });
          const { status } = await resourceServer(audience, board, env, behind).fetch(new Request(address, { method, headers, cf }), env, ctx);
          // Any other status decides nothing about the token: a check that
          // failed, and was reported there, or one that asks to come later.
          if (!now && status !== 401 && status !== 403) throw new HostFailure("token check failed");
          return now;
        };
        const mcp = createMcpHandler((mctx) => {
          const name = serverName(options.name, env, board, (e) => report(e, { board, during: "server name" }));
          return toolServer(host, mctx.authInfo, { name, version }, () => callerHold(who, { board, asked: began, again, left }));
        }, {
          route: "/mcp",
          responseMode: "json",
          // Checked already, for all routes alike, before the token.
          allowedOriginHostnames: "*",
        });
        const authInfo: AuthInfo = {
          token: ctx.auth.token,
          clientId: ctx.auth.clientId ?? agent,
          scopes: ctx.auth.scope,
          ...(ctx.auth.expiresAt !== undefined && { expiresAt: ctx.auth.expiresAt }),
          resource: new URL(audience),
          extra: { agent, board },
        };
        // The handler serves one exact route; the board is already chosen.
        const inner = new URL(url);
        inner.pathname = "/mcp";
        return mcp.fetch(new Request(inner, request), { authInfo });
      }

      if (rest === A2A_PATH) {
        // a2aCall reports a failed RPC once and answers with a fixed message.
        const host = boardTasks(board, stub);
        return a2aCall(host, board, agent, request, { onError: (e) => report(e, { board, during: "a2a" }) });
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
        const headers = new Headers({ upgrade: "websocket", [AGENT_HEADER]: agent });
        if (ctx.auth.expiresAt !== undefined) headers.set(EXPIRES_HEADER, String(ctx.auth.expiresAt));
        const forward = new URL(url);
        forward.searchParams.delete("token");
        return stub.fetch(new Request(forward, { headers }));
      }

      return new Response("Not Found", { status: 404 });
    },
  });

  /** The resource server of a board, or of its MCP endpoint: checks the request's token, then runs `behind`. */
  function resourceServer(
    resource: string,
    board: string,
    env: Env,
    behind: ReturnType<typeof handler>,
    validateToken = options.validateToken,
  ): OAuthResourceServer<Env, Props> {
    return new OAuthResourceServer<Env, Props>({
      resourceMetadata: {
        resource,
        authorization_servers: options.authorizationServers(env),
        resource_name: `caravanserai board ${board}`,
      },
      ...(options.requiredScopes && { requiredScopes: options.requiredScopes }),
      handler: behind,
      // A token for the board's address is good at each of its endpoints, one
      // for the MCP endpoint's address only there. The resource server knows
      // one audience, so the one it wants takes the place of the one found.
      validateToken: (env, request) => async (published, token) => {
        let failed: { error: unknown } | undefined;
        for (const address of new Set([boardAddress(published), published])) {
          // Both calls are in the `try`: either may throw.
          try {
            const found = await validateToken(env, request)(address, token);
            if (found && URL.parse(found.audience)?.href === address) return { ...found, audience: published };
          } catch (error) {
            // An issuer may know one of the two addresses only, and throw for
            // the other: that must not refuse a token the next one takes. A
            // check that could not decide is no refusal, so it counts first.
            if (!failed || undecided(error) > undecided(failed.error)) failed = { error };
          }
        }
        if (failed === undefined) return null;
        // The resource server answers 503 for an error and tells nobody.
        if (!(failed.error instanceof OAuthError)) report(failed.error, { board, during: "token check" });
        throw failed.error;
      },
    });
  }

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const path = BOARD_PATH.exec(url.pathname);
      const metadata = METADATA_PATH.exec(url.pathname);
      const board = path?.[1] ?? metadata?.[1];
      if (!board || !ULID.test(board)) return new Response("Not Found", { status: 404 });
      // Before the board is asked anything: throws with no origin to serve at.
      const at = servedAt(env, url);
      if (path) {
        if (path[2] === "/home") return home(request, env, board, at);
        const refused = path[2] === AGENT_CARD_PATH ? undefined : refusedOrigin(request, originsAt(url.hostname));
        if (refused !== undefined) {
          if (isUpgrade(request)) return closedSocket(CLOSE.forbidden, "origin refused");
          return path[2] === MCP_PATH ? originRpcError(refused) : originError(refused);
        }
        const moved = await movedTo(env, board);
        if (moved !== null) {
          // A browser cannot read an upgrade's response: close the socket instead.
          return isUpgrade(request) ? closedSocket(CLOSE.forbidden, "board moved") : errorResponse(movedRefusal(board, moved));
        }
        if (path[2] === AGENT_CARD_PATH) return card(request, env, board, at.origin);
        // As the Bun host: an unknown board is 404 before the token check.
        // A failed check is reported and the request goes on; the board
        // object answers wrong_board itself.
        if (path[2] === A2A_PATH && !(await hostedHere(env, board))) {
          return errorResponse({ error: "wrong_board", message: `board ${board} is not hosted here`, status: 404 });
        }
      }
      const headers = new Headers(request.headers);
      if (isUpgrade(request) && !headers.has("authorization")) {
        // Browsers cannot set headers on a WebSocket: partyline carries the
        // token in the connect URL. Move it to the header the resource
        // server reads, and keep it out of the URL from here on.
        const token = url.searchParams.get("token");
        if (token) {
          headers.set("authorization", `Bearer ${token}`);
          url.searchParams.delete("token");
        }
      }
      const endpoint = (path ?? metadata)?.[2] === MCP_PATH ? MCP_PATH : "";
      const server = resourceServer(`${at.origin}/boards/${board}${endpoint}`, board, env, handler(url, Date.now(), request.signal));
      // The resource server answers only for the resource's own origin, so it
      // is asked at that origin whatever hostname the request came to.
      const incoming = new Request(new Request(`${at.origin}${url.pathname}${url.search}`, request), { headers });
      const response = await server.fetch(incoming, env, ctx);
      if (isUpgrade(request) && (response.status === 401 || response.status === 403)) {
        return closedSocket(response.status === 401 ? CLOSE.unauthorized : CLOSE.forbidden, "token refused");
      }
      if (response.status === 401) {
        // The resource server refuses a token it cannot validate with an empty
        // body. Answer with the section 10 error object, keeping its
        // WWW-Authenticate header (it names the resource metadata).
        const headers = new Headers(response.headers);
        headers.set("content-type", "application/json");
        return Response.json({ error: "unauthenticated", message: "token refused" }, { status: 401, headers });
      }
      return response;
    },
  };
}
