// The board Durable Object (THE-1922): one SQLite-backed object per board,
// named by the board id. It runs the shared write path of core/board.ts on
// ctx.storage.sql inside transactionSync, keeps lease expiry on the agents
// Lifecycle job queue, and serves the board's wake events over partyline.
//
// The Worker (worker.ts) authenticates every caller and passes the agent id
// in as an RPC argument, or in a header of a request that it makes itself (a
// wake stream, an `inbox` call that waits). No header of a client gets here.

import { Board, checkKey, type Committed, movedTo, type Policy, type PolicySource, type Store, storedHomeRecord } from "@caravanserai/core/board";
import { Core, type Signer, type SqlValue } from "@caravanserai/core";
import { type HostLimits, rateLimited } from "@caravanserai/core/admission";
import { exportSize } from "@caravanserai/core/export-size";
import { nothingNew } from "@caravanserai/core/hold";
import type { CardListQuery } from "@caravanserai/core/tools";
import { ULID } from "@caravanserai/core/ulid";
import { createSealKey, isSealKey, maxExportOf, openSeed, SealError, sealKeyOf, sealSeed, withMaxExport } from "@caravanserai/core/seal";
import { Lifecycle, type LifecycleJobContext, type LifecycleJobOutcome } from "agents/lifecycle";
import { DurableObject } from "cloudflare:workers";
import { CLOSE, Hub, parseCursor } from "@caravanserai/core/hub";
import { checkMaxExport } from "./export-size";
import { HOLD_HEADER, type HeldAsk } from "./held";
import { limited } from "./limits";
import type { BoardRpc } from "./rpc";
import { RETRY_MS, type Settled, settle } from "./settle";
import { checkMaxAge, PolicyKeeper } from "./stored-policy";
import { attach, attachHeld, checkWakeStream, expiryMs, live, nextExpiry, waiting } from "./wake-expiry";

export type { PolicySource } from "@caravanserai/core/board";
export type { BoardRpc } from "./rpc";

type Json = Record<string, unknown>;

interface Open {
  board: Board;
  now: () => number;
  /** The board's admission limits, for reads, wake streams and `inbox` calls that wait. */
  admission?: HostLimits;
  hub: Hub;
}

/** The one job that expires leases: re-timed to the next lease on every change. */
const EXPIRY_JOB = "lease-expiry";
/** The one job that closes wake sockets whose token has expired or whose life is over: timed to the earliest. */
const WAKE_JOB = "wake-expiry";
/** The longest the wake job waits: it looks again then, so no token's expiry sets an alarm out of range. */
const WAKE_JOB_MAX_MS = 24 * 60 * 60 * 1_000;
/** The headers the Worker sets on a partyline upgrade, after authenticating it: the agent, */
export const AGENT_HEADER = "x-caravanserai-agent";
/** and when its token expires (seconds since the Unix epoch), if it does. */
export const EXPIRES_HEADER = "x-caravanserai-expires";

export interface BoardObjectOptions<Env> {
  /** The compiled core (a wasm import under wrangler). Instantiated once per object. */
  wasm: WebAssembly.Module;
  /**
   * Host policy for a board. Standalone defaults: `standalonePolicy` in
   * @caravanserai/standalone. A policy without `admission` gets the
   * hosted defaults (HOSTED_LIMITS in @caravanserai/core/admission).
   *
   * A function is asked once each time the object loads its board, so its
   * rules change with a deploy. A source (`storedPolicy` in
   * @caravanserai/standalone) gives a document kept outside the code. The
   * object reads it again when a call comes and the last read is older than
   * `maxAgeMs`. If a read fails or the document has a mistake, the last good
   * one that this board has read stays in force, through hibernation too; a
   * board that never had one does not open.
   */
  policy: ((board: string, env: Env) => Policy) | PolicySource<Env>;
  /**
   * The longest a wake stream stays open, in milliseconds. The object then
   * closes it with 1012, and the client connects again with its cursor and
   * its token is checked again. So the stream of a token that is no longer
   * accepted ends. Default 600,000 (10 minutes); null for no limit. Keep it
   * above 10 seconds: the daemon waits longer and longer between streams
   * that end sooner.
   */
  wakeStreamMs?: number | null;
  /**
   * `false` leaves a policy without `admission` unlimited. To change the
   * limits instead, give the policy an `Admission` of its own.
   */
  admission?: false;
  /**
   * The largest export `move` hands over and `import` is meant for, in
   * bytes: a board whose export would be larger refuses to move.
   * `prepareImport` puts it in the key it returns, so a board's old home,
   * on either host, refuses the move too. Default 8 MiB, which the memory
   * of both homes' objects can carry; at most 31 MiB, since one RPC call
   * or answer carries 32 MiB. Raise it only for a new home with memory to
   * import it.
   */
  maxExportBytes?: number;
  /**
   * The receipt signer (spec section 14), when the deployment holds board
   * keys itself instead of a seed in each object. Boards created with it
   * record its key and refuse to open under any other; boards created
   * without it keep their seed.
   */
  signer?: (board: string, env: Env) => Signer;
  /**
   * Called for every failure the object handles on its own (expiry,
   * cascades, wake). With a policy source, `during` is "policy refresh" when
   * a read failed and an earlier policy decides on, "policy load" when there
   * is none, so the board's calls fail, and "policy store" when the object
   * could not keep a good document for its next wake; it goes on trying, and
   * says so once for each document.
   */
  onError?: (error: unknown, context: { board: string; during: string }) => void;
  /**
   * Called with an operator warning: today, a board that moved while its
   * seed is still in the object (F-11). Default: `console.warn`. Never given
   * the seed.
   */
  warn?: (message: string, context: { board: string }) => void;
}

/** The class of a deployment's board objects. */
export interface BoardObjectClass<Env> {
  new (ctx: DurableObjectState, env: Env): DurableObject<Env> & BoardRpc;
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

/**
 * No policy is in force: the source gave none, and the object has none from
 * before. Already reported with its cause, which can quote the document, so
 * the message a caller may see does not say it.
 */
class NoPolicy extends Error {
  constructor(board: string) {
    super(`board ${board} has no policy in force; see onError`);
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
export function boardObject<Env extends object = Cloudflare.Env>(options: BoardObjectOptions<Env>): BoardObjectClass<Env> {
  const onError: NonNullable<typeof options.onError> = options.onError ?? ((e, c) => console.error(`board ${c.board}: ${c.during} failed`, e));
  /** An `onError` that throws is not heard: it must not fail a startup, or a call whose write has committed. */
  const report: typeof onError = (e, c) => {
    try {
      onError(e, c);
    } catch {
      // Nobody is left to tell.
    }
  };
  const warn = options.warn ?? ((m) => console.warn(m));
  const maxExport = checkMaxExport(options.maxExportBytes);
  const wakeStreamMs = checkWakeStream(options.wakeStreamMs);
  const policyOf = typeof options.policy === "function" ? options.policy : undefined;
  const source = typeof options.policy === "function" ? undefined : options.policy;
  const maxAgeMs = checkMaxAge(source?.maxAgeMs);

  return class BoardObject extends DurableObject<Env> implements BoardRpc {
    readonly #lifecycle: Lifecycle<Env>;
    readonly #store: Store;
    #open: Open | undefined;
    /** Keeps the policy in step with the source; undefined when the policy is a function. */
    readonly #keeper: PolicyKeeper | undefined;
    /** The policy document the store is known to hold: null for none, undefined before the first look after a wake. */
    #kept: string | null | undefined;
    /** The document in force, while the store has not taken it, and when it was last tried. */
    #unkept: { text: string; at: number } | undefined;

    constructor(ctx: DurableObjectState, env: Env) {
      super(ctx, env);
      const sql = ctx.storage.sql;
      this.#store = {
        sql: (statement, params) => [...sql.exec(statement, ...params).raw()] as SqlValue[][],
        transaction: (fn) => ctx.storage.transactionSync(fn),
      };
      // partyline's heartbeat, answered without waking the object.
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
      // No table is made here: anyone can ask for a board that does not
      // exist, and that must store nothing.
      // Lifecycle owns the alarm and its job queue; fetch and the socket
      // handlers below stay this class's own.
      this.#lifecycle = Lifecycle.install<Env>(this);
      this.#keeper =
        source &&
        new PolicyKeeper({
          read: () => source.read(this.#name(), this.env),
          open: (text) => source.open(text, this.#name()),
          maxAgeMs,
          stored: () => this.#storedPolicy(),
          report: (e, during) => report(e, { board: this.#name(), during }),
        });
    }

    /** Create this board: its key (a new seed, or the signer's), then the store. Refused if it exists. */
    async create(): Promise<{ board: string; key: string }> {
      await this.#lifecycle.start();
      const board = this.#name();
      const absent = () => {
        if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) throw new Error(`board ${board} already exists`);
      };
      absent();
      if (this.#keeper) {
        await this.#keeper.refresh();
        // Another create may have finished during the read.
        absent();
        if (!this.#keeper.policy) throw new NoPolicy(board);
      }
      const identity: Identity = options.signer
        ? { name: "key", value: options.signer(board, this.env).keyId }
        : { name: "seed", value: hex(crypto.getRandomValues(new Uint8Array(32))) };
      try {
        // In one transaction, so a failure leaves nothing behind and the
        // board can be created again.
        const { key } = this.#store.transaction(() => {
          this.#hostRow("INSERT", identity.name, identity.value);
          this.#insertPolicy();
          return this.#load(identity);
        });
        this.#kept = this.#keeper?.text;
        return { board, key };
      } catch (e) {
        this.#open = undefined;
        throw e;
      }
    }

    async send(agent: string, envelope: unknown): Promise<Json> {
      return this.#with((o) => o.board.send(agent, envelope));
    }

    async inbox(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => this.#readInbox(o, agent, limit));
    }

    #readInbox(o: Open, agent: string, limit?: number): Json {
      return this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "inbox", agent } : { op: "inbox", agent, limit });
    }

    /**
     * An `inbox` call that waits (held.ts): the page as JSON if it has to be
     * answered now, or else a socket that stays open for as long as the call
     * is to be held. The read and the socket are one synchronous task, so a
     * delivery is in the page or closes the socket.
     */
    async #holdInbox({ agent, limit, ms, seen }: HeldAsk): Promise<Response> {
      let client: WebSocket | undefined;
      const page = await this.#with((o) => {
        const page = this.#readInbox(o, agent, limit);
        if (!nothingNew(this.#store, agent, page, seen)) return page;
        const calls = this.#waiting(agent);
        // At the limit the oldest ends, as on the Bun host: its client may have given up on it.
        while (o.admission?.hold && !o.admission.hold(calls.length)) {
          const oldest = calls.shift();
          if (!oldest) return page;
          oldest.close(1000, "a later call");
        }
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1], [agent]);
        attachHeld(pair[1], calls, Date.now(), ms);
        client = pair[0];
        return page;
      });
      return client ? new Response(null, { status: 101, webSocket: client }) : Response.json(page);
    }

    async ack(agent: string, epoch: string, through: number): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.write({ op: "ack", agent, epoch, through }));
    }

    async ready(agent: string, limit?: number): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "ready", agent } : { op: "ready", agent, limit }));
    }

    async getCard(agent: string, card: string): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read({ op: "get_card", agent, card_id: card }));
    }

    async listCards(agent: string, query: CardListQuery): Promise<Json> {
      // `query` first, so that nothing in it can replace the agent or the operation.
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read({ ...query, op: "list_cards", agent }));
    }

    async whoami(agent: string): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read({ op: "whoami", agent }));
    }

    async cards(agent: string, query: { card?: string; state?: string; after_updated?: number; after?: string; limit?: number }): Promise<Json> {
      return this.#with((o) => this.#limitRead(o, agent) ?? o.board.read({ op: "cards", agent, ...query }));
    }

    async hosted(): Promise<boolean> {
      return this.#identity() !== undefined || movedTo(this.#store) !== undefined;
    }

    /**
     * Expire every passed lease now, in as many batches as it takes, and
     * drain the cascades they queue. A host error if an expiry failed.
     */
    async sweep(): Promise<Json> {
      await this.#ready();
      const opened = this.#opened();
      if (!opened.open) return opened.refused;
      const open = opened.open;
      let settled: Settled;
      // Unpaced: the caller asked for everything now.
      do settled = this.#settle(open, false);
      while (settled.state === "more");
      await this.#schedule(EXPIRY_JOB, settled.at);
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
     * record naming its new home, without its key. With no `locator` only a
     * record already signed is served: the first one fixes the board's home,
     * so it is never signed for an address nobody configured.
     */
    async home(locator?: string): Promise<string | null> {
      const left = () => (movedTo(this.#store) === undefined ? undefined : storedHomeRecord(this.#store));
      const stored = left();
      if (stored !== undefined) return stored;
      await this.#ready();
      // The board may have moved during the waits.
      const since = left();
      if (since !== undefined) return since;
      const opened = this.#opened();
      if (!opened.open) {
        if (opened.refused.error === "wrong_board") return null;
        throw refused("home record", opened.refused);
      }
      if (locator === undefined) {
        const record = storedHomeRecord(this.#store);
        if (record !== undefined) return record;
        throw refused("home record", { error: "no_origin", message: `board ${this.#name()} has no home record yet, and this deployment has no \`origin\` to sign one for` });
      }
      const res = opened.open.board.homeRecord(locator);
      const record = (res.ok as { record?: unknown } | undefined)?.record;
      if (typeof record !== "string") throw refused("home record", res);
      return record;
    }

    /**
     * Make the key a board moving here is sealed to (section 12.4 step 3,
     * F-11) and return its public half for the old home's move(), with the
     * largest export this home takes: `x25519:<base64url>;max-export=<bytes>`.
     * The private half stays in this object until import() succeeds.
     * Repeating it returns the same key. Refused for a board this object
     * already holds.
     */
    async prepareImport(): Promise<string> {
      await this.#lifecycle.start();
      const board = this.#name();
      if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) {
        throw refused("prepare import", { error: "exists", message: `board ${board} already exists` });
      }
      const existing = this.#importSecret();
      if (existing !== undefined) return withMaxExport(sealKeyOf(existing), maxExport);
      const { secret } = await createSealKey();
      // Another call may have stored a key while this one made its own:
      // the first stored wins, and every call returns that one.
      this.#store.transaction(() => this.#hostRow("INSERT OR IGNORE", "import_key", secret));
      return withMaxExport(sealKeyOf(this.#importSecret()!), maxExport);
    }

    /** The secret prepareImport() made, if any. */
    #importSecret(): string | undefined {
      if (!this.#hasHostTable()) return undefined;
      const row = this.#store.sql("SELECT value FROM _cv_host WHERE name = 'import_key'", [])[0];
      return row === undefined ? undefined : String(row[0]);
    }

    /**
     * Move the board to `locator` (section 12.4): drain the cascade queue,
     * commit `board.move` as this home's last write, then export the board
     * for the new home. `from` is this home's own locator: a move to it is
     * refused. From here on this object refuses every call with `moved`,
     * keeps no lease timer, closes its wake sockets and ends the `inbox`
     * calls that wait. `to` is the new
     * home's key from its prepareImport(): the board's seed is returned as
     * `sealedSeed`, sealed to it, never in plaintext (F-11). A board that
     * keeps a seed refuses to move without `to`, before anything commits;
     * with a host signer it is not needed. A board whose export would be
     * larger than `maxExportBytes`, or than the new home's key says it
     * takes, refuses to move, also before the move commits. Call `releaseKey` once the new home has imported the board.
     *
     * Repeated for the locator the board already moved to, while its key
     * is still here, it commits nothing and exports the board again, so an
     * operator whose export failed can retry. Any other locator is refused
     * with `moved`; after `releaseKey` the export is gone for good.
     */
    async move(locator: string, from?: string, to?: string): Promise<{ export: string; record: string; sealedSeed?: string }> {
      const reads = this.#keeper?.reads;
      await this.#lifecycle.start();
      const board = this.#name();
      const moving = movedTo(this.#store);
      if (moving !== undefined && moving !== locator) throw refused("move", movedRefusal(board, moving));
      // A board that has moved is loaded once more for its export, and needs a policy for that.
      await (moving === undefined ? this.#refreshPolicy(reads) : this.#keeper?.refresh(reads));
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
        } catch (e) {
          throw e instanceof NoPolicy ? refused("move", { host_error: e.message }) : e;
        } finally {
          this.#open = undefined;
        }
        return this.#export(open, record, identity, sealedSeed);
      }
      const opened = this.#opened();
      if (!opened.open) throw refused("move", opened.refused);
      const identity = this.#identity();
      // The queued cascades commit before the move (section 12.4), so they
      // are part of the export. None waits until the move below.
      const drained = opened.open.board.drain();
      if (drained.error) throw refused("move", drained.error);
      this.#checkExportSize(maxExportOf(to));
      const moved = opened.open.board.move(locator, from);
      const record = (moved.ok as { record?: unknown } | undefined)?.record;
      if (typeof record !== "string") throw refused("move", moved);
      // The move committed: whatever follows, this home serves no more writes.
      this.#open = undefined;
      await this.#schedule(EXPIRY_JOB, null);
      await this.#schedule(WAKE_JOB, null);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(CLOSE.forbidden, "board moved");
        } catch {
          // Already closed.
        }
      }
      return this.#export(opened.open, record, identity, sealedSeed);
    }

    /** Refuse to move a board whose export could not be handed over, or is more than the new home takes. */
    #checkExportSize(theirs = Infinity): void {
      const { sql } = this.ctx.storage;
      const max = Math.min(maxExport, theirs);
      const size = exportSize((statement) => sql.exec(statement).raw() as Iterable<SqlValue[]>, max);
      if (size <= max) return;
      const whose = theirs < maxExport ? "its new home takes" : "this home hands over in one answer";
      throw refused("move", {
        error: "export_too_large",
        message: `board ${this.#name()} stays here: its export is over ${max} bytes, the most ${whose} (boardObject's maxExportBytes)`,
        details: { limit: max },
      });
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
          report(e, { board, during: "warn" });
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
      if (this.#keeper) {
        await this.#keeper.refresh();
        if (!this.#keeper.policy) throw refused("import", { host_error: new NoPolicy(board).message });
      }
      let loaded: Open & { key: string; record: string };
      try {
        loaded = this.#store.transaction(() => {
          // Another import may have finished while this one opened the seal or read the policy.
          if (this.#identity() !== undefined || movedTo(this.#store) !== undefined) {
            throw new ImportRefused({ error: "exists", message: `board ${board} already exists` });
          }
          this.#hostRow("INSERT", identity.name, identity.value);
          this.#insertPolicy();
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
      this.#kept = this.#keeper?.text;
      // Leases came with the board: time the expiry job for them.
      await this.#schedule(EXPIRY_JOB, this.#settle(loaded).at);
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
     * And the Worker's own upgrade for an `inbox` call that waits.
     */
    async fetch(request: Request): Promise<Response> {
      const ask = request.headers.get(HOLD_HEADER);
      if (ask !== null) return this.#holdInbox(JSON.parse(ask) as HeldAsk);
      // A stream's life counts from here, right after the token check, and not from the end of the waits below.
      const until = wakeStreamMs === null ? undefined : Date.now() + wakeStreamMs;
      const reads = this.#keeper?.reads;
      await this.#lifecycle.start();
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return new Response("expected a WebSocket upgrade", { status: 426 });
      }
      const agent = request.headers.get(AGENT_HEADER);
      if (!agent) return closedSocket(CLOSE.unauthorized, "no agent");
      await this.#refreshPolicy(reads);
      const opened = this.#opened();
      // 1011: a server error, which a client retries with backoff.
      if (!opened.open) return closedSocket("error" in opened.refused ? CLOSE.forbidden : 1011, "board unavailable");
      const expires = request.headers.get(EXPIRES_HEADER);
      const expiresAt = expires === null ? undefined : expiryMs(expires);
      if (expires !== null && (expiresAt === undefined || expiresAt <= Date.now())) return closedSocket(CLOSE.unauthorized, "token expired");
      // Too many streams for this agent: 1013, try again later.
      if (opened.open.admission?.wake(this.#live(agent).length)) return closedSocket(1013, "too many wake streams");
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
      attach(server, { expiresAt, until });
      opened.open.hub.open(server, agent, cursor);
      await this.#scheduleWake();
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
      // First, so a policy source that is slow does not hold up the end of a
      // stream. A stream that an older build opened ends here.
      try {
        this.#live();
        await this.#scheduleWake();
      } catch (e) {
        report(e, { board: this.ctx.id.name ?? "?", during: "wake expiry" });
      }
      await this.#refreshPolicy();
      // A throw here would fail every later call: report it instead, and let
      // the call that meets the broken board get a host error.
      let open: Open | undefined;
      try {
        open = this.#current();
      } catch (e) {
        if (!(e instanceof NoPolicy)) report(e, { board: this.ctx.id.name ?? "?", during: "open" });
        return;
      }
      if (open) await this.#schedule(EXPIRY_JOB, this.#settle(open).at);
    }

    /** The expiry jobs. Each outcome re-times its job from the state it just read. */
    async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome> {
      if (context.job.fn === "close") {
        this.#live();
        const next = this.#nextWake();
        return next === null ? undefined : { rescheduleAt: next };
      }
      if (context.job.fn !== "expire") return undefined;
      await this.#refreshPolicy();
      const opened = this.#opened();
      // A board that cannot open now is looked at again later; one with no
      // policy in force no sooner than its source would be read again.
      if (!opened.open) {
        const wait = this.#keeper && !this.#keeper.policy ? Math.max(RETRY_MS, maxAgeMs) : RETRY_MS;
        return "host_error" in opened.refused ? { rescheduleAt: Date.now() + wait } : undefined;
      }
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

    /** Whether the object's own table exists: only create, import and prepareImport make it. */
    #hasHostTable(): boolean {
      return this.#store.sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_cv_host'", []).length > 0;
    }

    /**
     * Write one row of the object's own table, making the table first. It
     * holds the board's key, its signing seed ('seed') or the key id of the
     * host's signer ('key'), written once and never replaced; the secret
     * a board moving here is sealed to ('import_key'); and, with a policy
     * source, the last good document this board has read ('policy').
     */
    #hostRow(insert: "INSERT" | "INSERT OR IGNORE" | "INSERT OR REPLACE", name: string, value: string): void {
      this.#store.sql("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID", []);
      this.#store.sql(`${insert} INTO _cv_host (name, value) VALUES (?, ?)`, [name, value]);
    }

    /** The last good policy document this board has read, if any. */
    #storedPolicy(): string | undefined {
      const row = this.#hasHostTable() ? this.#store.sql("SELECT value FROM _cv_host WHERE name = 'policy'", [])[0] : undefined;
      this.#kept = row === undefined ? null : String(row[0]);
      return this.#kept ?? undefined;
    }

    /** With a policy source, store the document in force with the board that is being made. */
    #insertPolicy(): void {
      const text = this.#keeper?.text;
      if (text !== undefined) this.#hostRow("INSERT OR REPLACE", "policy", text);
    }

    /** Whether a live board is here. */
    #hosts(): boolean {
      return movedTo(this.#store) === undefined && this.#identity() !== undefined;
    }

    /** Wait for the object's startup, then for the policy: for one read of it, also when the call wakes the object. */
    async #ready(): Promise<void> {
      const reads = this.#keeper?.reads;
      await this.#lifecycle.start();
      await this.#refreshPolicy(reads);
    }

    /**
     * Read the policy source if it is time to, and keep a new good document
     * for the next wake. Awaited before the synchronous part of a call,
     * never inside it: a policy must not change in the middle of a write.
     * A board that is not here reads nothing, so nobody can drive reads with
     * made-up board ids. `since`: see PolicyKeeper. Never rejects.
     */
    async #refreshPolicy(since?: number): Promise<void> {
      if (!this.#keeper) return;
      try {
        if (!this.#hosts()) return;
      } catch {
        // The call meets the same broken store, and reports it.
        return;
      }
      await this.#keeper.refresh(since);
      const text = this.#keeper.text;
      // The failure counts for as long as its document is in force: after another one, it is written at once, and reported.
      if (this.#unkept?.text !== text) this.#unkept = undefined;
      if (text === undefined || text === this.#kept) return;
      // Tried again, or a wake while the source is down would put an older
      // document back in force; but not at each call, since each would fail.
      const failed = this.#unkept;
      const age = failed && Date.now() - failed.at;
      if (age !== undefined && age >= 0 && age < Math.max(RETRY_MS, maxAgeMs)) return;
      try {
        // The board may have moved during the read.
        if (!this.#hosts()) return;
        if (this.#kept === undefined && this.#storedPolicy() === text) return;
        this.#hostRow("INSERT OR REPLACE", "policy", text);
        this.#kept = text;
        this.#unkept = undefined;
      } catch (e) {
        this.#unkept = { text, at: Date.now() };
        // Once for each document, not at each try.
        if (!failed) report(e, { board: this.#name(), during: "policy store" });
      }
    }

    #identity(): Identity | undefined {
      if (!this.#hasHostTable()) return undefined;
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
      const given = policyOf ? policyOf(board, this.env) : this.#keeper?.policy;
      // Only a source has reported why. A function that gives nothing fails below, as `open`.
      if (!given && !policyOf) throw new NoPolicy(board);
      let policy = limited(given!, options.admission);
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
        onCommit: (c) => this.#wake(hub, c),
        onCommitError: (e) => report(e, { board, during: "wake" }),
        id: board,
        pacer: policy.admission?.pacer(board),
      });
      const init = shell.init();
      if (!("ok" in init)) throw new Error(`board ${board} store refused: ${JSON.stringify(init)}`);
      checkKey(board, opened.ok.key, shell.lastReceipt());
      // After init, so a store the core refuses is left as it was. Init
      // itself commits nothing to publish.
      const hub = new Hub(this.#store, (channel) => this.#live(channel), {
        onError: (e) => report(e, { board, during: "wake" }),
      });
      const loaded: Open = { board: shell, now: () => policy.now(), admission: policy.admission, hub };
      this.#open = loaded;
      return { ...loaded, key: opened.ok.key };
    }

    /**
     * Publish each wake event of a committed write to its recipient's channel.
     * This runs synchronously inside the write's call, with no await between
     * the board's transaction and the hub's, so Durable Objects' write
     * coalescing commits both together: an object that stops in between
     * keeps neither. A publish that throws is reported and loses only the
     * hint (spec 9.3); the agent still reads the write from its inbox. The
     * recipients' `inbox` calls that wait end first, whatever a publish does.
     */
    #wake(hub: Hub, committed: Committed): void {
      const events = committed.wake as { recipient?: unknown }[];
      for (const { recipient } of events) {
        if (typeof recipient === "string") for (const ws of this.#waiting(recipient)) ws.close(1000, "a delivery");
      }
      for (const event of events) {
        if (typeof event.recipient === "string") hub.publish(event.recipient, event);
      }
    }

    /** The sockets of the `inbox` calls of `agent` that wait, the oldest first. They are no wake sockets: `#live` leaves them out. */
    #waiting(agent: string): WebSocket[] {
      return waiting(this.ctx.getWebSockets(agent), Date.now());
    }

    /**
     * The wake sockets, of one agent or all, that go on; one whose token has
     * expired or whose life is over is closed here. Every publish asks, so
     * no event goes out on such a socket even if the wake job is late.
     */
    #live(agent?: string): WebSocket[] {
      return live(this.ctx.getWebSockets(agent), Date.now(), wakeStreamMs !== null);
    }

    /** When the wake job should next run, or null when no open wake socket has an end. */
    #nextWake(): number | null {
      const next = nextExpiry(this.ctx.getWebSockets(), wakeStreamMs !== null);
      return next === null ? null : Math.min(next, Date.now() + WAKE_JOB_MAX_MS);
    }

    /** Time the wake job for the sockets open now. */
    async #scheduleWake(): Promise<void> {
      const next = this.#nextWake();
      // Nothing to time, or the job already comes early enough: it re-times itself.
      if (next === null || (this.#lifecycle.jobs.get(WAKE_JOB)?.time ?? Number.POSITIVE_INFINITY) <= next) return;
      await this.#schedule(WAKE_JOB, next);
    }

    /**
     * Run `task`, then expire passed leases, drain cascades and re-time the
     * expiry job. Each task runs synchronously, so two never interleave.
     */
    async #with(task: (o: Open) => Json): Promise<Json> {
      await this.#ready();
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
      await this.#schedule(EXPIRY_JOB, this.#settle(open).at);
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
        if (!(e instanceof NoPolicy)) report(e, { board: this.ctx.id.name ?? "?", during: "open" });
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

    /** Point a job at `at`, or cancel it when there is nothing to wait for. */
    async #schedule(id: typeof EXPIRY_JOB | typeof WAKE_JOB, at: number | null): Promise<void> {
      const jobs = this.#lifecycle.jobs;
      const job = jobs.get(id);
      try {
        if (at === null) {
          if (job) await jobs.cancel(id);
        } else if (!job || job.time !== at) {
          await jobs.push({ fn: id === EXPIRY_JOB ? "expire" : "close", id, time: at });
        }
      } catch (e) {
        report(e, { board: this.#name(), during: id === EXPIRY_JOB ? "lease expiry schedule" : "wake expiry schedule" });
      }
    }
  };
}
