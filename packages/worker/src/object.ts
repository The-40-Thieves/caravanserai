// The board Durable Object (THE-1922): one SQLite-backed object per board,
// named by the board id. It runs the shared write path of core/board.ts on
// ctx.storage.sql inside transactionSync, keeps lease expiry on the agents
// Lifecycle job queue, and serves the board's wake events over partyline.
//
// The Worker (worker.ts) authenticates every caller and passes the agent id
// in as an RPC argument; nothing here reads identity from a request.

import { Board, checkKey, type Committed, movedTo, type Policy, type Store, storedHomeRecord } from "@caravanserai/core/board";
import { Core, type Signer, type SqlValue } from "@caravanserai/core";
import { type HostLimits, rateLimited } from "@caravanserai/core/admission";
import { ULID } from "@caravanserai/core/ulid";
import { createSealKey, isSealKey, openSeed, SealError, sealKeyOf, sealSeed } from "@caravanserai/core/seal";
import { Lifecycle, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { CLOSE, Hub, parseCursor } from "@caravanserai/core/hub";
import type { BoardRpc } from "./rpc";
import { RETRY_MS, type Settled, settle } from "./settle";

export type { BoardRpc } from "./rpc";

type Json = Record<string, unknown>;

interface Open {
  board: Board;
  now: () => number;
  /** The policy's admission limits, for reads and wake streams. */
  admission?: HostLimits;
}

/** The one job that expires leases: re-timed to the next lease on every change. */
const EXPIRY_JOB = "lease-expiry";
/** The header the Worker sets on a partyline upgrade, after authenticating it. */
export const AGENT_HEADER = "x-caravanserai-agent";

export interface BoardObjectOptions<Env> {
  /** The compiled core (a wasm import under wrangler). Instantiated once per object. */
  wasm: WebAssembly.Module;
  /** Host policy for a board. Standalone defaults: `standalonePolicy` in @caravanserai/standalone. */
  policy: (board: string, env: Env) => Policy;
  /**
   * The receipt signer (spec section 14), when the deployment holds board
   * keys itself instead of a seed in each object. Boards created with it
   * record its key and refuse to open under any other; boards created
   * without it keep their seed.
   */
  signer?: (board: string, env: Env) => Signer;
  /** Called for every failure the object handles on its own (expiry, cascades, wake). */
  onError?: (error: unknown, context: { board: string; during: string }) => void;
  /**
   * Called with an operator warning: today, a board that moved while its
   * seed is still in the object (F-11). Default: `console.warn`. Never given
   * the seed.
   */
  warn?: (message: string, context: { board: string }) => void;
}

/** A board's key row in `_cv_host`. */
type Identity = { name: "seed" | "key"; value: string };

function refusal(error: string, message: string, status: number): Json {
  return { error, message, status };
}

/** The section 10 refusal of a board that has committed `board.move`. */
export function movedRefusal(board: string, home: string): Json {
  return { error: "moved", message: `board ${board} has moved`, details: { home }, status: 409 };
}

const REFUSED = "caravanserai refused ";

/**
 * A refusal or host error from the core, or an operator call the object
 * will not do, thrown out of an operator RPC (move, import, releaseKey,
 * home). RPC carries an error's message, not its class, so the refusal is
 * in the message: `parseRefusal` reads it back.
 */
function refused(during: string, response: Json): Error {
  return new Error(`${REFUSED}${during}: ${JSON.stringify(response)}`);
}

/** The refusal an operator RPC threw (see `refused`), or undefined for any other error. */
export function parseRefusal(error: unknown): { during: string; response: Json } | undefined {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  const m = message === undefined ? null : /^caravanserai refused ([^:]+): (\{.*\})$/s.exec(message);
  if (!m) return undefined;
  try {
    return { during: m[1]!, response: JSON.parse(m[2]!) as Json };
  } catch {
    return undefined;
  }
}

/** A failure inside the import transaction, carried out of it to roll it back. */
class ImportRefused extends Error {
  constructor(readonly response: Json) {
    super("import refused");
  }
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** 64 lowercase hex digits (a stored seed) back to bytes. */
function unhex(text: string): Uint8Array {
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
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
  const warn = options.warn ?? ((m) => console.warn(m));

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
      // The board's key: its signing seed ('seed') or the key id of the
      // host's signer ('key'). Written once by create() and never replaced.
      sql.exec("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
      // Lifecycle owns the alarm and its job queue; fetch and the socket
      // handlers below stay this class's own.
      this.#lifecycle = Lifecycle.install<Env>(this);
    }

    /** Create this board: its key (a new seed, or the signer's), then the store. Refused if it exists. */
    async create(): Promise<{ board: string; key: string }> {
      await this.#lifecycle.start();
      const board = this.#name();
      if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) throw new Error(`board ${board} already exists`);
      const identity: Identity = options.signer
        ? { name: "key", value: options.signer(board, this.env).keyId }
        : { name: "seed", value: hex(crypto.getRandomValues(new Uint8Array(32))) };
      this.#store.transaction(() => {
        this.#store.sql("INSERT INTO _cv_host (name, value) VALUES (?, ?)", [identity.name, identity.value]);
      });
      let key: string;
      try {
        ({ key } = this.#load(identity));
      } catch (e) {
        // Leave nothing behind, so the board can be created again. The key
        // is the only row to remove: #load fails before init, or init fails
        // and its transaction rolls back. The checkKey after init cannot
        // throw here: a new board has no receipts to compare against.
        this.#open = undefined;
        this.#store.transaction(() => this.#store.sql("DELETE FROM _cv_host WHERE name IN ('seed', 'key')", []));
        throw e;
      }
      return { board, key };
    }

    async send(agent: string, envelope: unknown): Promise<Json> {
      return this.#with((o) => o.board.send(agent, envelope));
    }

    async inbox(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "inbox", agent } : { op: "inbox", agent, limit }));
    }

    async ack(agent: string, epoch: string, through: number): Promise<Json> {
      return this.#with((o) => o.board.write({ op: "ack", agent, epoch, through }));
    }

    async ready(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "ready", agent } : { op: "ready", agent, limit }));
    }

    async cards(agent: string, query: { card?: string; state?: string; after_updated?: number; after?: string; limit?: number }): Promise<Json> {
      return this.#with((o) => o.board.read({ op: "cards", agent, ...query }));
    }

    async hosted(): Promise<boolean> {
      return this.#identity() !== undefined || movedTo(this.#store) !== undefined;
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
      // Unpaced: the caller asked for everything now.
      do settled = this.#settle(open, false);
      while (settled.state === "more");
      await this.#schedule(settled.at);
      return settled.state === "done" ? { ok: {} } : { host_error: "lease expiry failed; see onError" };
    }

    /**
     * Where this board has moved to (section 12.4), or null. Read from the
     * store alone, without loading the key or the core, so the Worker can
     * ask before its token check on every request.
     */
    async moved(): Promise<string | null> {
      return movedTo(this.#store) ?? null;
    }

    /**
     * The board's newest home record (section 12.3), canonical JSON; null
     * for a board that is not hosted here. A live board signs its first one
     * for `locator`, this home's address; a moved board serves the stored
     * record naming its new home, without its key.
     */
    async home(locator: string): Promise<string | null> {
      const stored = movedTo(this.#store) === undefined ? undefined : storedHomeRecord(this.#store);
      if (stored !== undefined) return stored;
      await this.#lifecycle.start();
      const opened = this.#opened();
      if (!opened.open) {
        if (opened.refused.error === "wrong_board") return null;
        throw refused("home record", opened.refused);
      }
      const res = opened.open.board.homeRecord(locator);
      const record = (res.ok as { record?: unknown } | undefined)?.record;
      if (typeof record !== "string") throw refused("home record", res);
      return record;
    }

    /**
     * Make the key a board moving here is sealed to (section 12.4 step 3,
     * F-11) and return its public half, `x25519:<base64url>`, for the old
     * home's move(). The private half stays in this object until import()
     * succeeds. Repeating it returns the same key. Refused for a board this
     * object already holds.
     */
    async prepareImport(): Promise<string> {
      await this.#lifecycle.start();
      const board = this.#name();
      if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) {
        throw refused("prepare import", { error: "exists", message: `board ${board} already exists` });
      }
      const existing = this.#importSecret();
      if (existing !== undefined) return sealKeyOf(existing);
      const { secret } = await createSealKey();
      // Another call may have stored a key while this one made its own:
      // the first stored wins, and every call returns that one.
      this.#store.transaction(() => this.#store.sql("INSERT OR IGNORE INTO _cv_host (name, value) VALUES ('import_key', ?)", [secret]));
      return sealKeyOf(this.#importSecret()!);
    }

    /** The secret prepareImport() made, if any. */
    #importSecret(): string | undefined {
      const row = this.#store.sql("SELECT value FROM _cv_host WHERE name = 'import_key'", [])[0];
      return row === undefined ? undefined : String(row[0]);
    }

    /**
     * Move the board to `locator` (section 12.4): drain the cascade queue,
     * commit `board.move` as this home's last write, then export the board
     * for the new home. `from` is this home's own locator: a move to it is
     * refused. From here on this object refuses every call with `moved`,
     * keeps no lease timer and closes its wake sockets. `to` is the new
     * home's key from its prepareImport(): the board's seed is returned as
     * `sealedSeed`, sealed to it, never in plaintext (F-11). A board that
     * keeps a seed refuses to move without `to`, before anything commits;
     * with a host signer it is not needed. Call `releaseKey` once the new
     * home has imported the board.
     *
     * Repeated for the locator the board already moved to, while its key
     * is still here, it commits nothing and exports the board again, so an
     * operator whose export failed can retry. Any other locator is refused
     * with `moved`; after `releaseKey` the export is gone for good.
     */
    async move(locator: string, from?: string, to?: string): Promise<{ export: string; record: string; sealedSeed?: string }> {
      await this.#lifecycle.start();
      const board = this.#name();
      const moving = movedTo(this.#store);
      if (moving !== undefined && moving !== locator) throw refused("move", movedRefusal(board, moving));
      const seed = this.#identity();
      let sealedSeed: string | undefined;
      if (seed?.name === "seed") {
        if (!isSealKey(to)) {
          throw refused("move", {
            error: "bad_request",
            message: `moving board ${board} needs the new home's key from its prepareImport(), to seal the board's seed to`,
          });
        }
        // Sealed before board.move commits: a key that is well formed but
        // cannot be sealed to (the zero point, say) leaves the board here.
        try {
          sealedSeed = await sealSeed(unhex(seed.value), to, board, locator);
        } catch (e) {
          if (e instanceof SealError) throw refused("move", { error: "bad_request", message: e.message });
          throw e;
        }
      }
      const already = movedTo(this.#store);
      if (already !== undefined) {
        if (already !== locator) throw refused("move", movedRefusal(board, already));
        const identity = this.#identity();
        if (identity === undefined) {
          throw refused("move", {
            error: "key_released",
            message: `board ${board} has moved and this home has released its key: it cannot be exported again`,
          });
        }
        const record = storedHomeRecord(this.#store);
        if (record === undefined) throw refused("move", { host_error: `moved board ${board} has no home record` });
        // Opened only to export; every other call still sees the move.
        let open: Open;
        try {
          open = this.#load(identity);
        } finally {
          this.#open = undefined;
        }
        return this.#export(open, record, identity, sealedSeed);
      }
      const opened = this.#opened();
      if (!opened.open) throw refused("move", opened.refused);
      const identity = this.#identity();
      const moved = opened.open.board.move(locator, from);
      const record = (moved.ok as { record?: unknown } | undefined)?.record;
      if (typeof record !== "string") throw refused("move", moved);
      // The move committed: whatever follows, this home serves no more writes.
      this.#open = undefined;
      await this.#schedule(null);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(CLOSE.forbidden, "board moved");
        } catch {
          // Already closed.
        }
      }
      return this.#export(opened.open, record, identity, sealedSeed);
    }

    async #export(
      open: Open,
      record: string,
      identity: Identity | undefined,
      sealedSeed: string | undefined,
    ): Promise<{ export: string; record: string; sealedSeed?: string }> {
      const exported = open.board.exportBoard();
      if (!("ok" in exported)) throw refused("export", exported);
      if (identity?.name === "seed") {
        // Until releaseKey, two homes can sign for the board (F-11).
        const board = this.#name();
        try {
          const home = movedTo(this.#store);
          warn(
            `board ${board} has moved to ${home}, but this object still holds its seed. Call releaseKey once the new home has committed its first write.`,
            { board },
          );
        } catch (e) {
          // The move has committed: a failing read of the new home, a
          // failing warning, or a failing report
          // of it, must not lose the export.
          try {
            report(e, { board, during: "warn" });
          } catch {
            // Nothing left to tell.
          }
        }
      }
      return {
        export: JSON.stringify(exported.ok),
        record,
        ...(sealedSeed !== undefined && { sealedSeed }),
      };
    }

    /**
     * Take in a board moved here from another home: create it with its
     * seed (or, with none, this deployment's signer key), then verify and
     * load `exportText` as its home at `locator`. `sealedSeed` is the seed
     * as the old home's move() sealed it to this object's prepareImport()
     * key; it opens only for this board and `locator`. Refused, it leaves
     * nothing behind but the import key: the key row, the store and the
     * import roll back together. On success the import key is deleted.
     */
    async import(board: string, exportText: string, locator: string, sealedSeed?: string): Promise<{ board: string; key: string; record: string }> {
      await this.#lifecycle.start();
      if (board !== this.#name()) {
        throw refused("import", { error: "wrong_board", message: `board object ${this.#name()} cannot import board ${board}` });
      }
      if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) {
        throw refused("import", { error: "exists", message: `board ${board} already exists` });
      }
      let identity: Identity;
      if (sealedSeed !== undefined) {
        const secret = this.#importSecret();
        if (secret === undefined) {
          throw refused("import", { error: "no_key", message: `board ${board} has no import key here: call prepareImport before the old home's move` });
        }
        let seed: Uint8Array;
        try {
          seed = await openSeed(sealedSeed, secret, board, locator);
        } catch (e) {
          if (e instanceof SealError) throw refused("import", { error: "bad_request", message: e.message });
          throw e;
        }
        identity = { name: "seed", value: hex(seed) };
      }
      else if (options.signer) identity = { name: "key", value: options.signer(board, this.env).keyId };
      else throw refused("import", { error: "no_key", message: `importing board ${board} needs its sealed seed` });
      let loaded: Open & { key: string; record: string };
      try {
        loaded = this.#store.transaction(() => {
          // Another import may have finished while this one opened the seal.
          if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) {
            throw new ImportRefused({ error: "exists", message: `board ${board} already exists` });
          }
          this.#store.sql("INSERT INTO _cv_host (name, value) VALUES (?, ?)", [identity.name, identity.value]);
          const open = this.#load(identity);
          const imported = open.board.importBoard(exportText, locator);
          const record = (imported.ok as { record?: unknown } | undefined)?.record;
          if (typeof record !== "string") throw new ImportRefused(imported);
          // The board has its key: the key it was sealed to is spent.
          this.#store.sql("DELETE FROM _cv_host WHERE name = 'import_key'", []);
          return { ...open, record };
        });
      } catch (e) {
        this.#open = undefined;
        throw e instanceof ImportRefused ? refused("import", e.response) : e;
      }
      // Leases came with the board: time the expiry job for them.
      await this.#schedule(this.#settle(loaded).at);
      return { board, key: loaded.key, record: loaded.record };
    }

    /**
     * Delete this home's copy of the board's seed (section 12.4, step 5),
     * once the new home holds the board. Refused on a board that has not
     * moved. A host signer's key id is not secret and stays.
     */
    async releaseKey(): Promise<void> {
      if (movedTo(this.#store) === undefined) {
        throw refused("release", { error: "not_moved", message: `board ${this.#name()} has not moved; its key stays` });
      }
      this.#open = undefined;
      this.#store.transaction(() => this.#store.sql("DELETE FROM _cv_host WHERE name = 'seed'", []));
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
      // Too many streams for this agent: 1013, try again later.
      if (opened.open.admission?.wake(this.ctx.getWebSockets(agent).length)) return closedSocket(1013, "too many wake streams");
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
      // More to do: right away, or when the cascade pacer allows.
      if (settled.state === "more") return settled.at !== null && settled.at > Date.now() ? { rescheduleAt: settled.at } : "yield";
      return settled.at === null ? undefined : { rescheduleAt: settled.at };
    }

    #name(): string {
      const name = this.ctx.id.name;
      if (name === undefined || !ULID.test(name)) {
        throw new Error(`board objects are addressed by board id; got ${JSON.stringify(name)}`);
      }
      return name;
    }

    #identity(): Identity | undefined {
      const rows = this.#store.sql("SELECT name, value FROM _cv_host WHERE name IN ('seed', 'key')", []);
      if (rows.length > 1) throw new Error(`board ${this.#name()} has both a seed and a signer key`);
      const row = rows[0];
      return row === undefined ? undefined : ({ name: row[0], value: row[1] } as Identity);
    }

    /** The open board, loading it on first use after a wake; undefined if never created. */
    #current(): Open | undefined {
      // A moved board never opens again: its key may already be gone.
      if (movedTo(this.#store) !== undefined) return undefined;
      if (this.#open) return this.#open;
      const identity = this.#identity();
      return identity === undefined ? undefined : this.#load(identity);
    }

    #load(identity: Identity): Open & { key: string } {
      const board = this.#name();
      let policy = options.policy(board, this.env);
      let open: Record<string, string>;
      if (identity.name === "seed") {
        if (!/^[0-9a-f]{64}$/.test(identity.value)) throw new Error(`board ${board} has a malformed signing seed`);
        open = { seed: identity.value };
      } else {
        const signer = options.signer?.(board, this.env);
        if (!signer) throw new Error(`board ${board} was created with a signer, and none is configured`);
        if (signer.keyId !== identity.value) {
          throw new Error(`board ${board} signer key ${signer.keyId} is not the board key ${identity.value}`);
        }
        policy = { ...policy, sign: (m) => signer.sign(m) };
        open = { key: identity.value };
      }
      const core = Core.fromModule(options.wasm);
      const opened = core.call({ ...policy, sql: () => [] }, { op: "open", board, ...open }) as { ok?: { key: string } };
      if (!opened.ok) throw new Error(`board ${board} did not open: ${JSON.stringify(opened)}`);
      const shell = new Board(core, this.#store, policy, {
        onCommit: (c) => this.#wake(c),
        onCommitError: (e) => report(e, { board, during: "wake" }),
        id: board,
        pacer: policy.admission?.pacer(board),
      });
      const init = shell.init();
      if (!("ok" in init)) throw new Error(`board ${board} store refused: ${JSON.stringify(init)}`);
      checkKey(board, opened.ok.key, shell.lastReceipt());
      const loaded: Open = { board: shell, now: () => policy.now(), admission: policy.admission };
      this.#open = loaded;
      return { ...loaded, key: opened.ok.key };
    }

    /**
     * Publish each wake event of a committed write to its recipient's channel.
     * This runs synchronously inside the write's call, with no await between
     * the board's transaction and the hub's, so Durable Objects' write
     * coalescing commits both together: an object that stops in between
     * keeps neither. A publish that throws is reported and loses only the
     * hint (spec 9.3); the agent still reads the write from its inbox.
     */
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
        const home = movedTo(this.#store);
        if (home !== undefined) {
          this.#open = undefined;
          return { refused: movedRefusal(this.#name(), home) };
        }
        const open = this.#current();
        return open ? { open } : { refused: refusal("wrong_board", `board ${this.#name()} is not hosted here`, 400) };
      } catch (e) {
        report(e, { board: this.ctx.id.name ?? "?", during: "open" });
        return { refused: { host_error: `board is unavailable: ${e instanceof Error ? e.message : String(e)}` } };
      }
    }

    /** One settle pass (settle.ts), its failures reported as lease expiry. */
    #settle(open: Open, paced = true): Settled {
      return settle(open, (e) => report(e, { board: this.#name(), during: "lease expiry" }), paced);
    }

    /** A read refused by the board's read limit, or undefined to go ahead. */
    #limitRead(open: Open, agent: string): Json | undefined {
      const limited = open.admission?.read(this.#name(), agent);
      return limited ? rateLimited(limited) : undefined;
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
