// The partyline wake stream for the Bun host (spec section 9.3, THE-1926):
//
//   GET /boards/{board}/partyline/wake/{agent}?v=1[&cursor={epoch}.{seq}]
//
// a WebSocket that carries the agent's wake events, in partyline v1 log mode,
// so the per-machine daemon reads a Bun-homed board with partyline-client
// exactly as it reads one on the Durable Object host. The token is the one
// the board's tools take, in the Authorization header or, for clients that
// cannot set headers, as `?token=`. The checks, their order and their close
// codes are the Durable Object host's (packages/worker): a refused stream is
// accepted, then closed with the protocol's code.
//
//   const wake = wakeHandler({ host, authenticate });
//   Bun.serve({
//     development: false, // an error page would show source code to whoever caused it
//     websocket: wake.websocket,
//     async fetch(req, server) {
//       const r = await wake.fetch(req, server);
//       if (r !== undefined) return r ?? undefined;
//       return (await home(req)) ?? mcp(req);
//     },
//   });

import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { WakeSocket } from "./host";
import { CHANNEL, CLOSE, type Cursor, expiryMs, parseCursor } from "./hub";
import { LOCAL_ORIGINS, originError, refusedOrigin } from "./origin";
import { badUrl, type TokenResult, type TokenStanding, type Verified, verified } from "./request";

export type { TokenResult, TokenStanding, Verified } from "./request";

type Json = Record<string, unknown>;

/** setTimeout's ceiling; a later expiry is looked at again when this fires. */
const MAX_DELAY = 2 ** 31 - 1;
// Anchored at both ends: a home locator has no path before /boards/ (section
// 12.1). A board is a ULID, so any other path passes through to the next handler.
const PATH = /^\/boards\/([0-9A-HJKMNP-TV-Z]{26})\/partyline\/([^/]+)\/([^/]+)$/;

/** What the stream needs from a host. BoardHost implements it. */
export interface WakeHost {
  /** The new home's locator if the board has moved away. */
  moved(board: string): string | undefined;
  /** Whether the host has the board in any state. */
  has(board: string): boolean;
  /** Boards that failed to open, with the reason. */
  unavailable(): Map<string, string>;
  /** Start the stream on `socket`, or return the refusal the board gives instead. */
  openWake(board: string, agent: string, socket: WakeSocket, cursor: Cursor | undefined): Promise<Json | undefined>;
  /** Forget a socket that has closed. */
  closeWake(board: string, agent: string, socket: WakeSocket): void;
}

export interface WakeOptions {
  host: WakeHost;
  /**
   * The token check (section 14): the agent id for a bearer token, or what
   * the check verified, or undefined to refuse; throw when the check itself
   * fails. The same check the MCP endpoint uses fits; this one is also told
   * the board. A stream closes with 4401 at the `expiresAt` the check gives,
   * and as soon as the `standing` it gives says the token is no longer good.
   */
  authenticate: (token: string, board: string) => TokenResult | Promise<TokenResult>;
  /**
   * Hostnames of the browser Origins this endpoint accepts, as the option of
   * the same name in McpOptions: a list replaces the default (localhost,
   * 127.0.0.1 and [::1]), and a request without an Origin always passes. An
   * upgrade from any other page is accepted, then closed with 4403.
   */
  allowedOriginHostnames?: readonly string[];
  /**
   * Called when the stream fails on the server side, and the socket closes
   * with 1011 (or the request gets 503): `authenticate` or the `standing` it
   * gave throws (`during` is "token check") or the host fails to open the
   * stream ("open").
   * Default: console.error.
   */
  onError?: (error: unknown, during: "token check" | "open") => void;
}

/** What a wake socket carries: the close it was refused with, or the stream it serves. */
export type WakeData =
  | { refuse: { code: number; reason: string } }
  | {
      board: string;
      agent: string;
      cursor: Cursor | undefined;
      closed: boolean;
      /** What the host sends to: the socket, for as long as the token is good. */
      socket?: WakeSocket;
      /** When the token expires, in seconds since the Unix epoch. */
      expiresAt?: number;
      /** Fires at `expiresAt`. */
      timer?: ReturnType<typeof setTimeout>;
      /** Asked whether the token is still good, when the check can change its mind. */
      standing?: TokenStanding;
      /** The latest the stream may last, whatever `standing` says: an expiry a check set around it. */
      until?: number;
      /** Stops listening to `standing`. */
      unwatch?: () => void;
    };

/** What the handler needs from Bun's server: the upgrade. */
export interface WakeServer {
  upgrade(request: Request, options: { data: WakeData }): boolean;
}

export interface WakeHandler {
  /**
   * Bun.serve's fetch for the wake path. Resolves to undefined for any other
   * path, so it composes with other handlers; to null once the request is
   * upgraded (Bun.serve's fetch then returns nothing); to a Response for a
   * plain HTTP request on the path, or to a 400 for one whose URL does not
   * parse.
   */
  fetch(req: Request, server: WakeServer): Promise<Response | null | undefined>;
  /** Bun.serve's `websocket` option. */
  websocket: WebSocketHandler<WakeData>;
}

function unauthenticated(message: string): Response {
  return Response.json(
    { error: "unauthenticated", message },
    { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="caravanserai"' } },
  );
}

/** The wake stream: a fetch handler for its path and the socket handler behind it. */
export function wakeHandler(options: WakeOptions): WakeHandler {
  const { host } = options;
  const origins = [...(options.allowedOriginHostnames ?? LOCAL_ORIGINS)];
  const report = (e: unknown, during: "token check" | "open") => {
    try {
      (options.onError ?? ((err, what) => console.error(`wake stream: ${what} failed`, err)))(e, during);
    } catch {
      // A broken reporter must not turn the refusal into a failed request.
    }
  };

  async function fetch(req: Request, server: WakeServer): Promise<Response | null | undefined> {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    const m = PATH.exec(url.pathname);
    if (!m) return undefined;
    const board = m[1]!;
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";

    const accept = (data: WakeData): Response | null =>
      server.upgrade(req, { data }) ? null : new Response("WebSocket upgrade failed", { status: 400 });
    // A browser cannot read an upgrade's response: refuse by accepting, then
    // closing with the code. A plain HTTP request gets `http` instead.
    const refuse = (code: number, reason: string, http: () => Response): Response | null =>
      upgrade ? accept({ refuse: { code, reason } }) : http();

    const origin = refusedOrigin(req, origins);
    if (origin !== undefined) return refuse(CLOSE.forbidden, "origin refused", () => originError(origin));

    // Section 10 step 1: a moved board is answered before the token check.
    const moved = host.moved(board);
    if (moved !== undefined) {
      return refuse(CLOSE.forbidden, "board moved", () =>
        Response.json({ error: "moved", message: `board ${board} has moved`, details: { home: moved } }, { status: 409 }),
      );
    }

    // Partyline carries the token in the connect URL for clients that cannot
    // set headers. Either way it is only checked, never kept or logged.
    const header = req.headers.get("authorization");
    const token =
      header !== null ? /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header)?.[1] : upgrade ? url.searchParams.get("token") || undefined : undefined;
    if (token === undefined) {
      return refuse(CLOSE.unauthorized, "token refused", () => unauthenticated("a bearer token is required"));
    }
    let who: Verified | undefined;
    try {
      who = verified(await options.authenticate(token, board), board);
    } catch (e) {
      // A check that failed says nothing about the token: a server error,
      // which a client retries, not a refusal that sends it for a new token.
      report(e, "token check");
      return refuse(1011, "server error", () => Response.json({ error: "unavailable", message: "token check failed" }, { status: 503 }));
    }
    if (who === undefined) {
      return refuse(CLOSE.unauthorized, "token refused", () => unauthenticated("token refused"));
    }
    if (!upgrade) return new Response("expected a WebSocket upgrade", { status: 426 });

    let channel: string;
    let id: string;
    try {
      channel = decodeURIComponent(m[2]!);
      id = decodeURIComponent(m[3]!);
    } catch {
      return accept({ refuse: { code: CLOSE.malformed, reason: "malformed path" } });
    }
    if (channel !== CHANNEL) return accept({ refuse: { code: CLOSE.malformed, reason: "unknown channel" } });
    // An agent reads only its own wake events.
    if (id !== who.agent) return accept({ refuse: { code: CLOSE.forbidden, reason: "not this agent's channel" } });

    // 1011 for a board that failed to open: a server error, retried with backoff.
    if (host.unavailable().has(board)) return accept({ refuse: { code: 1011, reason: "board unavailable" } });
    if (!host.has(board)) return accept({ refuse: { code: CLOSE.forbidden, reason: "board unavailable" } });

    const v = url.searchParams.get("v");
    if (v === null) return accept({ refuse: { code: CLOSE.malformed, reason: "v is required" } });
    if (v !== "1") return accept({ refuse: { code: CLOSE.version, reason: "protocol version not supported" } });
    const cursorText = url.searchParams.get("cursor");
    const cursor = cursorText === null ? undefined : parseCursor(cursorText);
    if (cursorText !== null && !cursor) return accept({ refuse: { code: CLOSE.malformed, reason: "malformed cursor" } });

    return accept({
      board,
      agent: who.agent,
      cursor,
      closed: false,
      ...(who.expiresAt !== undefined && { expiresAt: who.expiresAt }),
      ...(who.standing && { standing: who.standing }),
      // Not the standing's own expiry, so set by a check around it, which may
      // allow less. Compared with the one the standing was given out with:
      // `current` may name another already.
      ...(who.standing && who.expiresAt !== who.standing.expiresAt && { until: who.expiresAt }),
    });
  }

  type Stream = Exclude<WakeData, { refuse: unknown }>;

  /** Let go of a stream: its place, its timer and its listener. The host sends it nothing more, and is told once. */
  const forget = (data: Stream): void => {
    if (data.closed) return;
    data.closed = true;
    clearTimeout(data.timer);
    data.unwatch?.();
    data.unwatch = undefined;
    if (data.socket) host.closeWake(data.board, data.agent, data.socket);
  };

  /** Close a stream from this side. It is let go at once: its client may never finish the close. */
  const end = (ws: ServerWebSocket<WakeData>, data: Stream, code: number, reason: string): void => {
    forget(data);
    ws.close(code, reason);
  };

  /**
   * Close a stream whose token has expired, or come back when it does.
   * Whether it closed. The client connects again with a new token, from its
   * cursor.
   */
  const expire = (ws: ServerWebSocket<WakeData>, data: Stream): boolean => {
    clearTimeout(data.timer);
    if (data.expiresAt === undefined) return false;
    const left = expiryMs(data.expiresAt) - Date.now();
    if (left > 0) {
      data.timer = setTimeout(() => expire(ws, data), Math.min(left, MAX_DELAY));
      return false;
    }
    end(ws, data, CLOSE.unauthorized, "token expired");
    return true;
  };

  /**
   * Whether a frame may still go out. The timer can be late: a busy event
   * loop runs a board's write before it, and a long replay leaves it no turn.
   */
  const good = (ws: ServerWebSocket<WakeData>, data: Stream): boolean =>
    !data.closed && (data.expiresAt === undefined || expiryMs(data.expiresAt) > Date.now() || !expire(ws, data));

  /**
   * Close a stream whose token is no longer good, or take on its token's new
   * expiry. The first call starts to listen, and only then asks: the token
   * may have been revoked since the check accepted it, and no later change
   * goes unheard.
   */
  const recheck = (ws: ServerWebSocket<WakeData>, data: Stream, standing: TokenStanding): void => {
    if (data.closed) return;
    let now: Verified | undefined;
    try {
      if (!data.unwatch) {
        // It listens already if the listener is called while it is being added.
        data.unwatch = () => {};
        const unwatch = standing.onChange(() => recheck(ws, data, standing));
        if (data.closed) return unwatch();
        data.unwatch = unwatch;
      }
      now = verified(standing.current(), data.board);
    } catch (e) {
      // Whether the token is still good is unknown, so the stream does not go on.
      report(e, "token check");
      end(ws, data, 1011, "server error");
      return;
    }
    if (now === undefined) {
      if (!expire(ws, data)) end(ws, data, CLOSE.unauthorized, "token no longer accepted");
      return;
    }
    const at = Math.min(data.until ?? Infinity, now.expiresAt ?? Infinity);
    data.expiresAt = at === Infinity ? undefined : at;
    expire(ws, data);
  };

  const websocket: WebSocketHandler<WakeData> = {
    data: {} as WakeData,
    async open(ws: ServerWebSocket<WakeData>) {
      const data = ws.data;
      if ("refuse" in data) {
        ws.close(data.refuse.code, data.refuse.reason);
        return;
      }
      const socket: WakeSocket = {
        send: (frame) => (good(ws, data) ? ws.send(frame) : false),
        close: (code, reason) => ws.close(code, reason),
      };
      data.socket = socket;
      // The standing goes first: its token may have a later expiry by now.
      if (data.standing) recheck(ws, data, data.standing);
      else expire(ws, data);
      if (data.closed) return;
      let refused: Awaited<ReturnType<WakeHost["openWake"]>>;
      try {
        refused = await host.openWake(data.board, data.agent, socket, data.cursor);
      } catch (e) {
        // A server error: the client retries with backoff.
        report(e, "open");
        end(ws, data, 1011, "server error");
        return;
      }
      if (refused) {
        // Too many streams for this agent: 1013, try again later.
        if (refused.error === "rate_limited") {
          end(ws, data, 1013, "too many wake streams");
          return;
        }
        // The board moved, or stopped serving, since the upgrade.
        end(ws, data, "error" in refused ? CLOSE.forbidden : 1011, "board unavailable");
        return;
      }
      // Closed while the stream was opening: there was nothing to forget yet.
      if (data.closed) host.closeWake(data.board, data.agent, socket);
    },
    message(ws, message) {
      // The only client message is partyline's heartbeat.
      if (message === "ping" && ("refuse" in ws.data || good(ws, ws.data))) ws.send("pong");
    },
    close(ws) {
      const data = ws.data;
      if ("refuse" in data) return;
      forget(data);
    },
  };

  return { fetch, websocket };
}
