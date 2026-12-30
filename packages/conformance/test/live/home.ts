// A Bun home for the tests of the live run: two boards behind real HTTP, with
// the policy that the run asks for and seven made-up tokens. A fault makes
// the home break one rule: it sits in front of the real handlers, so all the
// rest is a real board.

import { Database } from "bun:sqlite";
import { homeHandler } from "@caravanserai/core/home";
import { BoardHost, type WakeSocket } from "@caravanserai/core/host";
import { mcpHandler } from "@caravanserai/core/mcp";
import { type TokenResult, type WakeData, wakeHandler } from "@caravanserai/core/wake";
import { wasmUrl } from "@caravanserai/core/wasm";
import { type EdgeRule, standalonePolicy } from "@caravanserai/standalone/policy";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type Call, type Role, Seen } from "../../src/live/agent";
import { homeUrlOf, wakeUrlOf } from "../../src/live/args";
import { Net } from "../../src/live/net";
import type { RunOptions } from "../../src/live/run";
import type { Tokens } from "../../src/live/secrets";
import { liveEdges } from "../../src/live/setup";

/** Whether the board core is built. In CI it must be. */
export const built = existsSync(wasmUrl);
if (!built && process.env.CI) throw new Error(`wasm module missing at ${wasmUrl.pathname}`);

export const IDS = { lead: "cv-lead", worker: "cv-worker", reviewer: "cv-reviewer", outsider: "cv-outsider" };

/** Made up, and good at these homes only. */
export const TOKENS: Required<Tokens> = {
  lead: "live-test-lead",
  worker: "live-test-worker",
  reviewer: "live-test-reviewer",
  outsider: "live-test-outsider",
  restricted: "live-test-restricted",
  badSubject: "live-test-bad-subject",
  failing: "live-test-failing",
};

export interface ToolCall {
  /** Whose token it came with. Undefined for the restricted one. */
  by: Role | undefined;
  tool: string;
  // biome-ignore lint/suspicious/noExplicitAny: a fault looks into the calls of its own check.
  args: Record<string, any>;
}

export type Answer = Call;

/** What the home has answered so far, for the faults. */
export interface Answered {
  /** Every receipt that a tool gave back, in order. */
  receipts: Answer["out"][];
}

/** One way to break a rule. It must act on nothing but the messages and cards of its own check: the guard, the marker card and the cleanup go through it too. */
export interface Fault {
  /** What the failure must say. */
  says: RegExp;
  /** A wrong policy. */
  edges?(rows: EdgeRule[]): EdgeRule[];
  /** The server reads a call wrongly. */
  request?(call: ToolCall): ToolCall;
  /** The server gives another answer than the board's. */
  answer?(real: Answer, call: ToolCall, answered: Answered): Answer | Promise<Answer>;
  /** The server answers the request itself, or takes it for another one. */
  http?(req: Request): Response | Request | undefined;
  /** The server answers a POST by its bytes. */
  body?(text: string): Response | undefined;
  /** Another tool list. */
  list?(tools: { name: string; inputSchema: object }[]): object[];
  /** Another home record. */
  record?(text: string): string;
  /** Other wake events in place of one. */
  wake?(event: Record<string, unknown>): object[];
  /** What the run is given besides. */
  options?: Partial<RunOptions>;
}

export interface LiveHome {
  url: URL;
  board: string;
  key: string;
  ticket: string;
  otherBoard: string;
  host: BoardHost;
  /** What a run against this home is given. */
  options(more?: Partial<RunOptions>): RunOptions;
  /** A client of its own, to set the board up or to look at it. */
  as(role: Role): Promise<Agent>;
  /** The stored receipts, read from the board's file. */
  receipts(): Record<string, unknown>[];
  close(): Promise<void>;
}

// Compiled once: it takes longer than all the rest of a home.
let core: Promise<WebAssembly.Module> | undefined;
const roles = new Map<string, Role>((["lead", "worker", "reviewer", "outsider"] as const).map((role) => [TOKENS[role], role]));

/** Start a home, with a fault if one is given. */
export async function liveHome(fault: Partial<Fault> = {}): Promise<LiveHome> {
  core ??= WebAssembly.compile(readFileSync(wasmUrl));
  const dir = mkdtempSync(join(tmpdir(), "caravanserai-live-"));
  const locator = (board: string) => `https://live.example/boards/${board}`;
  const edges = fault.edges?.(liveEdges(IDS)) ?? liveEdges(IDS);
  const host = await BoardHost.start({ dir, wasm: await core, locator, policy: () => standalonePolicy({ edges }), warn: () => {} });
  const { board, key } = await host.create();
  const { board: otherBoard } = await host.create();

  const authenticate = (token: string): TokenResult => {
    if (token === TOKENS.failing) throw new Error("the token check is out of order");
    if (token === TOKENS.badSubject) return "Not An Agent";
    if (token === TOKENS.restricted) return { agent: IDS.worker, boards: [board] };
    const role = roles.get(token);
    return role && IDS[role];
  };
  const endpoints = new Map([board, otherBoard].map((id) => [`/boards/${id}/mcp`, mcpHandler({ host, board: id, authenticate, onError: () => {} })]));
  const home = homeHandler(host, { onError: () => {} });
  const wake = wakeHandler({
    host: {
      moved: (id) => host.moved(id),
      has: (id) => host.has(id),
      unavailable: () => host.unavailable(),
      openWake: (id, agent, socket, cursor) => host.openWake(id, agent, faultyWake(socket), cursor),
      closeWake: (id, agent, socket) => host.closeWake(id, agent, faultyWake(socket)),
    },
    authenticate,
    onError: () => {},
  });

  // The host tells its sockets apart by identity, so each keeps one wrapper.
  const wakes = new WeakMap<WakeSocket, WakeSocket>();
  function faultyWake(socket: WakeSocket): WakeSocket {
    if (!fault.wake) return socket;
    let wrapped = wakes.get(socket);
    if (wrapped === undefined) {
      wrapped = {
        close: (code, reason) => socket.close(code, reason),
        send(text) {
          const frame = JSON.parse(text) as { t: string; seq: number; event: Record<string, unknown> };
          if (frame.t !== "event") return socket.send(text);
          return fault.wake!(frame.event).map((event) => socket.send(JSON.stringify({ ...frame, event }))).at(-1);
        },
      };
      wakes.set(socket, wrapped);
    }
    return wrapped;
  }

  const answered: Answered = { receipts: [] };
  /** The real endpoint behind the fault. */
  async function mcp(endpoint: (req: Request) => Promise<Response>, req: Request): Promise<Response> {
    if (req.method !== "POST") return endpoint(req);
    let body = await req.text();
    const own = fault.body?.(body);
    if (own) return own;
    const forward = () => endpoint(new Request(req.url, { method: "POST", headers: req.headers, body, signal: req.signal }));
    let rpc: { method?: string; params?: { name: string; arguments?: ToolCall["args"] } };
    try {
      rpc = JSON.parse(body);
    } catch {
      return forward();
    }
    if (rpc.method !== "tools/call" && rpc.method !== "tools/list") return forward();
    const by = roles.get(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    const call: ToolCall = { by, tool: rpc.params?.name ?? "", args: rpc.params?.arguments ?? {} };
    const read = fault.request?.(call) ?? call;
    // Otherwise the bytes stay as they came.
    if (read !== call) body = JSON.stringify({ ...rpc, params: { name: read.tool, arguments: read.args } });
    const response = await forward();
    if (response.status !== 200) return response;
    const text = await response.text();
    const same = () => new Response(text, response);
    const { result, ...message } = JSON.parse(text);
    if (result === undefined) return same();
    const answer = (result: object) => Response.json({ ...message, result });
    if (rpc.method === "tools/list") return fault.list ? answer({ ...result, tools: fault.list(result.tools) }) : same();
    const real: Answer = { error: result.isError === true, out: result.structuredContent };
    const given = (await fault.answer?.(real, call, answered)) ?? real;
    if (!given.error && typeof given.out.sig === "string") answered.receipts.push(given.out);
    if (given === real) return same();
    return answer({ content: [{ type: "text", text: JSON.stringify(given.out) }], structuredContent: given.out, ...(given.error && { isError: true }) });
  }

  const server = Bun.serve<WakeData, never>({
    port: 0,
    hostname: "127.0.0.1",
    // Longer than any hold.
    idleTimeout: 120,
    websocket: wake.websocket,
    async fetch(req, server) {
      const own = fault.http?.(req);
      if (own instanceof Response) return own;
      req = own ?? req;
      const stream = await wake.fetch(req, server);
      if (stream !== undefined) return stream ?? undefined;
      const record = await home(req);
      if (record) return fault.record && record.status === 200 ? new Response(fault.record(await record.text()), record) : record;
      const endpoint = endpoints.get(new URL(req.url).pathname);
      return endpoint ? mcp(endpoint, req) : new Response("not found", { status: 404 });
    },
  });
  const url = new URL(`http://127.0.0.1:${server.port}/boards/${board}/mcp`);

  const nets: Net[] = [];
  const clients: Agent[] = [];
  return {
    url,
    board,
    key,
    ticket: `caravanserai:1/${board}?key=${encodeURIComponent(key)}&home=${encodeURIComponent(locator(board))}`,
    otherBoard,
    host,
    // The events of this home are not lost, only late when the machine is slow.
    options: (more) => ({ limits: { wakeMs: 30_000 }, url, board, key, home: locator(board), tokens: TOKENS, otherBoard, homeUrl: homeUrlOf(url, board), wakeUrl: wakeUrlOf(url, board), ...fault.options, ...more }),
    async as(role) {
      const net = new Net([url.origin]);
      nets.push(net);
      const agent = new Agent(role, net, url, TOKENS[role], new Seen());
      clients.push(agent);
      await agent.connect();
      return agent;
    },
    receipts() {
      const db = new Database(join(dir, `${board}.sqlite`), { readonly: true });
      try {
        return (db.query("SELECT body FROM receipts ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body));
      } finally {
        db.close();
      }
    },
    async close() {
      for (const client of clients) await client.close();
      for (const net of nets) net.close();
      server.stop(true);
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
