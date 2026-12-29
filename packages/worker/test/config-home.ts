// The fixture's homes /l and /h, whose token list and policies are in a KV
// namespace (test/fixture/main.ts), for worker.test.ts and hibernation.test.ts.

import { connect } from "node:net";
import { ulid } from "@caravanserai/core/ulid";
import { hashToken, type StandaloneConfig, type StaticToken } from "../../standalone/src";

type Structured = Record<string, any>;

export const edge = (subject: string, resource: string, action = "message") => ({ subject, action: `send:${action}`, resource });
/** The text of a policy document. */
export const doc = (edges: StandaloneConfig["edges"], limits?: StandaloneConfig["limits"]) => JSON.stringify({ edges, ...(limits && { limits }) });
/** Lets alice send a message to bob. */
export const P1 = doc([edge("alice", "bob")]);
/** Lets nobody do anything. */
export const P2 = doc([]);

/** A list with one token, `tok-{agent}`, for each agent. */
export const tokenList = (...agents: string[]): Promise<StaticToken[]> =>
  Promise.all(agents.map(async (agent) => ({ agent, sha256: await hashToken(`tok-${agent}`) })));

/** Two protocol versions: the MCP endpoint answers the older with a stream, the newer with JSON. */
export const VERSIONS = ["2025-11-25", "2026-07-28"] as const;
type Version = (typeof VERSIONS)[number];

/**
 * An `inbox` call at `mcp`, as a client of `version` makes it. `answer` comes
 * once all of the response has: `out` is what the tool gave, its answer or a
 * refusal, and undefined if the call failed.
 */
export function inboxCall(mcp: URL, board: string, token: string, args: object, version: Version = "2025-11-25") {
  const start = Date.now();
  let done = false;
  const meta = { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
  const params = { name: "inbox", arguments: { board, ...args }, ...(version === "2026-07-28" && { _meta: meta }) };
  const ask = async () => {
    const r = await fetch(mcp, {
      method: "POST",
      keepalive: false,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": version,
        ...(version === "2026-07-28" && { "mcp-method": "tools/call", "mcp-name": "inbox" }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
    const text = await r.text();
    done = true;
    // One event of a stream, or plain JSON.
    const body = JSON.parse(/^data: (\{.*)$/m.exec(text)?.[1] ?? text) as { result?: { structuredContent?: Structured } };
    return { status: r.status, type: r.headers.get("content-type"), text, ms: Date.now() - start, out: body.result?.structuredContent };
  };
  return { answer: ask(), done: () => done };
}

/** Waits until a board holds `count` calls. `sockets` is its test route of that name. */
export async function untilHeld(sockets: URL, count = 1): Promise<void> {
  for (const end = Date.now() + 10_000; ; await Bun.sleep(20)) {
    const open = (await (await fetch(sockets, { keepalive: false })).json()) as ({ held?: number } | null)[];
    const held = open.filter((s) => s?.held !== undefined).length;
    if (held === count) return;
    if (Date.now() > end) throw new Error(`the board holds ${held} calls, not ${count}`);
  }
}

/** The HTTP status a WebSocket upgrade is answered with. */
export function upgradeStatus(url: string): Promise<number> {
  const { hostname, port, pathname, search, host } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname);
    socket.on("error", reject);
    socket.once("data", (d) => {
      resolve(Number(d.toString().split(" ")[1]));
      socket.destroy();
    });
    socket.write(
      [`GET ${pathname}${search} HTTP/1.1`, `Host: ${host}`, "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", "", ""].join("\r\n"),
    );
  });
}

/** The home at `prefix` of the fixture at `base`. */
export function configHome(base: URL, prefix: "/l" | "/h") {
  const at = (path: string) => new URL(`${prefix}${path}`, base);
  // Each request on a connection of its own: workerd closes an idle one after
  // 15 seconds, and a request that is sent on it at that moment is lost.
  const ask = (path: string, init?: RequestInit) => fetch(at(path), { ...init, keepalive: false });
  const json = async <T>(path: string, init?: RequestInit) => (await (await ask(path, init)).json()) as T;

  const config = async (key: string, value: string | null) => {
    const r = await ask("/test/config", { method: "POST", body: JSON.stringify({ key, value }) });
    if (r.status !== 204) throw new Error(`config: ${r.status} ${await r.text()}`);
  };
  const policy = (board: string, text: string | null) => config(`policy:${board}`, text);
  const tryCreate = (board: string) => json<Structured>(`/test/boards?id=${board}`, { method: "POST" });
  const postBody = (board: string, route: "mcp" | "a2a", token: string, body: string | ReadableStream<Uint8Array>) =>
    ask(`/boards/${board}/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "a2a-version": "1.0" },
      body,
    });
  const post = (board: string, route: "mcp" | "a2a", token: string, method: string, params: object = {}) =>
    postBody(board, route, token, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  /** How often a token check read the token list. */
  const reads = () => json<number>("/test/reads");
  /** What a tool answers: its result or its refusal. */
  const call = async (board: string, token: string, name: string, args: object): Promise<Structured> => {
    const r = await post(board, "mcp", token, "tools/call", { name, arguments: args });
    const text = await r.text();
    // One event of a stream, or plain JSON.
    const body = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result?: { structuredContent?: Structured } };
    if (body.result?.structuredContent === undefined) throw new Error(`${name}: ${r.status} ${text}`);
    return body.result.structuredContent;
  };

  return {
    config,
    policy,
    tokens: async (...agents: string[]) => config("tokens", JSON.stringify(await tokenList(...agents))),
    tryCreate,
    /** A new board, whose policy document is `text`. */
    create: async (text: string) => {
      const board = ulid();
      await policy(board, text);
      const created = await tryCreate(board);
      if (created.error !== undefined) throw new Error(created.error);
      return { board };
    },
    post,
    postBody,
    reads,
    /**
     * A request whose body has come only by half, once its token was checked.
     * `finish` sends the rest, no sooner than `ms` after that, and gives the answer.
     */
    postHalf: async (board: string, route: "mcp" | "a2a", token: string, method: string, params: object = {}) => {
      const text = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const before = await reads();
      const answer = postBody(board, route, token, readable);
      await writer.write(new TextEncoder().encode(text.slice(0, 20)));
      for (const start = Date.now(); (await reads()) === before; await Bun.sleep(20)) {
        if (Date.now() - start > 10_000) throw new Error("the token was not checked before the body ended");
      }
      const checked = Date.now();
      return {
        finish: async (ms: number) => {
          await Bun.sleep(Math.max(0, checked + ms - Date.now()));
          await writer.write(new TextEncoder().encode(text.slice(20)));
          await writer.close();
          return answer;
        },
      };
    },
    call,
    /** alice sends a message, to bob if nobody else is named. */
    send: (board: string, message_id: string, recipient = "bob") =>
      call(board, "tok-alice", "send", { envelope: { v: 1, board, message_id, recipient, kind: "message", payload: {} } }),
    inbox: (board: string, token: string, args: object, version?: Version) => inboxCall(at(`/boards/${board}/mcp`), board, token, args, version),
    untilHeld: (board: string, count?: number) => untilHeld(at(`/test/boards/${board}/sockets`), count),
    wakeUrl: (board: string, agent: string, token = `tok-${agent}`) => `ws://${base.host}${prefix}/boards/${board}/partyline/wake/${agent}?v=1&token=${token}`,
    /** The requests that the last two token checks got. */
    checks: () => json<{ url: string; method: string; headers: Record<string, string>; cf?: object }[]>("/test/checks"),
    /** Ends the calls that wait on a board, with no token check. */
    reset: async (board: string) => {
      const r = await ask(`/test/boards/${board}/reset`, { method: "POST" });
      if (r.status !== 204) throw new Error(`reset: ${r.status} ${await r.text()}`);
    },
    /** What the Worker reported. */
    errors: () => json<{ during: string; message: string }[]>("/test/errors"),
    /** What the board's object reported, and how often it read its policy. */
    boardErrors: (board: string) => json<{ errors: { during: string; message: string }[]; reads: number }>(`/test/boards/${board}/errors`),
    /** Writes a row of the object's own table, or deletes it (null). */
    row: async (board: string, name: string, value: string | null) => {
      const r = await ask(`/test/boards/${board}/row`, { method: "POST", body: JSON.stringify({ name, value }) });
      if (r.status !== 204) throw new Error(`row: ${r.status} ${await r.text()}`);
    },
    /** Whether that table takes no policy document from now on. */
    full: async (board: string, full: boolean) => {
      const r = await ask(`/test/boards/${board}/full`, { method: "POST", body: JSON.stringify({ full }) });
      if (r.status !== 204) throw new Error(`full: ${r.status} ${await r.text()}`);
    },
    /** The policy document the object would wake on without its source. */
    keptPolicy: (board: string) => json<string | null>(`/test/boards/${board}/policy`),
    /** Wakes the object: `instance` is another one after each hibernation. */
    storage: (board: string) => json<{ tables: string[]; instance: string }>(`/test/boards/${board}/storage`),
  };
}
