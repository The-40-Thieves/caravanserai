// The Bun host's loopback federation endpoint (THE-1929). The home
// machine's daemon terminates iroh, checks each frame (spec/v1.md section
// 12.5: signature, size, clock, replay, `to`, and that the board is one it
// serves), then hands the frame's work to the board's host here:
//
// - `forward`: run the envelope through the write path, with peer policy
//   in place of the token check.
// - `query`: `inbox`, `ack`, `ready`, `get_card`, `list_cards` or `whoami` for an
//   agent, peer policy first. The host refuses any other tool, after peer policy too.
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
// - Every request, every response and every line of the event stream carries
//   a MAC under a secret shared with the daemon, compared in constant time.
//   federationSecret() keeps it in a file both read. The secret itself is
//   never sent: while the host is down, another local user could listen on
//   its port, and would get whatever the daemon sends. The daemon's half is
//   crates/daemon src/federation/link.rs, which has the format.
// - The Host header must name a loopback host, so a browser page cannot
//   reach it through DNS rebinding.
// - Off by default: nothing listens until the operator calls
//   serveFederation.
//
// Bun only (Bun.serve, node:crypto, node:fs). The Durable Object host is
// an https home and takes no federated frames.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fchmodSync, fstatSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { parse, PlainJsonError } from "@caravanserai/jcs";
import { BoardRefused, UnknownBoard, type BoardHost } from "./host";
import { hostName, isLoopback } from "./metrics-endpoint";
import { badUrl, readBytes } from "./request";
import { HostFailure } from "./tools";

type Json = Record<string, unknown>;

export interface FederationEndpointOptions {
  /** The board host that serves the frames. */
  host: Pick<BoardHost, "forward" | "query" | "home" | "subscribe">;
  /**
   * The secret shared with the daemon: the key both sides sign with, never
   * sent. At least 32 characters, no whitespace. Keep it apart from every
   * agent token: it lets the caller speak as any machine peer policy allows.
   * See federationSecret().
   */
  secret: string;
  /** The loopback address to listen on. Default `127.0.0.1`. */
  bind?: string;
  /** The port. Default 0, a free one: read it from the returned server. */
  port?: number;
  /**
   * Called when the host fails a request, with the op that failed. The
   * caller gets a `host_error` with a fixed message, as the failure's text
   * can carry internals (paths, SQL). Default: console.error.
   */
  onError?: (error: unknown, during: Op) => void;
}

/** What a request asks for. */
type Op = "forward" | "query" | "home";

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

/** How far a request's time may be from this host's clock. Both run on one machine. */
export const REQUEST_WINDOW_MS = 30_000;

/** The most request nonces remembered at once. Past it, requests are refused until old ones expire. */
export const MAX_NONCES = 100_000;

/** How far back the clock has to go to count as set back, not as a small correction. */
const CLOCK_STEP_MS = 1_000;

/** The header a response carries its MAC in. */
export const RESPONSE_MAC_HEADER = "x-caravanserai-mac";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function mac(secret: string, domain: string, text: string): string {
  return createHmac("sha256", secret).update(`caravanserai/1 federation link ${domain}\n${text}`).digest("hex");
}

/** The MAC in a request's Authorization header. `body` is the SHA-256 of the body, in hex. */
export function requestMac(secret: string, method: string, path: string, time: string, nonce: string, body: string): string {
  return mac(secret, "request", `${method}\n${path}\n${time}\n${nonce}\n${body}`);
}

/** The MAC of the response to the request with `nonce`. */
export function responseMac(secret: string, nonce: string, status: number, body: string): string {
  return mac(secret, "response", `${nonce}\n${status}\n${sha256(body)}`);
}

/** The MAC of line `n`, from 0, of the event stream asked for with `nonce`. */
export function lineMac(secret: string, nonce: string, n: number, line: string): string {
  return mac(secret, "event", `${nonce}\n${n}\n${line}`);
}

/**
 * The requests already taken, by nonce, until their time leaves the window.
 * Only authenticated requests get here, so nobody else can fill it.
 */
class Nonces {
  private until = new Map<string, number>();
  /**
   * The nonces from before the clock was last set back, soonest to expire
   * first. Their requests are within the window again once the clock gets
   * there, so they stay until then, but take no room from new ones.
   */
  private before = new Map<string, number>();
  private latest = 0;

  /** Take `nonce`, once. `false`: it was used, or there is no room. */
  take(nonce: string, until: number, now: number): boolean {
    if (now + CLOCK_STEP_MS < this.latest) {
      this.before = new Map([...this.before, ...this.until].sort((a, b) => a[1] - b[1]));
      this.until = new Map();
      this.latest = now;
    }
    this.latest = Math.max(this.latest, now);
    // Times differ by at most the window, so this order is close to theirs.
    for (const nonces of [this.before, this.until]) {
      for (const [old, at] of nonces) {
        if (at >= now) break;
        nonces.delete(old);
      }
    }
    if (this.before.has(nonce) || this.until.has(nonce) || this.until.size >= MAX_NONCES) return false;
    this.until.set(nonce, until);
    return true;
  }
}

/** A request whose Authorization header verified. */
interface Authenticated {
  nonce: string;
  /** The SHA-256 its body has to have. */
  body: string;
}

/**
 * Check requests under `secret`: the right MAC, a time within the window,
 * and a nonce not used before.
 */
function authenticator(secret: string, now: () => number): (req: Request, path: string) => Authenticated | undefined {
  const nonces = new Nonces();
  // A host that restarts forgets its nonces, so it takes nothing dated
  // before it started. (A clock set back since then is not held against it.)
  const started = now();
  return (req, path) => {
    const m = /^Caravanserai (\d{1,15})\.([0-9a-f]{32})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(req.headers.get("authorization") ?? "");
    if (!m) return undefined;
    const [, time, nonce, body, given] = m as unknown as [string, string, string, string, string];
    const want = requestMac(secret, req.method, path, time, nonce, body);
    if (!timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(want, "hex"))) return undefined;
    const [at, clock] = [Number(time), now()];
    if (Math.abs(clock - at) > REQUEST_WINDOW_MS || (at < started && clock >= started)) return undefined;
    return nonces.take(nonce, at + REQUEST_WINDOW_MS, clock) ? { nonce, body } : undefined;
  };
}

function check(options: FederationEndpointOptions): void {
  if (typeof options.secret !== "string" || options.secret.length < 32) {
    throw new Error("the federation secret must be at least 32 characters");
  }
  // The daemon trims the file it reads it from.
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
async function body(req: Request, hash: string): Promise<Json | Response> {
  const bytes = await readBytes(req, MAX_REQUEST_BYTES);
  if (bytes === undefined) return reply({ error: "too_large", message: "request too large", status: 413 }, 413);
  if (sha256(bytes) !== hash) return unauthorized();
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

function unauthorized(): Response {
  return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Caravanserai" } });
}

/** `res` with its MAC, for the request with `nonce`. */
async function signed(secret: string, nonce: string, res: Response): Promise<Response> {
  // Anything not authenticated gets no MAC to show for it.
  if (res.status === 401) return res;
  const body = await res.text();
  const headers = new Headers(res.headers);
  headers.set(RESPONSE_MAC_HEADER, responseMac(secret, nonce, res.status, body));
  return new Response(body, { status: res.status, headers });
}

/** The answer to a request the host failed. */
const HOST_ERROR = { host_error: "the board is unavailable" } as const;

/** Tells the operator what failed. */
type Report = (error: unknown, during: Op) => void;

/**
 * The board's answer, for the caller: a host failure in it, its own or that
 * of a cascade run after the write committed, goes to `report` instead.
 */
function answer(res: Json, op: Op, report: Report): Response {
  if ("host_error" in res) {
    report(new HostFailure(String(res.host_error)), op);
    return reply(HOST_ERROR);
  }
  const cascade = res.cascade_error as Json | undefined;
  if (cascade === undefined || !("host_error" in cascade)) return reply(res);
  report(new HostFailure(String(cascade.host_error)), op);
  return reply({ ...res, cascade_error: HOST_ERROR });
}

/** Answer one checked request from the host. */
async function serve(host: FederationEndpointOptions["host"], r: Json, report: Report): Promise<Response> {
  const op = text(r, "op");
  try {
    return await ask(host, op, r, report);
  } catch (e) {
    // `ask` throws only what the host threw, for one of its ops.
    report(e, op as Op);
    return reply(HOST_ERROR);
  }
}

async function ask(host: FederationEndpointOptions["host"], op: string | undefined, r: Json, report: Report): Promise<Response> {
  if (op === "home") {
    const board = text(r, "board");
    if (!board) return bad("home needs board", "board");
    try {
      return reply({ ok: { record: await host.home(board) } });
    } catch (e) {
      if (e instanceof UnknownBoard) {
        return reply({ error: "wrong_board", message: `board ${board} is not hosted here`, status: 400 });
      }
      if (e instanceof BoardRefused) return answer(e.response, op, report);
      throw e;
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
    return answer(await host.forward(machine, agent, envelope), op, report);
  }
  if (op === "query") {
    const board = text(r, "board");
    if (!board) return bad("query needs board", "board");
    const tool = text(r, "tool");
    // Any name goes on: which tools there are is told only after peer policy.
    if (!tool) return bad("query needs tool", "tool");
    const args = r.args ?? {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) return bad("args must be an object", "args");
    return answer(await host.query(board, machine, agent, tool, args as Json), op, report);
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
 * `{"host_error"}` with a fixed message, the details going to `onError`),
 * for the daemon to put in its reply frame. Any other status is the
 * endpoint's own refusal. Every answer to an authenticated
 * request carries its MAC in RESPONSE_MAC_HEADER; the event stream carries
 * one on each line. `now` is the clock, for tests.
 */
export function federationHandler(options: FederationEndpointOptions, now: () => number = Date.now): (req: Request) => Promise<Response> {
  check(options);
  const { secret } = options;
  const authenticate = authenticator(secret, now);
  const allowed = hostName(options.bind ?? "127.0.0.1");
  const report: Report = (e, during) => {
    try {
      (options.onError ?? ((err, what) => console.error(`federation ${what} failed`, err)))(e, during);
    } catch {
      // A broken reporter must not turn the answer into a failed request.
    }
  };
  return async (req) => {
    const url = URL.parse(req.url);
    if (!url) return badUrl();
    const events = url.pathname === EVENTS_PATH;
    if (url.pathname !== FEDERATION_PATH && !events) return new Response("not found", { status: 404 });
    const method = events ? "GET" : "POST";
    if (req.method !== method) return new Response("method not allowed", { status: 405, headers: { allow: method } });
    const host = hostName(req.headers.get("host") ?? url.host);
    if (!isLoopback(host) && host !== allowed) return new Response("forbidden: host not allowed", { status: 403 });
    const request = authenticate(req, url.pathname);
    if (!request) return unauthorized();
    if (events) return eventStream(options.host, secret, request.nonce);
    const r = await body(req, request.body);
    return signed(secret, request.nonce, r instanceof Response ? r : await serve(options.host, r, report));
  };
}

/**
 * Every wake event the host emits from now on, one JSON line each, behind
 * the line's MAC and a space. The MAC counts the lines sent, so the reader
 * notices one that was changed, repeated or left out on the way. An empty
 * line every EVENT_KEEPALIVE_MS keeps an idle stream visibly alive.
 * Events are hints (an agent's inbox is the record), so a reader that
 * falls EVENT_BUFFER events behind loses the newest ones rather than
 * holding the host's memory.
 */
function eventStream(host: FederationEndpointOptions["host"], secret: string, nonce: string): Response {
  const encoder = new TextEncoder();
  let stop = () => {};
  let n = 0;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const push = (line: string) => {
          // A line this side drops takes no number.
          if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(`${lineMac(secret, nonce, n++, line)} ${line}\n`));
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
  // An error page would show source code to whoever caused it.
  return Bun.serve({ hostname: options.bind ?? "127.0.0.1", port: options.port ?? 0, fetch, maxRequestBodySize: 2 * MAX_REQUEST_BYTES, idleTimeout: 0, development: false });
}

/**
 * The shared secret in `file`: read it, or create it with 32 random bytes
 * as hex when the file does not exist. Created owner-only (mode 0600) and
 * never overwritten, so the host and the daemon read the same value. An
 * existing file that other users can use is made owner-only, with a warning,
 * or refused when this process does not own it; the daemon does the same.
 * Where the file system keeps no modes this throws, and makes no file. On
 * Windows the mode is not applied: keep the file in a directory only the
 * operator can read. Never log the value. `modes` is for tests.
 */
export function federationSecret(file: string, modes: FileModes = FILE_MODES): string {
  try {
    const fd = openSync(file, "wx", 0o600);
    let written = false;
    try {
      // Some file systems keep no modes: look before the secret is in it.
      if (process.platform !== "win32") makePrivate(fd, file, modes);
      const secret = randomBytes(32).toString("hex");
      writeSync(fd, `${secret}\n`);
      written = true;
      return secret;
    } finally {
      closeSync(fd);
      if (!written) rmSync(file, { force: true });
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const fd = openSync(file, "r");
  try {
    if (process.platform !== "win32") makePrivate(fd, file, modes);
    const secret = readFileSync(fd, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error(`the federation secret in ${file} is not 64 hex digits`);
    return secret;
  } finally {
    closeSync(fd);
  }
}

/** How a file's mode is read and set. */
interface FileModes {
  stat(fd: number): { mode: number; uid: number };
  chmod(fd: number, mode: number): void;
}

const FILE_MODES: FileModes = { stat: (fd) => fstatSync(fd), chmod: fchmodSync };

/** Give the open `file` mode 0600 if other users can use it, or throw. */
function makePrivate(fd: number, file: string, modes: FileModes): void {
  const { mode, uid } = modes.stat(fd);
  if ((mode & 0o077) === 0) return;
  const shown = (mode & 0o777).toString(8);
  const refused = (why: string) =>
    new Error(`other users can use the federation secret in ${file} (mode ${shown}) and it cannot be made private: ${why}; give this process's user a copy with mode 600`);
  if (uid !== process.geteuid?.()) throw refused("another user owns it");
  try {
    modes.chmod(fd, 0o600);
  } catch (e) {
    throw refused(e instanceof Error ? e.message : String(e));
  }
  if ((modes.stat(fd).mode & 0o077) !== 0) throw refused("the file system keeps no modes");
  console.warn(`the federation secret in ${file} was open to other users (mode ${shown}); it has mode 600 now. If someone else may have read it, make a new one`);
}
