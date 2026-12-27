// The bridge between the two MCP transports (revision 2025-11-25): a message
// on each line of the input becomes one POST to the board's endpoint, and what
// the board answers becomes one line of the output.
//
// - Every request gets exactly one answer. When the board gives none, the
//   bridge makes an error that says what to do. Only a request the client
//   cancels gets none, as MCP asks.
// - No call that may have reached the board is sent again, or a write could
//   be made twice. A 401 is the exception: the board refused the token before
//   it looked at the call.
// - Messages go through as they are, so nothing is lost in a number or a name.
// - The log never gets a message, a header or anything else a server sent.

import type { IncomingMessage } from "node:http";
import type { Writable } from "node:stream";
import { connectionFailure, Failure, httpFailure, isObject, noAnswer, notAnAnswer } from "./failure.ts";
import { eventsOf, post, textOf } from "./http.ts";
import { NoToken, type TokenSource } from "./target.ts";

/** The largest message the endpoint takes (MAX_BODY_BYTES in @caravanserai/core/mcp). */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** The largest line that is still read for the id to refuse it by. */
const MAX_LINE_BYTES = 8 * MAX_MESSAGE_BYTES;
/** How many messages are under way at once. The input waits while there are more. */
const MAX_OPEN = 64;
/** How long the board may be silent during a call. Longer than clients wait themselves: 60 seconds is usual. */
const IDLE_MS = 120_000;
/** How long the calls under way have once the input has ended. */
const DRAIN_MS = 10_000;

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
/** What the hosts and the daemon answer when a board has failed. */
const INTERNAL_ERROR = -32603;

type Id = string | number;
type Json = Record<string, unknown>;

export interface BridgeOptions {
  url: URL;
  /** The token to start with, and where another one may come from. */
  bearer: string;
  token: TokenSource;
  input: AsyncIterable<Uint8Array>;
  output: Writable;
  /** Gets one line for each thing that went wrong. */
  log: (line: string) => void;
  idleMs?: number;
  drainMs?: number;
}

const isId = (value: unknown): value is Id => typeof value === "string" || typeof value === "number";
const isRequest = (value: unknown): value is Json & { id: Id } => isObject(value) && typeof value.method === "string" && isId(value.id);

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The answer to a request: the JSON text of it, and the headers it came with. */
interface Answer {
  text: string;
  headers: IncomingMessage["headers"];
}

/** Whether `value` is the answer to the request `id`. */
function answers(value: unknown, id: Id): value is Json {
  if (!isObject(value) || value.jsonrpc !== "2.0" || value.id !== id || value.method !== undefined) return false;
  const { result, error } = value;
  if (error === undefined) return result !== undefined;
  return result === undefined && isObject(error) && typeof error.code === "number" && typeof error.message === "string";
}

/** Each line of `input` without its end, and undefined for one that is far too long. The last one needs no newline. */
async function* linesOf(input: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array | undefined> {
  let parts: Uint8Array[] = [];
  let size = 0;
  const add = (part: Uint8Array) => {
    size += part.byteLength;
    if (size > MAX_LINE_BYTES) parts = [];
    else parts.push(part);
  };
  const take = () => {
    const line = size > MAX_LINE_BYTES ? undefined : Buffer.concat(parts);
    parts = [];
    size = 0;
    return line?.at(-1) === 0x0d ? line.subarray(0, -1) : line;
  };
  for await (const chunk of input) {
    let from = 0;
    for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, from)) {
      add(chunk.subarray(from, end));
      from = end + 1;
      yield take();
    }
    add(chunk.subarray(from));
  }
  if (size > 0) yield take();
}

/** Wait until `done`, but not longer than `ms`. */
async function within(ms: number, done: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([done, new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

/** Pass messages between `input` and `output`, and the board at `url`. Resolves once the input has ended and every request has its answer. */
export async function bridge(options: BridgeOptions): Promise<void> {
  const { url, token, input, output, log, idleMs = IDLE_MS, drainMs = DRAIN_MS } = options;
  let { bearer } = options;
  /** The headers that the handshake adds to every later message. */
  let session: Record<string, string> = {};
  /** What to do about a refused token. */
  let remedy = token.remedy;
  /** Resolves when the handshake under way is over: messages after it need its headers. */
  let handshake: Promise<unknown> = Promise.resolve();
  const open = new Set<Promise<void>>();
  const calls = new Map<Id, AbortController>();
  const stops = new Set<AbortController>();

  /** Write one message. Resolves when the client has taken it, so a call stays open until then and a slow client slows the input down. */
  const write = (text: string): Promise<void> => new Promise((done) => output.write(`${text}\n`, () => done()));
  const refuse = (id: Id | undefined, code: number, message: string, data?: Json) => write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } }));

  /** Post `text`, and once more if the board refuses the token and the token file has another one by now. */
  async function send(text: string, headers: Record<string, string>, signal: AbortSignal): Promise<IncomingMessage> {
    const attempt = () =>
      post(
        url,
        { ...headers, authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "caravanserai-stdio" },
        text,
        signal,
      );
    const used = bearer;
    const answer = await attempt();
    if (answer.statusCode !== 401) return answer;
    try {
      bearer = token.again() ?? bearer;
      remedy = token.remedy;
    } catch (e) {
      if (!(e instanceof NoToken)) throw e;
      log(e.message);
      remedy = `The bridge looked for another one, but the token file ${e.reason}. Put that right, and it is read again when the board refuses a call`;
    }
    if (bearer === used) return answer;
    answer.destroy();
    return attempt();
  }

  /** The text of the answer to the request `id`. `alive` is called for each part of it that comes. */
  async function read(answer: IncomingMessage, id: Id, alive: () => void): Promise<string> {
    const status = answer.statusCode ?? 0;
    const type = answer.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (type === "text/event-stream") {
      for await (const event of eventsOf(answer, alive)) {
        const message = parsed(event);
        if (answers(message, id)) return event;
        // A request or a notification of the server's, which it may send first.
        if (isObject(message) && typeof message.method === "string") await write(oneLine(event));
      }
      throw noAnswer("the board ended its answer too early");
    }
    if (type === "application/json") {
      const body = await textOf(answer, alive);
      if (answers(parsed(body), id)) return body;
    }
    throw notAnAnswer(status);
  }

  /** Send `text`, and return the answer to the request `id`. Without an `id`, what the board answers does not matter. */
  async function exchange(text: string, stop: AbortController, headers: Record<string, string>, id?: Id): Promise<Answer | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(noAnswer(`the board has been silent for ${idleMs / 1000} seconds`)), idleMs);
    };
    alive();
    let answer: IncomingMessage | undefined;
    try {
      answer = await send(text, headers, stop.signal);
      const status = answer.statusCode ?? 0;
      if (status < 200 || status > 299) {
        const body = await textOf(answer, alive).catch(() => "");
        if (id !== undefined && answers(parsed(body), id)) return { text: body, headers: answer.headers };
        throw httpFailure(status, parsed(body), remedy);
      }
      return id === undefined ? undefined : { text: await read(answer, id, alive), headers: answer.headers };
    } catch (e) {
      stop.signal.throwIfAborted();
      throw e instanceof Failure ? e : connectionFailure(e, url.origin);
    } finally {
      clearTimeout(timer);
      answer?.destroy();
    }
  }

  /** Send one message, and give the client the answer if it is a request. */
  async function pass(text: string, message: Json, id: Id | undefined, before: Promise<unknown>, stop: AbortController): Promise<void> {
    const first = id !== undefined && message.method === "initialize";
    try {
      await before;
      stop.signal.throwIfAborted();
      const answer = await exchange(text, stop, first ? {} : session, id);
      if (answer === undefined) return;
      if (first) session = sessionOf(answer.text, answer.headers);
      await write(oneLine(answer.text));
    } catch (e) {
      // Without a reason of the bridge's own, the client has canceled the call.
      if (!(e instanceof Failure)) {
        if (stop.signal.aborted) return;
        throw e;
      }
      log(id === undefined ? `a message that asks for no answer was not taken: ${e.summary}` : e.summary);
      if (id !== undefined) await refuse(id, INTERNAL_ERROR, e.message, e.data);
    }
  }

  /** Take one line of the input. */
  function take(line: Uint8Array | undefined): Promise<void> | undefined {
    if (line === undefined) return refuse(undefined, INVALID_REQUEST, `the message is over ${MAX_LINE_BYTES} bytes, too long to look for its id`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(line);
    } catch {
      return refuse(undefined, PARSE_ERROR, "the line is not UTF-8 text");
    }
    if (text.trim() === "") return undefined;
    const message = parsed(text);
    if (message === undefined) return refuse(undefined, PARSE_ERROR, "the line is not JSON: each message goes on a line of its own");
    if (Array.isArray(message)) {
      // MCP has none since revision 2025-06-18.
      const ids = message.filter(isRequest).map((m) => m.id);
      const each = (ids.length > 0 ? ids : [undefined]).map((id) => refuse(id, INVALID_REQUEST, "batches are not taken: send each message on a line of its own"));
      return Promise.all(each).then(() => {});
    }
    if (!isObject(message) || (typeof message.method !== "string" && message.result === undefined && message.error === undefined) || (message.id !== undefined && !isId(message.id))) {
      const id = isObject(message) && isId(message.id) ? message.id : undefined;
      return refuse(id, INVALID_REQUEST, "the line is not a JSON-RPC request, notification or response");
    }
    const id = isRequest(message) ? message.id : undefined;
    if (line.byteLength > MAX_MESSAGE_BYTES) {
      if (id !== undefined) return refuse(id, INVALID_REQUEST, `the message is ${line.byteLength} bytes, and a board takes at most ${MAX_MESSAGE_BYTES}. Send less in one call`, { error: "too_large", limit: MAX_MESSAGE_BYTES });
      log("a message that asks for no answer was dropped: it is too large for a board");
      return undefined;
    }
    if (message.method === "notifications/cancelled") cancel(message.params);

    const stop = new AbortController();
    stops.add(stop);
    if (id !== undefined) calls.set(id, stop);
    const passed = pass(text, message, id, handshake, stop).finally(() => {
      stops.delete(stop);
      if (id !== undefined && calls.get(id) === stop) calls.delete(id);
    });
    if (id !== undefined && message.method === "initialize") handshake = passed;
    return passed;
  }

  /**
   * Drop the call that the client cancels. A client no longer waits for it, so
   * it would only take up room, and one that has not gone out yet need not. A
   * write that the board has is made all the same. The board gets the
   * notification too, as a closed connection cancels nothing in MCP.
   */
  function cancel(params: unknown): void {
    if (isObject(params) && isId(params.requestId)) calls.get(params.requestId)?.abort();
  }

  for await (const line of linesOf(input)) {
    const passed = take(line);
    if (passed === undefined) continue;
    const kept: Promise<void> = passed.finally(() => open.delete(kept));
    open.add(kept);
    while (open.size >= MAX_OPEN) await Promise.race(open);
  }
  await within(drainMs, Promise.all(open));
  for (const stop of stops) stop.abort(noAnswer("the input ended before the board answered"));
  // A client that no longer reads does not keep the bridge.
  await within(1_000, Promise.all(open));
}

/** `text` on one line. JSON has a newline only between its parts, where a space does as well. */
function oneLine(text: string): string {
  return text.trim().replace(/[\r\n]+/g, " ");
}

/** The headers for every message after the answer to `initialize`, as Streamable HTTP asks. */
function sessionOf(text: string, headers: IncomingMessage["headers"]): Record<string, string> {
  const { result } = JSON.parse(text) as { result?: unknown };
  if (!isObject(result)) return {};
  const version = result.protocolVersion;
  const id = headers["mcp-session-id"];
  return {
    ...(typeof version === "string" && /^[!-~]{1,64}$/.test(version) && { "mcp-protocol-version": version }),
    ...(typeof id === "string" && /^[!-~]+$/.test(id) && { "mcp-session-id": id }),
  };
}
