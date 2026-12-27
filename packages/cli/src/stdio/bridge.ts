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
import { once } from "node:events";
import { PassThrough, type Writable } from "node:stream";
import { connectionFailure, Failure, httpFailure, isObject, noAnswer, notAnAnswer, notSent } from "./failure.ts";
import { eventsOf, post, textOf } from "./http.ts";
import { NoToken, type TokenSource } from "./target.ts";

/** The largest message the endpoint takes (MAX_BODY_BYTES in @caravanserai/core/mcp). */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** The largest line that is still read for the id to refuse it by. */
const MAX_LINE_BYTES = 8 * MAX_MESSAGE_BYTES;
/** How many messages are under way at once. */
export const MAX_OPEN = 64;
/**
 * How many more wait their turn, and how large they are together. The input is
 * read all the while, as only there a client cancels a call or says that it is
 * done. So what does not fit is refused.
 */
export const MAX_QUEUED = 1024;
export const MAX_QUEUED_BYTES = 32 * 1024 * 1024;
/** The largest notification of a canceled call that goes to the board as it is. Of a larger one only the id does: the rest is a reason for people. */
export const MAX_CANCEL_BYTES = 64 * 1024;
/** How much of the input is read ahead of what the bridge takes. */
const READ_AHEAD = 1024 * 1024;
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

/** A message for the board, with the id if it is a request. */
interface Message {
  text: string;
  bytes: number;
  id: Id | undefined;
  /** Whether it is the request that opens the handshake. */
  first: boolean;
  stop: AbortController;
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
  if (error === undefined) return isObject(result);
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

/** `input`, read ahead by about `READ_AHEAD`, so that its end is seen, and `ended` called, also while nobody takes the last of it. */
function ahead(input: AsyncIterable<Uint8Array>, ended: () => void): AsyncIterable<Uint8Array> {
  const held = new PassThrough({ readableHighWaterMark: READ_AHEAD });
  const read = async () => {
    for await (const chunk of input) if (!held.write(chunk)) await once(held, "drain");
    ended();
    held.end();
  };
  read().catch((e) => held.destroy(e));
  return held;
}

/** Wait until `done`, but not longer than `ms`. */
export async function within(ms: number, done: Promise<unknown>): Promise<void> {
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
  /** Whether a handshake is under way: messages after it need its headers. */
  let shaking = false;
  /** The messages under way, each until the client has its answer. */
  const open = new Map<Message, Promise<void>>();
  /** The messages that wait their turn, in the order they came in. */
  const queue: Message[] = [];
  let queuedBytes = 0;
  /** Whether the log has been told that no more can wait. */
  let full = false;
  /** The calls that can be canceled. */
  const calls = new Map<Id, Message>();
  /** Resolves when the client has taken everything written so far. */
  let written: Promise<void> = Promise.resolve();
  /** The bytes that the client has not taken yet and no open call waits for: refusals, and what canceled calls left. */
  let left = 0;
  /** Whether the time after the end of the input is over, and what resolves then. */
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close = () => {};
  const closing = new Promise<void>((done) => (close = done));

  /**
   * Write one message, once the ones before it are taken. Resolves when the
   * client has taken it, so a call stays open until then and a slow client
   * slows the calls down. One at a time, as Bun can say too early that a write
   * is done when another one has begun, and the end of the process then cuts
   * it off.
   */
  const write = (text: string): Promise<void> => (written = written.then(() => new Promise((done) => output.write(`${text}\n`, () => done()))));
  /** Count `text` until the client has taken it. */
  function leave(text: string, taken: Promise<void>): void {
    const bytes = Buffer.byteLength(text) + 1;
    left += bytes;
    void taken.then(() => (left -= bytes));
  }
  function refuse(id: Id | undefined, code: number, message: string, data?: Json): void {
    const text = JSON.stringify({ jsonrpc: "2.0", id, error: { code, message, data } });
    leave(text, write(text));
  }
  /** A refusal or a canceled call costs a client nothing, so one that does not read has to wait at some point. But the bridge ends all the same once the input has. */
  const room = async () => {
    if (left > MAX_QUEUED_BYTES) await Promise.race([written, closing]);
  };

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

  /** The text of the answer to the request `id`. `alive` is called for each part of it that comes, and `relay` with each message the server sends first. */
  async function read(answer: IncomingMessage, id: Id, alive: () => void, relay: (text: string) => Promise<void>): Promise<string> {
    const status = answer.statusCode ?? 0;
    const type = answer.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (type === "text/event-stream") {
      for await (const event of eventsOf(answer, alive)) {
        const message = parsed(event);
        if (answers(message, id)) return event;
        // A request or a notification of the server's, which it may send first.
        if (isObject(message) && typeof message.method === "string") await relay(oneLine(event));
      }
      throw noAnswer("the board ended its answer too early");
    }
    if (type === "application/json") {
      const body = await textOf(answer, alive);
      if (answers(parsed(body), id)) return body;
    }
    throw notAnAnswer(status);
  }

  /** Send `body`, and return the answer to the request `id`. Without an `id`, what the board answers does not matter. */
  async function exchange(body: string, stop: AbortController, headers: Record<string, string>, id?: Id): Promise<Answer | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stop.abort(noAnswer(`the board has been silent for ${idleMs / 1000} seconds`)), idleMs);
    };
    // The wait for a client that is slow to read is no silence of the board's.
    const relay = async (text: string) => {
      stop.signal.throwIfAborted();
      clearTimeout(timer);
      const taken = write(text);
      await new Promise<void>((resolve, reject) => {
        const stopped = () => {
          leave(text, taken);
          reject(stop.signal.reason);
        };
        stop.signal.addEventListener("abort", stopped, { once: true });
        void taken.then(() => {
          stop.signal.removeEventListener("abort", stopped);
          resolve();
        });
      });
      alive();
    };
    alive();
    let answer: IncomingMessage | undefined;
    try {
      answer = await send(body, headers, stop.signal);
      const status = answer.statusCode ?? 0;
      if (status < 200 || status > 299) {
        const text = await textOf(answer, alive).catch(() => "");
        if (id !== undefined && answers(parsed(text), id)) return { text, headers: answer.headers };
        throw httpFailure(status, parsed(text), remedy);
      }
      if (id === undefined) return undefined;
      const text = await read(answer, id, alive, relay);
      stop.signal.throwIfAborted();
      return { text, headers: answer.headers };
    } catch (e) {
      stop.signal.throwIfAborted();
      throw e instanceof Failure ? e : connectionFailure(e, url.origin);
    } finally {
      clearTimeout(timer);
      answer?.destroy();
    }
  }

  /** Send one message, and give the client the answer if it is a request. */
  async function pass({ text, id, first, stop }: Message): Promise<void> {
    try {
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
      if (id !== undefined) {
        refuse(id, INTERNAL_ERROR, e.message, e.data);
        await written;
      }
    }
  }

  /** Send the messages that wait, in their order, as far as there is room. */
  function pump(): void {
    while (queue.length > 0 && open.size < MAX_OPEN && !shaking) {
      const message = queue.shift()!;
      queuedBytes -= message.bytes;
      if (message.first) shaking = true;
      const passed = pass(message).finally(() => {
        open.delete(message);
        if (message.first) shaking = false;
        if (message.id !== undefined && calls.get(message.id) === message) calls.delete(message.id);
        pump();
      });
      open.set(message, passed);
    }
    if (queue.length === 0) full = false;
  }

  /** Let a message wait its turn, or refuse it when too many do. */
  function enqueue(message: Message): void {
    if (queue.length >= MAX_QUEUED || queuedBytes + message.bytes > MAX_QUEUED_BYTES) {
      const { message: text, data } = notSent("too many messages wait for the board");
      if (!full) log("too many messages wait for the board, so no more are taken until some are done");
      full = true;
      if (message.id !== undefined) refuse(message.id, INTERNAL_ERROR, text, data);
      return;
    }
    queue.push(message);
    queuedBytes += message.bytes;
    if (message.id !== undefined) calls.set(message.id, message);
    pump();
  }

  /** Take one line of the input. */
  async function take(line: Uint8Array | undefined): Promise<void> {
    if (line === undefined) return refuse(undefined, INVALID_REQUEST, `the message is over ${MAX_LINE_BYTES} bytes, too long to look for its id`);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(line);
    } catch {
      return refuse(undefined, PARSE_ERROR, "the line is not UTF-8 text");
    }
    if (text.trim() === "") return;
    const message = parsed(text);
    if (message === undefined) return refuse(undefined, PARSE_ERROR, "the line is not JSON: each message goes on a line of its own");
    if (Array.isArray(message)) {
      // MCP has none since revision 2025-06-18.
      const ids = message.filter(isRequest).map((m) => m.id);
      for (const id of ids.length > 0 ? ids : [undefined]) {
        refuse(id, INVALID_REQUEST, "batches are not taken: send each message on a line of its own");
        await room();
        if (late) return;
      }
      return;
    }
    if (!isObject(message) || (typeof message.method !== "string" && message.result === undefined && message.error === undefined) || (message.id !== undefined && !isId(message.id))) {
      const id = isObject(message) && isId(message.id) ? message.id : undefined;
      return refuse(id, INVALID_REQUEST, "the line is not a JSON-RPC request, notification or response");
    }
    const cancels = message.method === "notifications/cancelled" && message.jsonrpc === "2.0" && message.id === undefined;
    const call = cancels ? cancel(message.params) : undefined;
    if (call !== undefined) {
      if (!call.sent) return;
      // The board has to hear of it, however many messages wait. So it goes
      // first, in the place that the call leaves. There are never more of
      // these than open calls.
      const told = line.byteLength > MAX_CANCEL_BYTES ? JSON.stringify({ jsonrpc: "2.0", method: message.method, params: { requestId: call.id } }) : text;
      const bytes = Buffer.byteLength(told);
      queue.unshift({ text: told, bytes, id: undefined, first: false, stop: new AbortController() });
      queuedBytes += bytes;
      return pump();
    }
    const id = isRequest(message) ? message.id : undefined;
    if (line.byteLength > MAX_MESSAGE_BYTES) {
      if (id !== undefined) return refuse(id, INVALID_REQUEST, `the message is ${line.byteLength} bytes, and a board takes at most ${MAX_MESSAGE_BYTES}. Send less in one call`, { error: "too_large", limit: MAX_MESSAGE_BYTES });
      log("a message that asks for no answer was dropped: it is too large for a board");
      return;
    }
    enqueue({ text, bytes: line.byteLength, id, first: id !== undefined && message.method === "initialize", stop: new AbortController() });
  }

  /**
   * Drop the call that the client cancels. A client no longer waits for it, so
   * it would only take up room. A write that the board has is made all the
   * same, and the board gets the notification too, as a closed connection
   * cancels nothing in MCP. A call that still waited never goes out, and the
   * board does not hear of it. Returns the call's id, and whether the call was
   * sent.
   */
  function cancel(params: unknown): { id: Id; sent: boolean } | undefined {
    const call = isObject(params) && isId(params.requestId) ? calls.get(params.requestId) : undefined;
    if (call?.id === undefined) return undefined;
    calls.delete(call.id);
    const at = queue.indexOf(call);
    if (at < 0) {
      call.stop.abort();
      return { id: call.id, sent: true };
    }
    queue.splice(at, 1);
    queuedBytes -= call.bytes;
    return { id: call.id, sent: false };
  }

  /** Wait until no message is under way, and the client has taken every answer. */
  async function settled(): Promise<void> {
    while (open.size > 0) await Promise.all(open.values());
    await written;
  }

  const ended = () => {
    timer = setTimeout(() => {
      late = true;
      close();
    }, drainMs);
  };
  for await (const line of linesOf(ahead(input, ended))) {
    if (late) {
      log("the client did not read what it was sent, so the last of the input was not taken");
      break;
    }
    await take(line);
    await room();
  }
  await Promise.race([settled(), closing]);
  clearTimeout(timer);
  if (queue.length > 0) log(`the input ended before ${queue.length} messages could be sent`);
  const { message, data } = notSent("the input ended before its turn came");
  for (const { id } of queue.splice(0)) if (id !== undefined) refuse(id, INTERNAL_ERROR, message, data);
  for (const { stop } of open.keys()) stop.abort(noAnswer("the input ended before the board answered"));
  // A client that no longer reads does not keep the bridge, but for one case:
  // on Windows a write to a full pipe blocks the process until the client
  // reads or goes away.
  await within(1_000, settled());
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
