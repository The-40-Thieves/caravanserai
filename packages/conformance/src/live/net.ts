// All traffic of the live run goes through here. The server is not trusted:
// it may be slow, endless or hostile. So nothing is sent to an address that
// the operator did not give, no redirect is followed, and every answer has a
// limit of time and size.

import { isLoopback, LOOPBACK } from "./args";
import { Failed, messageOf, NotChecked } from "./outcome";

export interface NetLimits {
  /** How long a call may take, headers and body together. A call that asks to be held gets that time on top. */
  callMs: number;
  /** The most bytes read of an answer, after decompression. */
  bodyBytes: number;
  /** The most bytes read of all answers together. What the run keeps of them has to fit in memory. A good run reads some 2 MiB. */
  runBytes: number;
  /** The longest wait before a call that a limit refused is repeated. */
  pauseMs: number;
  /** How long one check may wait for limits in all. */
  limitMs: number;
  /** How long a check waits for a delivery that must come. */
  arriveMs: number;
  /** How long a check waits for a wake event, which may be lost. */
  wakeMs: number;
  /** How long the run may take, without the cleanup. */
  runMs: number;
  /** How long the cleanup may take. */
  cleanupMs: number;
}

export const LIMITS: Readonly<NetLimits> = Object.freeze({ callMs: 30_000, bodyBytes: 4 * 1024 * 1024, runBytes: 64 * 1024 * 1024, pauseMs: 10_000, limitMs: 60_000, arriveMs: 30_000, wakeMs: 5_000, runMs: 600_000, cleanupMs: 20_000 });

/** So many network errors in a row end the run. */
const LOST = 3;
/** The longest hold that a call may ask for (section 11), and some more for the calls that ask for too much. */
const HOLD_MS = 60_000;

/** The longest message of a WebSocket. A wake event has less than 1 KiB. */
const MESSAGE_LENGTH = 64 * 1024;

/** An answer that has been read to its end, or up to the message that was asked for. */
export interface Reply {
  status: number;
  /** The media type of `text`, in lower case and without parameters. */
  type: string;
  /** The value of `mcp-session-id`, if the server gave one. */
  session?: string;
  text: string;
}

interface Ask {
  method: string;
  headers?: Headers | Record<string, string>;
  body?: string;
  signal?: AbortSignal | null;
  /** The body may be one that the server cannot read. Then its error has no ID (JSON-RPC 2.0, section 5). */
  unread?: boolean;
}

/** `promise`, or the reason of `signal` once that fires. A stream that never ends does not always notice its signal. */
function raced<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const end = () => reject(signal.reason);
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", end));
  });
}

/** The JSON-RPC message with `id` in `text`, as JSON again, or undefined. An older server may answer with a list. `unread`: an error without an ID will do too. */
function messageWith(id: unknown, text: string, unread = false): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Failed("the answer is not JSON");
  }
  const found = (Array.isArray(value) ? value : [value]).find((m) => m !== null && typeof m === "object" && ((m as { id?: unknown }).id === id || (unread && m.id === null && "error" in m)) && !("method" in m));
  return found === undefined ? undefined : JSON.stringify(found);
}

/** `body` with `id` in place of the ID of its request, and no other byte changed. As it is when it has none. */
function withId(body: string, id: string): string {
  const { id: old } = JSON.parse(body) as { id?: unknown };
  if (old === undefined) return body;
  const member = `"id":${JSON.stringify(old)}`;
  // An argument of the call may look the same.
  for (let at = body.indexOf(member); at >= 0; at = body.indexOf(member, at + 1)) {
    const text = `${body.slice(0, at)}"id":${JSON.stringify(id)}${body.slice(at + member.length)}`;
    if ((JSON.parse(text) as { id?: unknown }).id === id) return text;
  }
  return body;
}

/** Splits an event stream into the `data` of its events. */
class Events {
  #rest = "";
  #data: string[] = [];
  #cr = false;

  /** The events that `chunk` completes. */
  *take(chunk: string): Generator<string> {
    // A CR may be the first half of a line end, and is a whole one too.
    this.#rest += this.#cr && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
    if (chunk !== "") this.#cr = chunk.endsWith("\r");
    const lines = this.#rest.split(/\r\n|\n|\r/);
    this.#rest = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("data:")) this.#data.push(line.slice(line[5] === " " ? 6 : 5));
      if (line !== "" || this.#data.length === 0) continue;
      const data = this.#data.join("\n");
      this.#data = [];
      if (data !== "") yield data;
    }
  }
}

/** What a request of the SDK asks: the `id` of its call, and how long that may be held. */
function askOf(body: string | undefined): { id?: unknown; holdMs: number } {
  if (body === undefined) return { holdMs: 0 };
  const { id, method, params } = JSON.parse(body) as { id?: unknown; method?: string; params?: { arguments?: { wait_ms?: unknown } } };
  const wait = method === "tools/call" ? params?.arguments?.wait_ms : undefined;
  return { ...(id !== undefined && { id }), holdMs: typeof wait === "number" && wait > 0 ? Math.min(wait, HOLD_MS) : 0 };
}

/**
 * The text messages of a WebSocket, in the order they came. Its limits count a
 * message once it is whole. How long one may be before that, only the runtime
 * says.
 */
export class Stream {
  /** Why no more of them come, once that is so. */
  ended: string | undefined;
  readonly #socket: WebSocket;
  readonly #signal: AbortSignal;
  readonly #texts: string[] = [];
  #size = 0;
  /** Lets `next` look again. */
  #changed = () => {};

  /** `bytes`: the most that is read of all messages together. */
  constructor(socket: WebSocket, signal: AbortSignal, bytes: number) {
    this.#socket = socket;
    this.#signal = signal;
    socket.onmessage = ({ data }) => {
      if (this.ended !== undefined) return;
      if (typeof data !== "string") return this.close("it sent a message that is not text");
      if (data.length > MESSAGE_LENGTH) return this.close(`it sent a message over ${MESSAGE_LENGTH} characters`);
      if ((this.#size += data.length) > bytes) return this.close(`it sent over ${bytes} characters`);
      this.#texts.push(data);
      this.#changed();
    };
    // A refused upgrade gives 1006 too: why it was refused is not told.
    socket.onclose = ({ code }) => this.close(`it closed with ${code}`);
    // Node 22 tells of a refused upgrade only here.
    socket.onerror = () => this.close("the connection failed");
    signal.addEventListener("abort", this.#abort, { once: true });
  }

  readonly #abort = () => this.close("the run ended");

  /** The next message, or undefined when there is none in `ms`, or no more. */
  async next(ms: number): Promise<string | undefined> {
    if (this.#texts.length === 0 && this.ended === undefined) {
      let timer: ReturnType<typeof setTimeout>;
      const change = new Promise<void>((resolve) => {
        this.#changed = resolve;
        timer = setTimeout(resolve, ms);
      });
      await raced(change, this.#signal).finally(() => clearTimeout(timer));
    }
    return this.#texts.shift();
  }

  close(why = "it was closed"): void {
    if (this.ended !== undefined) return;
    this.ended = why;
    this.#signal.removeEventListener("abort", this.#abort);
    this.#changed();
    // A server need not answer a close. Bun can end the connection without it.
    const { terminate } = this.#socket as { terminate?(): void };
    if (terminate) terminate.call(this.#socket);
    else this.#socket.close();
  }
}

/**
 * Tell the runtime that this machine needs no proxy. The environment can name
 * one, and a request over http would go there in plain text, with its token.
 * Node looks at NO_PROXY before each request and each WebSocket, and has no
 * option for a single one. Bun reads it only when it starts: see `#open`.
 */
function noProxyHere(): void {
  // Of the two names the first wins.
  const given = process.env.no_proxy ?? process.env.NO_PROXY ?? "";
  // One for every host has to stand alone. Some versions of Node take it only without a space beside it.
  if (given.trim() === "*") return void (process.env.no_proxy = process.env.NO_PROXY = "*");
  const hosts = given.split(/[,\s]+/).filter((host) => host !== "");
  const more = LOOPBACK.filter((host) => !hosts.includes(host));
  if (more.length > 0) process.env.no_proxy = process.env.NO_PROXY = [...(hosts.length > 0 ? [given] : []), ...more].join();
}

export class Net {
  readonly limits: Readonly<NetLimits>;
  /** Why no more requests go out, once that is so. */
  stopped: string | undefined;
  readonly #origins: ReadonlySet<string>;
  #phase = new AbortController();
  #lost = 0;
  #total = 0;
  #repeats = 0;

  /** `origins`: those of the addresses that the operator gave. */
  constructor(origins: Iterable<string>, limits: Partial<NetLimits> = {}) {
    this.#origins = new Set(origins);
    this.limits = { ...LIMITS, ...limits };
    if ([...this.#origins].some((origin) => isLoopback(new URL(origin)))) noProxyHere();
  }

  /** Fires when the run ends. */
  get signal(): AbortSignal {
    return this.#phase.signal;
  }

  /** End every request that is open, and refuse every new one with `reason`. */
  stop(reason: string): void {
    if (this.stopped !== undefined) return;
    this.stopped = reason;
    this.#phase.abort(new NotChecked("not_reached", reason));
  }

  /** Let requests out again, for the cleanup. */
  restart(): void {
    this.stopped = undefined;
    this.#lost = 0;
    this.#total = 0;
    this.#phase = new AbortController();
  }

  /** End everything. A stream that a server keeps open would keep this process alive. */
  close(): void {
    this.stop("the run is over");
  }

  sleep(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout>;
    return raced(new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))), this.signal).finally(() => clearTimeout(timer));
  }

  /**
   * The `fetch` of the SDK's transport. A request with an `id` gets the answer
   * to that call as plain JSON, however the server sends it, so the SDK has no
   * stream to reconnect. The stream it asks for with GET is never opened.
   */
  readonly fetch = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    if (method === "GET") return new Response(null, { status: 405 });
    const { status, type, session, text } = await this.#send(new URL(input), { method, headers: new Headers(init.headers), signal: init.signal, ...(init.body != null && { body: String(init.body) }) });
    const headers = { "content-type": type, ...(session !== undefined && { "mcp-session-id": session }) };
    return new Response(status === 204 || status === 205 ? null : text, { status, headers });
  };

  /** POST `body` as it is: for bytes that the SDK would not send. */
  post(url: URL, body: string, headers: Record<string, string>): Promise<Reply> {
    return this.#send(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body, unread: true });
  }

  /** GET `url`, without a token. */
  get(url: URL): Promise<Reply> {
    return this.#send(url, { method: "GET" });
  }

  /** Open a WebSocket at `url`, which begins with http or https. When the server refuses it, the stream has ended without a message. */
  stream(url: URL, headers: Record<string, string>): Stream {
    this.#check(url);
    const at = new URL(url);
    at.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Bun and Node take headers here, a browser does not.
    const Socket = WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket;
    return new Stream(new Socket(at.href, { headers }), this.signal, this.limits.bodyBytes);
  }

  /** The address that a server names is never one of these. */
  #check(url: URL): void {
    if (!this.#origins.has(url.origin)) throw new Error("a request to an address that was not given");
    this.signal.throwIfAborted();
  }

  async #send(url: URL, given: Ask): Promise<Reply> {
    this.#check(url);
    const { id, holdMs } = askOf(given.body);
    const ask = { ...given };
    const ms = this.limits.callMs + holdMs;
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(new NotChecked("not_reached", `no answer in ${ms / 1000} s`)), ms);
    const outer = [this.signal, ...(ask.signal ? [ask.signal] : [])];
    const ends = outer.map((signal) => {
      const end = () => own.abort(signal.reason);
      signal.addEventListener("abort", end, { once: true });
      return () => signal.removeEventListener("abort", end);
    });
    try {
      for (let again = false; ; again = true) {
        const response = await this.#open(url, ask, own.signal);
        if (response.status >= 300 && response.status < 400) throw new Failed(`the server answered with a redirect (HTTP ${response.status}). The run follows none, as its tokens are for this address only`);
        const sent = response.ok ? askOf(ask.body).id : undefined;
        const answer = await this.#read(response, own.signal, sent, ask.unread);
        if (answer !== undefined) {
          this.#lost = 0;
          // The caller knows the call by its first ID.
          if (sent !== undefined && sent !== id) {
            const message = JSON.parse(answer.text) as { id: unknown };
            answer.text = JSON.stringify({ ...message, ...(message.id === sent && { id }) });
          }
          const session = response.headers.get("mcp-session-id");
          return { status: response.status, ...answer, ...(session !== null && { session }) };
        }
        // MCP lets a server end the stream before the answer. This client opens no second stream to ask for it, so it repeats the call, as after a lost connection.
        this.#count();
        if (again) throw new NotChecked("not_reached", "the event stream ended without the answer to the call, twice");
        this.#renew(ask);
      }
    } catch (e) {
      if (e === own.signal.reason && e instanceof NotChecked && !this.signal.aborted) this.#count();
      throw e;
    } finally {
      clearTimeout(timer);
      for (const end of ends) end();
      // Lets go of what is left of the answer.
      own.abort();
    }
  }

  /** Get `ask` ready to go out once more. MCP does not let a session use the ID of a request twice, so a server may refuse one that it knows. */
  #renew(ask: Ask): void {
    if (ask.body !== undefined) ask.body = withId(ask.body, `repeat-${++this.#repeats}`);
  }

  /** The headers of the answer. A request that is lost before them is sent once more: a write with a used `message_id` gives its first receipt. */
  async #open(url: URL, ask: Ask, signal: AbortSignal): Promise<Response> {
    // Only Bun knows this one, and needs it: see `noProxyHere`. Its WebSocket goes to no proxy from the environment.
    const direct = isLoopback(url) && { proxy: false };
    for (let again = false; ; again = true) {
      const { method, headers, body } = ask;
      try {
        return await raced(fetch(url, { method, redirect: "manual", signal, ...direct, ...(headers !== undefined && { headers }), ...(body !== undefined && { body }) }), signal);
      } catch (e) {
        if (signal.aborted) throw signal.reason;
        this.#count();
        const { code, cause } = e as { code?: unknown; cause?: { code?: unknown } };
        if (again) throw new NotChecked("not_reached", `the server cannot be reached (${cause?.code ?? code ?? messageOf(e)})`);
        this.#renew(ask);
      }
    }
  }

  /** The body, or with an `id` the message that answers it. Undefined for an event stream that ended without it. */
  async #read(response: Response, signal: AbortSignal, id: unknown, unread?: boolean): Promise<{ type: string; text: string } | undefined> {
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const events = id !== undefined && type === "text/event-stream" ? new Events() : undefined;
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    try {
      while (reader) {
        const { done, value } = await raced(reader.read(), signal).catch((e) => {
          if (signal.aborted) throw signal.reason;
          this.#count();
          throw new NotChecked("not_reached", `the connection was lost during the answer (${messageOf(e)})`);
        });
        if (done) break;
        size += value.byteLength;
        if (size > this.limits.bodyBytes) throw new Failed(`the answer is over ${this.limits.bodyBytes} bytes`);
        this.#total += value.byteLength;
        if (this.#total > this.limits.runBytes) this.stop(`the server sent more than ${this.limits.runBytes} bytes in all`);
        const chunk = decoder.decode(value, { stream: true });
        if (!events) {
          text += chunk;
          continue;
        }
        for (const data of events.take(chunk)) {
          const message = messageWith(id, data, unread);
          if (message !== undefined) return { type: "application/json", text: message };
        }
      }
    } finally {
      // Not waited for: a server decides how long that takes.
      void reader?.cancel().catch(() => {});
    }
    if (events) return undefined;
    if (id === undefined) return { type, text };
    if (type !== "application/json") throw new Failed(`the answer is not JSON, but ${type || "of no type"}`);
    const message = messageWith(id, text, unread);
    if (message === undefined) throw new Failed("the answer is not the answer to the call");
    return { type, text: message };
  }

  /** One more network error in a row. */
  #count(): void {
    if (++this.#lost >= LOST) this.stop("the server could not be reached three times in a row");
  }
}
