// The Bun host's loopback federation endpoint (THE-1929). The home
// machine's daemon terminates iroh, checks each frame (spec/v1.md section
// 12.5: signature, size, clock, replay, `to`, and that the board is one it
// serves), then hands the frame's work to the board's host here:
//
// - `forward`: run the envelope through the write path, with peer policy
//   in place of the token check.
// - `query`: `inbox`, `ack` or `ready` for an agent, peer policy first.
// - `home`: the board's newest home record, for a `query` with tool `home`.
// - `GET /federation/events`: every wake event the host emits, one JSON line
//   each, for the daemon to push to the machines that read that agent's inbox.
//
// The host does the rest of check 7: a board it never served is refused
// with `wrong_board`, a moved one with `moved`.
//
// How it is kept local, after the daemon's MCP proxy (crates/daemon
// src/adapter/proxy.rs) and serveMetrics:
//
// - It binds a loopback address only; any other bind is refused at start-up.
// - Every request carries a bearer secret shared with the daemon, compared
//   in constant time. federationSecret() keeps it in a file both read.
// - The Host header must name a loopback host, so a browser page cannot
//   reach it through DNS rebinding.
// - Off by default: nothing listens until the operator calls
//   serveFederation.
//
// Bun only (Bun.serve, node:crypto, node:fs). The Durable Object host is
// an https home and takes no federated frames.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { parse, PlainJsonError } from "@caravanserai/jcs";
import { BoardRefused, UnknownBoard, type BoardHost } from "./host";
import { hostName, isLoopback } from "./metrics-endpoint";

type Json = Record<string, unknown>;

export interface FederationEndpointOptions {
  /** The board host that serves the frames. */
  host: Pick<BoardHost, "forward" | "query" | "home" | "subscribe">;
  /**
   * The bearer secret the daemon presents. At least 32 characters, no
   * whitespace. Keep it apart from every agent token: it lets the caller
   * speak as any machine peer policy allows. See federationSecret().
   */
  secret: string;
  /** The loopback address to listen on. Default `127.0.0.1`. */
  bind?: string;
  /** The port. Default 0, a free one: read it from the returned server. */
  port?: number;
}

/** The path the daemon posts to. */
export const FEDERATION_PATH = "/federation";

/** The path the daemon reads wake events from. */
export const EVENTS_PATH = "/federation/events";

/** Wake events a slow reader may fall behind by before newer ones are dropped. */
export const EVENT_BUFFER = 1_000;

/** How often an idle event stream sends an empty line, so the reader sees it alive. */
export const EVENT_KEEPALIVE_MS = 15_000;

/**
 * The largest request body accepted. A frame is at most 393,216 bytes
 * (section 12.5); its envelope travels here as a JSON string, whose
 * escaping can at most double it, plus the request's own members.
 */
export const MAX_REQUEST_BYTES = 2 * 393_216 + 4_096;

const TOOLS = new Set(["inbox", "ack", "ready"]);

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

function check(options: FederationEndpointOptions): void {
  if (typeof options.secret !== "string" || options.secret.length < 32) {
    throw new Error("the federation secret must be at least 32 characters");
  }
  // The Authorization header carries it as one run of non-space characters.
  if (!/^\S+$/.test(options.secret)) throw new Error("the federation secret must not contain whitespace");
  const bind = options.bind ?? "127.0.0.1";
  if (!isLoopback(bind)) throw new Error(`the federation endpoint binds a loopback address only, not ${bind}`);
}

function reply(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function bad(message: string, path: string): Response {
  return reply({ error: "bad_request", message, details: { path }, status: 400 }, 400);
}

function text(o: Json, name: string): string | undefined {
  const v = o[name];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Read the body as plain JSON, within the size limit. */
async function body(req: Request): Promise<Json | Response> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_REQUEST_BYTES) return reply({ error: "too_large", message: "request too large", status: 413 }, 413);
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.length > MAX_REQUEST_BYTES) return reply({ error: "too_large", message: "request too large", status: 413 }, 413);
  let value: unknown;
  try {
    value = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (e) {
    const reason = e instanceof PlainJsonError ? e.reason : "utf8";
    return reply({ error: "not_plain_json", message: "request is not plain JSON", details: { reason }, status: 400 }, 400);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return bad("request must be an object", "request");
  return value as Json;
}

/** Answer one checked request from the host. */
async function serve(host: FederationEndpointOptions["host"], r: Json): Promise<Response> {
  const op = text(r, "op");
  if (op === "home") {
    const board = text(r, "board");
    if (!board) return bad("home needs board", "board");
    try {
      return reply({ ok: { record: await host.home(board) } });
    } catch (e) {
      if (e instanceof UnknownBoard) {
        return reply({ error: "wrong_board", message: `board ${board} is not hosted here`, status: 400 });
      }
      if (e instanceof BoardRefused) return reply(e.response as Json);
      return reply({ host_error: e instanceof Error ? e.message : String(e) });
    }
  }
  const machine = text(r, "machine");
  if (!machine) return bad(`${op ?? "request"} needs machine`, "machine");
  const agent = text(r, "agent");
  if (!agent) return bad(`${op ?? "request"} needs agent`, "agent");
  if (op === "forward") {
    // The envelope as its raw JSON text, so the core still sees duplicate
    // names and applies its own depth limit.
    const envelope = text(r, "envelope");
    if (!envelope) return bad("forward needs the envelope as JSON text", "envelope");
    return reply(await host.forward(machine, agent, envelope));
  }
  if (op === "query") {
    const board = text(r, "board");
    if (!board) return bad("query needs board", "board");
    const tool = text(r, "tool");
    if (!tool || !TOOLS.has(tool)) return bad("tool must be inbox, ack or ready", "tool");
    const args = r.args ?? {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) return bad("args must be an object", "args");
    return reply(await host.query(board, machine, agent, tool, args as Json));
  }
  return bad("op must be forward, query or home", "op");
}

/**
 * The fetch handler behind serveFederation: `POST /federation` and nothing
 * else. Exported for tests and for a deployment that runs its own
 * listener; it applies the same checks.
 *
 * The request is one JSON object:
 *
 * - `{"op": "forward", "machine", "agent", "envelope": <JSON text>}`
 * - `{"op": "query", "board", "machine", "agent", "tool", "args"?}`
 * - `{"op": "home", "board"}`
 *
 * `machine` is the key_id of the machine that signed the frame, `agent`
 * the frame body's agent. Status 200 means the body is the board's answer,
 * as the core gives it (`{"ok"}`, `{"duplicate"}`, an error body, or
 * `{"host_error"}`), for the daemon to put in its reply frame. Any other
 * status is the endpoint's own refusal.
 */
export function federationHandler(options: FederationEndpointOptions): (req: Request) => Promise<Response> {
  check(options);
  const expected = digest(options.secret);
  const allowed = hostName(options.bind ?? "127.0.0.1");
  return async (req) => {
    const url = new URL(req.url);
    const events = url.pathname === EVENTS_PATH;
    if (url.pathname !== FEDERATION_PATH && !events) return new Response("not found", { status: 404 });
    const method = events ? "GET" : "POST";
    if (req.method !== method) return new Response("method not allowed", { status: 405, headers: { allow: method } });
    const host = hostName(req.headers.get("host") ?? url.host);
    if (!isLoopback(host) && host !== allowed) return new Response("forbidden: host not allowed", { status: 403 });
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.get("authorization") ?? "");
    // Compared as digests: equal length, constant time, and the secret's
    // length is not leaked.
    if (!m || !timingSafeEqual(digest(m[1]!), expected)) {
      return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Bearer realm="federation"' } });
    }
    if (events) return eventStream(options.host);
    const r = await body(req);
    if (r instanceof Response) return r;
    return serve(options.host, r);
  };
}

/**
 * Every wake event the host emits from now on, one JSON line each. An
 * empty line every EVENT_KEEPALIVE_MS keeps an idle stream visibly alive.
 * Events are hints (an agent's inbox is the record), so a reader that
 * falls EVENT_BUFFER events behind loses the newest ones rather than
 * holding the host's memory.
 */
function eventStream(host: FederationEndpointOptions["host"]): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const push = (line: string) => {
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(`${line}\n`));
        };
        const unsubscribe = host.subscribe((event) => push(JSON.stringify(event)));
        const keepalive = setInterval(() => push(""), EVENT_KEEPALIVE_MS);
        stop = () => {
          clearInterval(keepalive);
          unsubscribe();
        };
        // The first byte tells the reader the stream is live.
        push("");
      },
      cancel() {
        stop();
      },
    },
    { highWaterMark: EVENT_BUFFER },
  );
  return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

/**
 * Start the federation endpoint on its own loopback listener. Throws,
 * before listening, on a short secret or a bind that is not loopback. Stop
 * it with the returned server's `stop()`.
 */
export function serveFederation(options: FederationEndpointOptions): ReturnType<typeof Bun.serve> {
  const fetch = federationHandler(options);
  // No idle timeout: the event stream stays open while the daemon reads it.
  return Bun.serve({ hostname: options.bind ?? "127.0.0.1", port: options.port ?? 0, fetch, maxRequestBodySize: MAX_REQUEST_BYTES, idleTimeout: 0 });
}

/**
 * The shared secret in `file`: read it, or create it with 32 random bytes
 * as hex when the file does not exist. Created owner-only (mode 0600) and
 * never overwritten, so the host and the daemon read the same value. On
 * Windows the mode is not applied: keep the file in a directory only the
 * operator can read. Never log the value.
 */
export function federationSecret(file: string): string {
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      const secret = randomBytes(32).toString("hex");
      writeSync(fd, `${secret}\n`);
      return secret;
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const secret = readFileSync(file, "utf8").trim();
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error(`the federation secret in ${file} is not 64 hex digits`);
  return secret;
}
