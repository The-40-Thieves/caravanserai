// One signed-in agent of the live run. It calls the board's tools through the
// SDK's client, waits when the server says so, and keeps what it saw.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Value } from "@caravanserai/jcs";
import retries from "../../../../spec/error-retry.json";
import type { Call, Out } from "../driver";
import { checkShape } from "../schemas";
import { H } from "../verify";
import { SUITE_VERSION } from "../version";
import type { Row } from "./chain";
import type { Net } from "./net";
import { Failed, messageOf, NotChecked } from "./outcome";

export type { Call, Out } from "../driver";

export type Role = "lead" | "worker" | "reviewer" | "outsider";

/** The states that end a card. */
export const TERMINAL: readonly unknown[] = ["completed", "failed", "canceled", "rejected"];
/** The most pages read of a tool list. The spec has eleven tools, and a server may have more. */
const TOOL_PAGES = 10;
/** The least wait before a call that a limit refused is repeated, whatever the server says. */
const LEAST_PAUSE_MS = 20;
/** HTTP answers of a host or a proxy in trouble. They say nothing about the rules. */
export const TROUBLE = [429, 502, 503, 504];
/** The same for a call with a good token: that has run out, or the board has moved. */
export const NO_ANSWER = [401, 408, 409, ...TROUBLE];

/** What a refusal tells the agent to do next (section 10), as the table of the spec has it. Undefined for a code that is not in it. */
export function retryClass(out: Out): string | undefined {
  const { codes, unless } = retries as { codes: Record<string, string>; unless: Record<string, Record<string, Record<string, string>>> };
  if (!Object.hasOwn(codes, out.error)) return undefined;
  for (const [member, values] of Object.entries(unless[out.error] ?? {})) {
    const value = out.details?.[member];
    if (typeof value === "string" && Object.hasOwn(values, value)) return values[value];
  }
  return codes[out.error];
}

/** The tools that answer with a receipt. */
const COMMITS = ["send", "claim", "heartbeat", "transition", "link"];

/** The envelope that `tool` makes of `args` (section 11), as the board stores it. A member that is not given is undefined. */
function envelopeOf(tool: string, args: Record<string, unknown>, sender: string): Out {
  if (tool === "send") return { ...(args.envelope as object), sender };
  const { board, message_id, card_id: id, generation, lease_epoch, ...payload } = args;
  return { v: 1, board, sender, recipient: "@board", message_id, kind: `card.${tool}`, card: { id, generation, lease_epoch }, payload };
}

/** `text`, or only its length when no code and no `retry` of the spec is as long. */
const brief = <T extends string | undefined>(text: T): T | string => (text === undefined || text.length <= 40 ? text : `a text of ${text.length} characters`);

/** What the agents of a run have seen. A server can make its answers long, so only what the checks need is kept. */
export class Seen {
  /** Every receipt, with the hash of its envelope. The envelopes themselves are not kept. */
  readonly rows: Row[] = [];
  /** Every refusal by a tool: its code, its `retry`, and the one that the table has for it. */
  readonly refusals: { tool: string; error: string; retry: string | undefined; wanted: string | undefined }[] = [];
  /** The highest `seq` of any receipt. */
  last = 0;
  /** The `seq` of the run's first write. From there on every receipt should be seen. */
  began = 0;
  /** Whether the server has let an agent of the run move the board. */
  moved = false;
  /** The cards that may be there and are not known to be over. */
  readonly open = new Set<string>();

  /** `sender` is about to call `tool`. Returns what keeps the answer. */
  asks(sender: string, tool: string, args: Record<string, unknown> | undefined): (call: Call) => Promise<void> {
    const envelope = args && COMMITS.includes(tool) ? envelopeOf(tool, args, sender) : undefined;
    const { kind, card, payload } = envelope ?? {};
    const made = kind === "card.create" && !this.open.has(card?.id);
    // Without an answer nobody knows whether the card is there.
    if (made) this.open.add(card?.id);
    return async ({ error, out }) => {
      if (error) {
        this.refusals.push({ tool, error: brief(out.error as string), retry: brief(out.details?.retry as string | undefined), wanted: retryClass(out) });
        if (made) this.open.delete(card?.id);
        return;
      }
      if (kind === "board.move") this.moved = true;
      if (kind === "card.transition" && TERMINAL.includes(payload?.to)) this.open.delete(card?.id);
      if (tool === "inbox") for (const item of out.items as { receipt: Out; envelope: Out }[]) await this.#row(item.receipt, item.envelope);
      if (COMMITS.includes(tool)) await this.#row(out, envelope);
    };
  }

  async #row(receipt: Out, envelope: Out | undefined): Promise<void> {
    this.last = Math.max(this.last, receipt.seq);
    // Text that has no canonical bytes has no hash. The check that sent it says what it thinks of that.
    const hash = envelope && (await H(JSON.parse(JSON.stringify(envelope)) as Value).catch(() => undefined));
    this.rows.push({ receipt: receipt as Value, ...(hash !== undefined && { envelope: hash }) });
  }
}

/** An HTTP answer that says nothing about the rules. */
export class HttpTrouble extends NotChecked {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super("not_reached", message);
  }
}

/** The server refused the connection itself, with an HTTP status. */
export class HttpRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What is read of a tool result. */
interface Result {
  isError?: unknown;
  structuredContent?: unknown;
}

export interface CallOptions {
  /** `false`: a refusal by a limit is an answer like any other. */
  waits?: false;
}

export class Agent {
  /** The agent ID that `whoami` gives. Set by the run. */
  id = "";
  /** Its inbox cursor when the run began, as `whoami` gives it. */
  start = 0;
  /** What it has read of its inbox, by `dseq`. */
  readonly deliveries = new Map<number, { epoch: string; seq: number; kind: string; card?: string }>();
  /** How long the check that runs may still wait for limits, in ms. The run gives each check its own. */
  pace: { left: number };
  /** When its last request went out (`performance.now`), and how long the answer took in ms. The waits for a limit are not in it. */
  asked = 0;
  took = 0;
  readonly #client: Client;
  readonly #transport: StreamableHTTPClientTransport;
  /** The arguments of each tool, and whether the list has more pages than were read. */
  #tools: { found: Map<string, object>; more: boolean } | undefined;
  #raws = 0;

  constructor(
    readonly role: Role,
    readonly net: Net,
    readonly url: URL,
    readonly token: string,
    readonly seen: Seen,
  ) {
    this.pace = { left: net.limits.limitMs };
    // A schema that the server sends is never compiled: its pattern could block this process.
    this.#client = new Client(
      { name: "caravanserai-conformance", version: SUITE_VERSION },
      { jsonSchemaValidator: { getValidator: () => (input) => ({ valid: true, data: input as never, errorMessage: undefined }) } },
    );
    this.#transport = new StreamableHTTPClientTransport(url, {
      fetch: net.fetch,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      reconnectionOptions: { initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
    });
  }

  /** The SDK's own limit, a little above the one of the network guard, which says more. */
  #timeout(holdMs = 0): { timeout: number } {
    return { timeout: 2 * this.net.limits.callMs + holdMs + 5_000 };
  }

  /** Begin the MCP session. Throws HttpRefusal when the server refuses it. */
  async connect(): Promise<void> {
    try {
      await this.#client.connect(this.#transport, this.#timeout());
    } catch (e) {
      if (e instanceof StreamableHTTPError && (e.code ?? 0) > 0) throw new HttpRefusal(e.code!, `HTTP ${e.code}: ${e.message}`);
      throw e;
    }
  }

  /** Whether the server's tool list has the argument (section 15.2). */
  async takes(tool: string, argument: string): Promise<boolean> {
    if (this.#tools === undefined) {
      const found = new Map<string, object>();
      let cursor: string | undefined;
      let page = 0;
      do {
        const list = await this.#client.listTools(cursor === undefined ? undefined : { cursor }, this.#timeout()).catch((e) => this.#trouble("the tool list", e));
        for (const { name, inputSchema } of list.tools) found.set(name, inputSchema.properties ?? {});
        cursor = list.nextCursor;
      } while (cursor !== undefined && ++page < TOOL_PAGES);
      this.#tools = { found, more: cursor !== undefined };
    }
    const properties = this.#tools.found.get(tool);
    if (properties === undefined && this.#tools.more) throw new NotChecked("not_reached", `${tool} is not on the first ${TOOL_PAGES} pages of the tool list`);
    return Object.hasOwn(properties ?? {}, argument);
  }

  /** Call a tool. Throws Failed for an answer that does not fit the spec. */
  call(tool: string, args: Record<string, unknown>, options?: CallOptions): Promise<Call> {
    const hold = typeof args.wait_ms === "number" ? Math.max(0, args.wait_ms) : 0;
    return this.#patiently(options, async () => {
      const keep = this.seen.asks(this.id, tool, args);
      const result = await this.#client.callTool({ name: tool, arguments: args }, undefined, this.#timeout(hold)).catch((e) => this.#trouble(tool, e));
      return this.#answer(tool, args, result as Result, keep);
    });
  }

  /**
   * Call a tool with arguments that are JSON text, which goes out as it is.
   * An error of HTTP or of JSON-RPC comes back as a `message`.
   */
  async raw(tool: string, args: string, options?: CallOptions): Promise<{ status: number; call?: Call; message?: string }> {
    let last: { status: number; message?: string } | undefined;
    const call = await this.#patiently(options, async () => {
      const id = `raw-${++this.#raws}`;
      const { status, text } = await this.net.post(this.url, `{"jsonrpc":"2.0","id":"${id}","method":"tools/call","params":{"name":${JSON.stringify(tool)},"arguments":${args}}}`, this.#headers());
      last = { status };
      if (status !== 200) last.message = text;
      const { result, error } = status === 200 ? (JSON.parse(text) as { result?: Result; error?: { message?: unknown } }) : {};
      if (error !== undefined) last.message = String(error?.message);
      return result === undefined ? undefined : this.#answer(tool, undefined, result, this.seen.asks(this.id, tool, undefined));
    });
    return { ...last!, ...(call && { call }) };
  }

  /** What the transport puts on each request. */
  #headers(): Record<string, string> {
    const { sessionId, protocolVersion } = this.#transport;
    return {
      authorization: `Bearer ${this.token}`,
      ...(sessionId !== undefined && { "mcp-session-id": sessionId }),
      ...(protocolVersion !== undefined && { "mcp-protocol-version": protocolVersion }),
    };
  }

  /** Repeat a call for as long as a limit refuses it and waiting helps. */
  async #patiently<T extends Call | undefined>({ waits }: CallOptions = {}, ask: () => Promise<T>): Promise<T> {
    const { pauseMs } = this.net.limits;
    for (;;) {
      this.asked = performance.now();
      const call = await ask();
      this.took = performance.now() - this.asked;
      if (waits === false || !call?.error || call.out.error !== "rate_limited" || retryClass(call.out) !== "same") return call;
      const asked = Number(call.out.details?.retry_after_ms);
      const wait = Math.min(pauseMs, Math.max(LEAST_PAUSE_MS, Number.isFinite(asked) ? asked : 1_000));
      if (wait > this.pace.left) throw new NotChecked("not_reached", "the server kept answering rate_limited");
      this.pace.left -= wait;
      await this.net.sleep(wait);
    }
  }

  /** A tool result, once it is known to fit the spec. */
  async #answer(tool: string, args: Record<string, unknown> | undefined, result: Result, keep: (call: Call) => Promise<void>): Promise<Call> {
    const error = result.isError === true;
    try {
      checkShape(tool, error, result.structuredContent);
    } catch (e) {
      throw new Failed(messageOf(e));
    }
    const call: Call = { error, out: result.structuredContent as Out };
    const { limit = 50 } = args ?? {};
    const list: unknown[] | undefined = error ? undefined : ({ inbox: call.out.items, ready: call.out.cards, list_cards: call.out.cards } as Record<string, unknown[]>)[tool];
    if (list && list.length > (limit as number)) throw new Failed(`${tool} with a limit of ${limit} gave ${list.length}`);
    await keep(call);
    if (tool === "inbox" && !error) for (const { dseq, envelope, receipt } of call.out.items) this.deliveries.set(dseq, { epoch: call.out.epoch, seq: receipt.seq, kind: envelope.kind, card: envelope.card?.id });
    return call;
  }

  /** An error of the client in the words of a check. */
  #trouble(what: string, e: unknown): never {
    if (e instanceof Failed || e instanceof NotChecked) throw e;
    if (e instanceof StreamableHTTPError && (e.code ?? 0) > 0) {
      const message = `${what}: the server answered with HTTP ${e.code}: ${e.message}`;
      throw NO_ANSWER.includes(e.code!) ? new HttpTrouble(e.code!, message) : new Failed(message);
    }
    throw new Failed(`${what}: the answer is no result: ${messageOf(e)}`);
  }

  /** End the session, if the server has them, and the client. */
  async close(): Promise<void> {
    await this.#transport.terminateSession().catch(() => {});
    await this.#client.close().catch(() => {});
  }
}
