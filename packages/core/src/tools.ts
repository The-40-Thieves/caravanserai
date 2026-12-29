// The eleven MCP tools of spec section 11, independent of any transport: the
// tool list (names, descriptions and annotations from spec/tool-text.json,
// JSON Schemas from spec/schemas), the server instructions, and one call
// function that turns tool arguments into board calls and says after each
// refusal whether to repeat the call (spec/error-retry.json). A transport
// (mcp.ts for Bun, the Durable Object host for Workers) authenticates the
// caller and passes the agent id in.

import common from "../../../spec/schemas/common.schema.json";
import receipt from "../../../spec/schemas/receipt.schema.json";
import tools from "../../../spec/schemas/tools.schema.json";
import retries from "../../../spec/error-retry.json";
import text from "../../../spec/tool-text.json";
import { refuseBoardless } from "./board";
import { type Telemetry, traceTool } from "./telemetry";

type Json = Record<string, unknown>;

/** The arguments of `list_cards` besides the board. Without `role`, every card that `get_card` would show the agent. */
export interface CardListQuery {
  role?: "owner" | "reviewer" | "holder" | "ready";
  /** A card state, as shown: a card whose lease has passed is `submitted`. */
  state?: string;
  /** Only cards whose ID sorts after this one. */
  after?: string;
  /** 1 to 200, default 50. */
  limit?: number;
}

/**
 * A wait the caller of `inbox` asked for (spec section 11). A host may hold
 * the call while the agent has no delivery with a `dseq` above both its
 * cursor and `seen`, and answers with an ordinary page read after the wait.
 */
export interface InboxWait {
  /** How long to hold the answer at most, 1 to 50,000. The host may answer sooner. */
  ms: number;
  /** The highest `dseq` the caller has read. It never filters the page. */
  seen?: number;
  /** Ends the wait early: the caller has gone, say. */
  signal?: AbortSignal;
  /**
   * Whether the caller may still have the page (spec section 14). A host
   * calls it after it has held the call and before it reads the page, and
   * when the signal has fired before it could hold the call. It resolves to
   * the answer to give in place of the page (a refusal, say), or to undefined.
   */
  check?: () => Promise<Json | undefined>;
  /** Told for how long the host held the call: that is no time the host took to answer it. */
  waited?: (ms: number) => void;
}

/** What the tools need from a host. BoardHost implements it. */
export interface ToolHost {
  send(agent: string, envelope: unknown): Promise<Json>;
  /** `wait` is there only when the caller asked to wait. A host may ignore it and answer at once. */
  inbox(board: string, agent: string, limit?: number, wait?: InboxWait): Promise<Json>;
  ack(board: string, agent: string, epoch: string, through: number): Promise<Json>;
  ready(board: string, agent: string, limit?: number): Promise<Json>;
  getCard(board: string, agent: string, card: string): Promise<Json>;
  listCards(board: string, agent: string, query: CardListQuery): Promise<Json>;
  whoami(board: string, agent: string): Promise<Json>;
  /**
   * The new home's locator if `board` has moved away from this host
   * (section 12.4), else undefined. Optional: a transport that can ask
   * refuses calls to a moved board before the token check (section 10).
   */
  moved?(board: string): string | undefined | Promise<string | undefined>;
  /** Whether any board has moved away. Optional: without it, `moved` is asked for each board a call names. */
  anyMoved?(): boolean;
  /**
   * Where tool calls are counted and traced (telemetry.ts). Optional: spans
   * go to the global OpenTelemetry tracer, and nothing is counted, without it.
   */
  readonly telemetry?: Telemetry;
}

/**
 * The board an envelope names, or the refusal for one that names none. Every
 * caller that routes or checks an envelope by its board uses this, so all of
 * them read the same board from the same text.
 */
export function envelopeBoard(envelope: unknown): string | Json {
  let board: unknown;
  if (typeof envelope === "string") {
    try {
      board = (JSON.parse(envelope) as Json | null)?.board;
    } catch {
      return { error: "not_plain_json", message: "envelope is not plain JSON", details: { reason: "syntax" }, status: 400 };
    }
  } else if (envelope !== null && typeof envelope === "object" && !Array.isArray(envelope)) {
    board = (envelope as Json).board;
  }
  return typeof board === "string" ? board : refuseBoardless(envelope);
}

/**
 * `host` for a caller who may use only `boards`: a call that names another
 * is refused with `wrong_board` and never reaches it.
 */
export function onlyBoards(host: ToolHost, boards: readonly string[]): ToolHost {
  const on = async (board: string | Json, call: () => Promise<Json>): Promise<Json> => {
    if (typeof board !== "string") return board;
    if (boards.includes(board)) return call();
    return { error: "wrong_board", message: `board ${board} is not served at this resource`, status: 400 };
  };
  return {
    send: (agent, envelope) => on(envelopeBoard(envelope), () => host.send(agent, envelope)),
    inbox: (board, agent, limit, wait) => on(board, () => host.inbox(board, agent, limit, wait)),
    ack: (board, agent, epoch, through) => on(board, () => host.ack(board, agent, epoch, through)),
    ready: (board, agent, limit) => on(board, () => host.ready(board, agent, limit)),
    getCard: (board, agent, card) => on(board, () => host.getCard(board, agent, card)),
    listCards: (board, agent, query) => on(board, () => host.listCards(board, agent, query)),
    whoami: (board, agent) => on(board, () => host.whoami(board, agent)),
    ...(host.telemetry && { telemetry: host.telemetry }),
  };
}

/** An MCP tool result: the output or the error object as structuredContent. */
export interface ToolResult {
  structuredContent: Json;
  isError?: true;
}

/**
 * MCP's hints about a tool's effect. A call given again with the same
 * arguments is the same envelope, so every tool that writes is idempotent.
 * `send` and `transition` can end a card for good. openWorldHint is left at
 * its default, true: a board carries text that other agents wrote.
 */
export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

export interface ToolDefinition {
  name: ToolName;
  description: string;
  annotations: ToolHints;
  inputSchema: Json;
  outputSchema: Json;
}

export const TOOL_NAMES = ["send", "inbox", "ack", "ready", "get_card", "list_cards", "claim", "heartbeat", "transition", "link", "whoami"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Thrown for a host failure, which is not a protocol refusal: transports report it as an internal error. */
export class HostFailure extends Error {}

const FILES: Record<string, Json> = {
  "common.schema.json": common,
  "receipt.schema.json": receipt,
  "tools.schema.json": tools,
};

function pointer(doc: Json, path: string): Json {
  let node: unknown = doc;
  for (const part of path.split("/").filter(Boolean)) {
    node = (node as Json | undefined)?.[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  if (node === undefined || node === null || typeof node !== "object") throw new Error(`unresolved $ref ${path}`);
  return node as Json;
}

/**
 * Inline every $ref, so each tool schema stands alone: MCP clients get one
 * schema per tool and cannot fetch the spec's other files.
 */
function inline(node: unknown, file: string, seen: string[] = []): unknown {
  if (Array.isArray(node)) return node.map((n) => inline(n, file, seen));
  if (node === null || typeof node !== "object") return node;
  const obj = node as Json;
  if (typeof obj.$ref === "string") {
    const [target = "", frag = ""] = obj.$ref.split("#");
    const nextFile = target || file;
    const key = `${nextFile}#${frag}`;
    if (seen.includes(key)) throw new Error(`recursive $ref ${key}`);
    const doc = FILES[nextFile];
    if (!doc) throw new Error(`unknown schema file ${nextFile}`);
    const resolved = inline(frag ? pointer(doc, frag) : doc, nextFile, [...seen, key]) as Json;
    const { $ref: _, ...siblings } = obj;
    return { ...resolved, ...(inline(siblings, file, seen) as Json) };
  }
  const out: Json = {};
  for (const [k, v] of Object.entries(obj)) {
    // Per-file identifiers make no sense once inlined.
    if (k === "$id" || k === "$schema" || k === "$defs") continue;
    out[k] = inline(v, file, seen);
  }
  return out;
}

const TOOL_TEXT = text.tools as Record<ToolName, { description: string; annotations: ToolHints }>;

/**
 * What the MCP server tells a client's model when it connects (the
 * `instructions` of `initialize`): how to work on a board, then who it is.
 * `agent` and `board` are ids the caller has checked against the spec's
 * grammar. Give `board` where the endpoint serves only that one.
 */
export function serverInstructions(agent: string, board?: string): string {
  const identity = board === undefined ? text.identity : text.identity_on_board.replace("{board}", () => board);
  return [...text.instructions, "", identity.replace("{agent}", () => agent)].join("\n");
}

const DEFS = tools.$defs as Record<string, Json>;
const REFUSAL_SCHEMA = inline(DEFS.refusal, "tools.schema.json") as Json;

/**
 * The eleven tools, with their spec schemas inlined. A refusal also comes back
 * as structuredContent, and some MCP clients check that against outputSchema
 * too, so the advertised outputSchema is the tool's output or a refusal. Both
 * are short forms where the full schema is long: they accept all that the
 * full one accepts.
 */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = TOOL_NAMES.map((name) => {
  const output = DEFS[`${name}_output_advertised`] ?? DEFS[`${name}_output`];
  return {
    name,
    description: TOOL_TEXT[name].description,
    annotations: TOOL_TEXT[name].annotations,
    inputSchema: inline(DEFS[`${name}_input`], "tools.schema.json") as Json,
    outputSchema: { type: "object", anyOf: [inline(output, "tools.schema.json") as Json, REFUSAL_SCHEMA] },
  };
});

const KEYS: Record<ToolName, { required: string[]; optional: string[] }> = {
  send: { required: ["envelope"], optional: [] },
  inbox: { required: ["board"], optional: ["limit", "wait_ms", "seen"] },
  ack: { required: ["board", "epoch", "through"], optional: [] },
  ready: { required: ["board"], optional: ["limit"] },
  get_card: { required: ["board", "card_id"], optional: [] },
  list_cards: { required: ["board"], optional: ["role", "state", "after", "limit"] },
  claim: { required: ["board", "message_id", "card_id", "generation"], optional: ["lease_ms"] },
  heartbeat: { required: ["board", "message_id", "card_id", "lease_epoch"], optional: ["lease_ms"] },
  transition: { required: ["board", "message_id", "card_id", "generation", "to"], optional: ["lease_epoch", "awaiting", "reason"] },
  link: { required: ["board", "message_id", "card_id", "generation", "prerequisite"], optional: ["on_failure"] },
  whoami: { required: ["board"], optional: [] },
};

/** What an agent does after a refusal (spec section 10): repeat the call, correct it first, or not send it again. */
export type Retry = "same" | "changed" | "no";
const RETRIES: readonly unknown[] = ["same", "changed", "no"] satisfies Retry[];

/** An own member only: a policy chooses the name of a limit, and may call it `constructor`. */
function own<T>(from: Record<string, T> | undefined, name: string): T | undefined {
  return from !== undefined && Object.hasOwn(from, name) ? from[name] : undefined;
}

/** The class of a refusal, or undefined for a code that section 10 does not have. */
export function retryClass(code: string, details?: Json): Retry | undefined {
  const unless = own(retries.unless as unknown as Record<string, Record<string, Record<string, Retry>>>, code);
  for (const [member, values] of Object.entries(unless ?? {})) {
    const value = details?.[member];
    const other = typeof value === "string" ? own(values, value) : undefined;
    if (other !== undefined) return other;
  }
  return own(retries.codes as Record<string, Retry>, code);
}

/**
 * A refusal as a tool result: the spec error object (section 10), with
 * `details.retry`. One of the three classes that is there already stays, as
 * the home knows its own refusal best. The details given are not written to:
 * a host may answer with the same object again.
 */
function refusal(code: string, message: unknown, details: unknown): ToolResult {
  const body: Json = { error: code, message };
  if (details !== undefined) body.details = details;
  if (details === undefined || (details !== null && typeof details === "object" && !Array.isArray(details))) {
    const given = details as Json | undefined;
    const retry = retryClass(code, given);
    if (retry !== undefined && !RETRIES.includes(given?.retry)) body.details = { ...given, retry };
  }
  return { isError: true, structuredContent: body };
}

function badRequest(path: string, message: string): ToolResult {
  return refusal("bad_request", message, { path });
}

function isInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

/** Map a core response whose success is a committed write (or a replay) to the receipt output. */
function receiptResult(res: Json): ToolResult {
  if (typeof res.duplicate === "string") return { structuredContent: JSON.parse(res.duplicate) as Json };
  const ok = res.ok as { receipt?: unknown } | undefined;
  if (ok && typeof ok.receipt === "string") return { structuredContent: JSON.parse(ok.receipt) as Json };
  return plain(res);
}

/** Map a core response whose success is already the tool output. */
function plain(res: Json): ToolResult {
  // Without the shell's HTTP status, which `res` has beside the error object.
  if (typeof res.error === "string") return refusal(res.error, res.message, res.details);
  if ("ok" in res && res.ok !== null && typeof res.ok === "object") return { structuredContent: res.ok as Json };
  throw new HostFailure(typeof res.host_error === "string" ? res.host_error : `unexpected board response: ${JSON.stringify(res)}`);
}

/** A card ID (spec section 2), as the core's `is_id` checks it. */
const CARD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const isCardId = (v: unknown): v is string => typeof v === "string" && CARD_ID.test(v);
const CARD_ROLES: readonly unknown[] = tools.$defs.list_cards_input.properties.role.enum;
const CARD_STATES: readonly unknown[] = common.$defs.card_state.enum;

/** The longest wait an agent may ask `inbox` for, and so the longest a host holds a call. */
const MAX_WAIT_MS: number = tools.$defs.inbox_input.properties.wait_ms.maximum;

/** Copy only the members that were given: the spec never fills a default. */
function pick(args: Json, names: string[]): Json {
  const out: Json = {};
  for (const n of names) if (args[n] !== undefined) out[n] = args[n];
  return out;
}

/**
 * Run one tool call for an authenticated agent. Refusals come back as
 * `isError` results; a host failure throws HostFailure. Every call is
 * traced and counted through the host's telemetry. `hold` is what the
 * transport knows of a caller that waits: the host gets it with each wait.
 */
export function callTool(host: ToolHost, agent: string, name: string, rawArgs: unknown, hold?: Pick<InboxWait, "signal" | "check">): Promise<ToolResult> {
  return traceTool(host.telemetry, name, rawArgs, (waited) => runTool(host, agent, name, rawArgs, waited, hold));
}

async function runTool(host: ToolHost, agent: string, name: string, rawArgs: unknown, waited: (ms: number) => void, hold?: Pick<InboxWait, "signal" | "check">): Promise<ToolResult> {
  if (!(TOOL_NAMES as readonly string[]).includes(name)) return badRequest("name", `unknown tool ${name}`);
  const tool = name as ToolName;
  const args = (rawArgs ?? {}) as Json;
  if (typeof args !== "object" || Array.isArray(args)) return badRequest("", "tool arguments must be an object");

  // Only what is needed to build a call is checked here. Members that end up
  // in an envelope are checked by the core, which reports bad_envelope with
  // the envelope path, exactly as it would for the same envelope via send.
  const { required, optional } = KEYS[tool];
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !optional.includes(key)) return badRequest(key, `unknown argument ${key}`);
  }
  for (const key of required) {
    if (args[key] === undefined) return badRequest(key, `missing argument ${key}`);
  }
  if (tool !== "send" && typeof args.board !== "string") return badRequest("board", "board must be a string");
  if (args.limit !== undefined && !(isInt(args.limit) && args.limit >= 1 && args.limit <= 200)) {
    return badRequest("limit", "limit must be an integer from 1 to 200");
  }

  const board = args.board as string;
  const build = (kind: string, card: Json, payload: Json) =>
    host.send(agent, {
      v: 1,
      board,
      message_id: args.message_id,
      recipient: "@board",
      kind,
      card,
      payload,
    });

  switch (tool) {
    case "send":
      return receiptResult(await host.send(agent, args.envelope));
    case "inbox": {
      // Before the host, so that a bad value spends none of the agent's reads.
      const { wait_ms: ms, seen } = args;
      if (ms !== undefined && !(isInt(ms) && ms >= 0 && ms <= MAX_WAIT_MS)) {
        return badRequest("wait_ms", `wait_ms must be an integer from 0 to ${MAX_WAIT_MS}`);
      }
      if (seen !== undefined && !(isInt(seen) && seen >= 0)) return badRequest("seen", "seen must be a non-negative integer");
      const wait: InboxWait | undefined = ms ? { ...hold, ms, ...(seen !== undefined && { seen }), waited } : undefined;
      return plain(await host.inbox(board, agent, args.limit as number | undefined, wait));
    }
    case "ready":
      return plain(await host.ready(board, agent, args.limit as number | undefined));
    case "get_card":
      // Checked before the host, so that a bad ID spends none of the agent's reads.
      if (!isCardId(args.card_id)) return badRequest("card_id", "card_id is not a card ID");
      return plain(await host.getCard(board, agent, args.card_id));
    case "list_cards":
      // Before the host too, for the same reason.
      if (args.role !== undefined && !CARD_ROLES.includes(args.role)) return badRequest("role", "role must be owner, reviewer, holder or ready");
      if (args.state !== undefined && !CARD_STATES.includes(args.state)) return badRequest("state", "state must be a card state");
      if (args.after !== undefined && !isCardId(args.after)) return badRequest("after", "after is not a card ID");
      return plain(await host.listCards(board, agent, pick(args, ["role", "state", "after", "limit"])));
    case "whoami":
      return plain(await host.whoami(board, agent));
    case "ack": {
      if (typeof args.epoch !== "string") return badRequest("epoch", "epoch must be a string");
      if (!isInt(args.through) || args.through < 0) return badRequest("through", "through must be a non-negative integer");
      return plain(await host.ack(board, agent, args.epoch, args.through));
    }
    case "claim":
      return receiptResult(
        await build("card.claim", { id: args.card_id, generation: args.generation }, pick(args, ["lease_ms"])),
      );
    case "heartbeat":
      return receiptResult(
        await build("card.heartbeat", { id: args.card_id, lease_epoch: args.lease_epoch }, pick(args, ["lease_ms"])),
      );
    case "transition":
      return receiptResult(
        await build(
          "card.transition",
          { id: args.card_id, generation: args.generation, ...pick(args, ["lease_epoch"]) },
          pick(args, ["to", "awaiting", "reason"]),
        ),
      );
    case "link":
      return receiptResult(
        await build(
          "card.link",
          { id: args.card_id, generation: args.generation },
          pick(args, ["prerequisite", "on_failure"]),
        ),
      );
  }
}
