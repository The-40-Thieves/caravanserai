// The board Durable Object (THE-1922): one SQLite-backed object per board,
// named by the board id. It runs the shared write path of core/board.ts on
// ctx.storage.sql inside transactionSync, keeps lease expiry on the agents
// Lifecycle job queue, and serves the board's wake events over partyline.
//
// The Worker (worker.ts) authenticates every caller and passes the agent id
// in as an RPC argument; nothing here reads identity from a request.

import { Board, type Committed, type Policy, type Store } from "@caravanserai/core/board";
import { Core, type SqlValue } from "@caravanserai/core";
import { ULID } from "@caravanserai/core/ulid";
import { Lifecycle, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { CLOSE, Hub, parseCursor } from "./hub";

type Json = Record<string, unknown>;
type Expiry = { at: number; card: string } | null;

/** The one job that expires leases: re-timed to the next lease on every change. */
const EXPIRY_JOB = "lease-expiry";
/** Delay before retrying a sweep that failed, so a broken board cannot spin. */
const RETRY_MS = 1_000;
/** Expiries per sweep before yielding to other work. */
const SWEEP_BATCH = 64;
/** The header the Worker sets on a partyline upgrade, after authenticating it. */
export const AGENT_HEADER = "x-caravanserai-agent";

export interface BoardObjectOptions<Env> {
  /** The compiled core (a wasm import under wrangler). Instantiated once per object. */
  wasm: WebAssembly.Module;
  /** Host policy for a board (THE-1924 supplies the standalone defaults). */
  policy: (board: string, env: Env) => Policy;
  /** Called for every failure the object handles on its own (expiry, cascades, wake). */
  onError?: (error: unknown, context: { board: string; during: string }) => void;
}

/** The RPC surface of a board object, as the Worker and deployments call it. */
export interface BoardRpc {
  create(): Promise<{ board: string; key: string }>;
  send(agent: string, envelope: unknown): Promise<Json>;
  inbox(agent: string, limit?: number): Promise<Json>;
  ack(agent: string, epoch: string, through: number): Promise<Json>;
  ready(agent: string, limit?: number): Promise<Json>;
  sweep(): Promise<Json>;
}

interface Open {
  board: Board;
  now: () => number;
}

/** How a settle pass ended, and when the expiry job should next run (null: no lease). */
interface Settled {
  state: "done" | "more" | "failed";
  at: number | null;
}

function refusal(error: string, message: string, status: number): Json {
  return { error, message, status };
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** A WebSocket upgrade refused the protocol's way: accepted, then closed with `code`. */
export function closedSocket(code: number, reason: string): Response {
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Make the board object class for a deployment. Export the result from the
 * Worker's entry module under the class name its wrangler config binds.
 */
export function boardObject<Env extends object = Cloudflare.Env>(options: BoardObjectOptions<Env>) {
  const report = options.onError ?? ((e, c) => console.error(`board ${c.board}: ${c.during} failed`, e));

  return class BoardObject extends DurableObject<Env> implements BoardRpc {
    readonly #lifecycle: Lifecycle<Env>;
    readonly #store: Store;
    readonly #hub: Hub;
    #open: Open | undefined;

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env);
      const sql = ctx.storage.sql;
      this.#store = {
        sql: (statement, params) => [...sql.exec(statement, ...params).raw()] as SqlValue[][],
        transaction: (fn) => ctx.storage.transactionSync(fn),
      };
      this.#hub = new Hub(this.#store, (channel) => ctx.getWebSockets(channel), {
        onError: (e) => report(e, { board: this.#name(), during: "wake" }),
      });
      // partyline's heartbeat, answered without waking the object.
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
      // The board's signing seed, written once by create() and never replaced.
      sql.exec("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
      // Lifecycle owns the alarm and its job queue; fetch and the socket
      // handlers below stay this class's own.
      this.#lifecycle = Lifecycle.install<Env>(this);
    }

    /** Create this board: a new signing seed, then the store. Refused if it exists. */
    async create(): Promise<{ board: string; key: string }> {
      await this.#lifecycle.start();
      const board = this.#name();
      if (this.#seed() !== undefined) throw new Error(`board ${board} already exists`);
      const seed = hex(crypto.getRandomValues(new Uint8Array(32)));
      this.#store.transaction(() => {
        this.#store.sql("INSERT INTO _cv_host (name, value) VALUES ('seed', ?)", [seed]);
      });
      let key: string;
      try {
        ({ key } = this.#load(seed));
      } catch (e) {
        // Leave nothing behind, so the board can be created again.
        this.#open = undefined;
        this.#store.transaction(() => this.#store.sql("DELETE FROM _cv_host WHERE name = 'seed'", []));
        throw e;
      }
      return { board, key };
    }

    async send(agent: string, envelope: unknown): Promise<Json> {
      return this.#with((o) => o.board.send(agent, envelope));
    }

    async inbox(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => o.board.read(limit === undefined ? { op: "inbox", agent } : { op: "inbox", agent, limit }));
    }

    async ack(agent: string, epoch: string, through: number): Promise<Json> {
      return this.#with((o) => o.board.write({ op: "ack", agent, epoch, through }));
    }

    async ready(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => o.board.read(limit === undefined ? { op: "ready", agent } : { op: "ready", agent, limit }));
    }

    /**
     * Expire every passed lease now, in as many batches as it takes, and
     * drain the cascades they queue. A host error if an expiry failed.
     */
    async sweep(): Promise<Json> {
      await this.#lifecycle.start();
      const opened = this.#opened();
      if (!opened.open) return opened.refused;
      const open = opened.open;
      let settled: Settled;
      do settled = this.#settle(open);
      while (settled.state === "more");
      await this.#schedule(settled.at);
      return settled.state === "done" ? { ok: {} } : { host_error: "lease expiry failed; see onError" };
    }

    /**
     * The partyline endpoint: `GET .../partyline/wake/{agent}?v=1&cursor=...`.
     * The Worker has already checked the token and that it names this agent.
     */
    async fetch(request: Request): Promise<Response> {
      await this.#lifecycle.start();
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected a WebSocket upgrade", { status: 426 });
      }
      const agent = request.headers.get(AGENT_HEADER);
      if (!agent) return closedSocket(CLOSE.unauthorized, "no agent");
      const opened = this.#opened();
      // 1011: a server error, which a client retries with backoff.
      if (!opened.open) return closedSocket("error" in opened.refused ? CLOSE.forbidden : 1011, "board unavailable");
      const params = new URL(request.url).searchParams;
      const v = params.get("v");
      if (v === null) return closedSocket(CLOSE.malformed, "v is required");
      if (v !== "1") return closedSocket(CLOSE.version, "protocol version not supported");
      const cursorText = params.get("cursor");
      const cursor = cursorText === null ? undefined : parseCursor(cursorText);
      if (cursorText !== null && !cursor) return closedSocket(CLOSE.malformed, "malformed cursor");

      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      // Tagged with the agent, so a publish finds exactly that agent's sockets.
      this.ctx.acceptWebSocket(server, [agent]);
      this.#hub.open(server, agent, cursor);
      return new Response(null, { status: 101, webSocket: client });
    }

    webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
      // The only client message is the heartbeat; the auto-response answers
      // it while the object sleeps, this while it is awake.
      if (message === "ping") ws.send("pong");
    }

    webSocketClose(ws: WebSocket, code: number): void {
      try {
        ws.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, "closing");
      } catch {
        // Already closed.
      }
    }

    webSocketError(): void {}

    /** Lifecycle startup: a crash can leave cascades queued and leases passed. */
    async onStart(): Promise<void> {
      // A throw here would fail every later call: report it instead, and let
      // the call that meets the broken board get a host error.
      let open: Open | undefined;
      try {
        open = this.#current();
      } catch (e) {
        report(e, { board: this.ctx.id.name ?? "?", during: "open" });
        return;
      }
      if (open) await this.#schedule(this.#settle(open).at);
    }

    /** The expiry job. Its outcome re-times it from the same state settle read. */
    async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome> {
      if (context.job.fn !== "expire") return undefined;
      const opened = this.#opened();
      // A board that cannot open now is looked at again later.
      if (!opened.open) return "host_error" in opened.refused ? { rescheduleAt: Date.now() + RETRY_MS } : undefined;
      const settled = this.#settle(opened.open);
      if (settled.state === "more") return "yield";
      return settled.at === null ? undefined : { rescheduleAt: settled.at };
    }

    #name(): string {
      const name = this.ctx.id.name;
      if (name === undefined || !ULID.test(name)) {
        throw new Error(`board objects are addressed by board id; got ${JSON.stringify(name)}`);
      }
      return name;
    }

    #seed(): string | undefined {
      const rows = this.#store.sql("SELECT value FROM _cv_host WHERE name = 'seed'", []);
      return rows[0]?.[0] as string | undefined;
    }

    /** The open board, loading it on first use after a wake; undefined if never created. */
    #current(): Open | undefined {
      if (this.#open) return this.#open;
      const seed = this.#seed();
      return seed === undefined ? undefined : this.#load(seed);
    }

    #load(seed: string): Open & { key: string } {
      const board = this.#name();
      if (!/^[0-9a-f]{64}$/.test(seed)) throw new Error(`board ${board} has a malformed signing seed`);
      const core = Core.fromModule(options.wasm);
      const policy = options.policy(board, this.env);
      const opened = core.call({ ...policy, sql: () => [] }, { op: "open", board, seed }) as { ok?: { key: string } };
      if (!opened.ok) throw new Error(`board ${board} did not open: ${JSON.stringify(opened)}`);
      const shell = new Board(core, this.#store, policy, {
        onCommit: (c) => this.#wake(c),
        onCommitError: (e) => report(e, { board, during: "wake" }),
      });
      const init = shell.init();
      if (!("ok" in init)) throw new Error(`board ${board} store refused: ${JSON.stringify(init)}`);
      const open = { board: shell, now: () => policy.now() };
      this.#open = open;
      return { ...open, key: opened.ok.key };
    }

    /** Publish each wake event of a committed write to its recipient's channel. */
    #wake(committed: Committed): void {
      for (const event of committed.wake) {
        const recipient = (event as { recipient?: unknown }).recipient;
        if (typeof recipient === "string") this.#hub.publish(recipient, event);
      }
    }

    /**
     * Run `task`, then expire passed leases, drain cascades and re-time the
     * expiry job. Each task runs synchronously, so two never interleave.
     */
    async #with(task: (o: Open) => Json): Promise<Json> {
      await this.#lifecycle.start();
      const opened = this.#opened();
      if (!opened.open) return opened.refused;
      const open = opened.open;
      let result: Json | undefined;
      let failure: { error: unknown } | undefined;
      try {
        result = task(open);
      } catch (error) {
        failure = { error };
      }
      // Whatever the task did, leases and cascades are settled and the
      // expiry job re-timed before the failure, if any, reaches the caller.
      await this.#schedule(this.#settle(open).at);
      if (failure) throw failure.error;
      return result!;
    }

    /** The open board, or the refusal or host error a call gets instead. */
    #opened(): { open: Open; refused?: undefined } | { open?: undefined; refused: Json } {
      try {
        const open = this.#current();
        return open ? { open } : { refused: refusal("wrong_board", `board ${this.#name()} is not hosted here`, 400) };
      } catch (e) {
        report(e, { board: this.ctx.id.name ?? "?", during: "open" });
        return { refused: { host_error: `board is unavailable: ${e instanceof Error ? e.message : String(e)}` } };
      }
    }

    /**
     * Expire passed leases (at most SWEEP_BATCH), drain cascades, and say
     * when the expiry job should run next.
     */
    #settle(open: Open): Settled {
      const now = open.now;
      let next: Expiry = null;
      try {
        const drained = open.board.drain();
        if (drained.error) throw new Error(`cascade failed: ${JSON.stringify(drained.error)}`);
        for (let i = 0; ; i++) {
          const r = open.board.read({ op: "next_expiry" });
          if (!("ok" in r)) throw new Error(`next_expiry failed: ${JSON.stringify(r)}`);
          next = r.ok as Expiry;
          if (!next || next.at > now()) break;
          // More passed leases than one batch: come back right away.
          if (i === SWEEP_BATCH) return { state: "more", at: now() };
          const expired = open.board.write({ op: "expire", card: next.card });
          if (!("ok" in expired)) throw new Error(`expire ${next.card} failed: ${JSON.stringify(expired)}`);
          // The core saw no passed lease (the clock and the row disagree):
          // do not spin on it; look again later.
          if (expired.ok === null) return { state: "failed", at: now() + RETRY_MS };
          const after = open.board.drain();
          if (after.error) throw new Error(`cascade failed: ${JSON.stringify(after.error)}`);
        }
      } catch (e) {
        report(e, { board: this.#name(), during: "lease expiry" });
        return { state: "failed", at: now() + RETRY_MS };
      }
      return { state: "done", at: next ? next.at : null };
    }

    /** Point the expiry job at `at`, or cancel it when no lease is held. */
    async #schedule(at: number | null): Promise<void> {
      const jobs = this.#lifecycle.jobs;
      const job = jobs.get(EXPIRY_JOB);
      try {
        if (at === null) {
          if (job) await jobs.cancel(EXPIRY_JOB);
        } else if (!job || job.time !== at) {
          await jobs.push({ fn: "expire", id: EXPIRY_JOB, time: at });
        }
      } catch (e) {
        report(e, { board: this.#name(), during: "lease expiry schedule" });
      }
    }
  };
}
