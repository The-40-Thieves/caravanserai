// What a host gives the conformance suite. Cases talk to a board only
// through its MCP tools, as agents do; the other members are test-only
// hooks each host's test fixture provides (policy knobs, a read-only dump of
// the board's store, and its wake stream).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AgentName, Knobs } from "./policy";
import { checkResult, inputCheck } from "./schemas";

// biome-ignore lint/suspicious/noExplicitAny: tool outputs are checked by the cases.
export type Out = Record<string, any>;

/** One tool call's result: `out` is the structuredContent (output or error object). */
export interface Call {
  error: boolean;
  out: Out;
}

export interface Agent {
  /** Whether the server's tool list has the argument: a home may lack one that was added later (spec section 15.2). */
  takes(tool: string, argument: string): boolean;
  call(tool: string, args: Record<string, unknown>): Promise<Call>;
  close(): Promise<void>;
}

/** A wake event (spec section 9.3). */
export interface WakeEvent {
  v: number;
  board: string;
  recipient: string;
  epoch: string;
  dseq: number;
  seq: number;
  kind: string;
  card?: string;
}

export interface Wake {
  /** Every event received so far, in arrival order. */
  readonly events: WakeEvent[];
  close(): void;
}

/** The board's store, read back for verification. */
export interface Dump {
  /** Canonical receipts including `sig`, ordered by seq. */
  receipts: string[];
  /** Canonical stored envelopes, same order and seq as `receipts`. */
  envelopes: string[];
}

export interface BoardHandle {
  readonly board: string;
  /** The board's key_id, as returned when the board was created. */
  readonly key: string;
  /** An MCP client authenticated as the agent. */
  agent(name: AgentName): Promise<Agent>;
  /** An MCP client presenting a raw bearer token (see TOKENS). */
  withToken(token: string): Promise<Agent>;
  /** Replace this board's policy knobs. Takes effect for the next write. */
  knobs(k: Knobs): Promise<void>;
  dump(): Promise<Dump>;
  /** Subscribe to the agent's wake events. Resolves once subscribed. */
  wake(agent: AgentName): Promise<Wake>;
  /** This home's locator (section 12.2). */
  readonly locator: string;
  /** The MCP endpoint agents of this board use at this home. */
  readonly mcp: URL;
  /** The board's A2A JSON-RPC endpoint at this home: `/boards/{board}/a2a`. */
  readonly a2a: URL;
  /** The board's A2A Agent Card at this home: `/boards/{board}/.well-known/agent-card.json`. */
  readonly agentCard: URL;
  /**
   * The newest home record this home serves (section 12.3), as canonical
   * JSON: over HTTPS at `/boards/{board}/home` without a token, or through
   * the host's own call where it has no HTTPS route.
   */
  home(): Promise<string>;
  /**
   * Move the board (section 12.4) to a fresh home of the same host kind,
   * the way its operator would, and return a handle on the new home: the
   * same board and key, this board's knobs, its own endpoint and locator.
   * This handle keeps pointing at the old home.
   */
  move(): Promise<BoardHandle>;

  // Optional hooks. A case that needs one is reported as skipped, not
  // passed, against a driver without it (optional.ts).

  /**
   * A bearer token for `agent` that this host's token check accepts for this
   * board and no other: a static token with `boards`, or one whose audience
   * is the board's resource. `boardToken` in policy.ts makes one that names
   * its board.
   */
  boardToken?(agent: AgentName): Promise<string>;
  /**
   * Call `seen` with each of the agent's wake events as the host publishes
   * it, before anything else the driver does with the event. A driver in the
   * host's process calls it from the host's own publish; one behind a socket
   * calls it from the socket's message handler. Resolves once subscribed.
   */
  onWake?(agent: AgentName, seen: (event: WakeEvent) => void): Promise<{ close(): void }>;
  /**
   * From the next write on, leave this board's cascades queued until it
   * moves. With `testPolicy` as the host's policy, its `admission` included,
   * set the `hold_cascades` knob.
   */
  holdCascades?(): Promise<void>;
}

/** The optional hooks: the members of BoardHandle a driver may leave out. */
export type OptionalHook = { [K in keyof BoardHandle]-?: undefined extends BoardHandle[K] ? K : never }[keyof BoardHandle];

/**
 * Their names, for a host whose own run must skip nothing: check that each
 * board handle has them all. (`satisfies`: a hook missing here is a type error.)
 */
export const OPTIONAL_HOOKS = Object.keys({ boardToken: true, onWake: true, holdCascades: true } satisfies Record<OptionalHook, true>) as OptionalHook[];

export interface HostDriver {
  /** "bun" or "durable-object", for test names. */
  readonly name: string;
  /** A fresh board with no knobs set. Every case uses its own board. */
  board(): Promise<BoardHandle>;
}

/**
 * An MCP client over Streamable HTTP. It checks every result against the
 * server's tool list and the spec's full schemas, and every call that the
 * server took against the tool's inputSchema.
 */
export async function mcpAgent(url: URL, token: string): Promise<Agent> {
  const c = new Client({ name: "conformance", version: "1" });
  let tools: Awaited<ReturnType<typeof c.listTools>>["tools"];
  let checkInput: ReturnType<typeof inputCheck>;
  try {
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    // Listing first makes the client check every result against its outputSchema.
    tools = (await c.listTools()).tools;
    checkInput = inputCheck(tools);
  } catch (e) {
    await c.close().catch(() => {});
    throw e;
  }
  return {
    takes: (tool, argument) => Object.hasOwn(tools.find((t) => t.name === tool)?.inputSchema.properties ?? {}, argument),
    async call(tool, args) {
      const r = await c.callTool({ name: tool, arguments: args });
      checkResult(tool, r.isError === true, r.structuredContent);
      if (r.isError !== true) checkInput(tool, args);
      return { error: r.isError === true, out: (r.structuredContent ?? {}) as Out };
    },
    close: () => c.close(),
  };
}

/** Retry `check` until it stops throwing, or rethrow its last error after `ms`. */
export async function eventually<T>(check: () => T | Promise<T>, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      return await check();
    } catch (e) {
      if (Date.now() > end) throw e;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

/** Wait a fixed time, for "nothing happens" checks. */
export const quiet = (ms = 300) => new Promise<void>((r) => setTimeout(r, ms));
