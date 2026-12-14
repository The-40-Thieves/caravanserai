// The Bun host (THE-1921): many boards in one process, one SQLite file and one
// core instance per board, writes to a board serialized through its own
// queue, and lease expiry that survives restarts.
//
// Layout of `dir`:
//   <board>.sqlite   the board's store (WAL)
//   <board>.key      the board's Ed25519 seed, 64 hex digits, mode 0600
//                    (absent when a `signer` holds the board key instead)
//   host.lock        held under an exclusive SQLite lock by the owning host
//
// Transports (the MCP tool surface, THE-1923, and the partyline stream,
// THE-1926) sit on top of this: they call send/inbox/ack/ready and
// subscribe to wake events.

import { Database } from "bun:sqlite";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkKey } from "./board";
import { BunBoard, type Committed, type Policy } from "./bun";
import { Core, type Signer } from "./index";
import { ULID, ulid } from "./ulid";

export { ulid } from "./ulid";

type Json = Record<string, unknown>;
type Expiry = { at: number; card: string } | null;
/** How a settle pass ended: all passed leases handled, a batch limit hit, or a failure. */
type Settled = "done" | "more" | "failed";

/** One wake event (spec section 9.3). Carries no payload. */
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

/** Timer functions, injectable so tests can drive lease expiry. */
export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface HostOptions {
  /** Directory holding every board's files. Created if missing. */
  dir: string;
  /** The compiled core, or its bytes. Compiled once, instantiated per board. */
  wasm: WebAssembly.Module | ArrayBuffer | Uint8Array;
  /** Host policy for a board. Standalone defaults: `standalonePolicy` in @caravanserai/standalone. */
  policy: (board: string) => Policy;
  /**
   * Where a board's 32-byte signing seed comes from. Default: `<board>.key`
   * in `dir`, written once when the board is created and never replaced.
   */
  keys?: KeyStore;
  /**
   * The receipt signer (spec section 14) for a board, when the host holds
   * the board key itself (Reliquary's provenance key, say) instead of a
   * local seed. Given, `keys` is not used. It must return the same key for
   * a board every time: a board whose key no longer matches its receipts
   * refuses to open.
   */
  signer?: (board: string) => Signer;
  /** Called for every failure the host handles on its own (expiry, cascades, wake listeners). */
  onError?: (error: unknown, context: { board: string; during: string }) => void;
  timers?: Timers;
}

/** Storage for board signing seeds. */
export interface KeyStore {
  /** Store a new seed; refuse if the board already has one. */
  create(board: string, seed: Uint8Array): void;
  /** The board's seed, or undefined if it has none. */
  load(board: string): Uint8Array | undefined;
  remove(board: string): void;
}

/** setTimeout's ceiling; a later expiry is re-checked when this fires. */
const MAX_DELAY = 2 ** 31 - 1;
/** Delay before retrying a sweep that failed, so a broken board cannot spin. */
const RETRY_MS = 1_000;
/** Expiries per sweep before yielding the queue to other work. */
const SWEEP_BATCH = 64;

/** Serializes async work: each task starts after the previous one settles. */
class Queue {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => T | Promise<T>): Promise<T> {
    const next = this.#tail.then(task, task);
    this.#tail = next.catch(() => {});
    return next;
  }

  /** Resolves once everything queued so far has settled. */
  idle(): Promise<void> {
    return this.#tail.then(() => {});
  }
}

interface Open {
  id: string;
  board: BunBoard;
  now: () => number;
  db: Database;
  queue: Queue;
  timer: unknown;
  /** Bumped on every rearm, so a stale timer callback does nothing. */
  armed: number;
}

function refusal(error: string, message: string, status: number, details?: Json): Json {
  return details ? { error, message, details, status } : { error, message, status };
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** The default key store: one `<board>.key` file per board, mode 0600. */
export function fileKeys(dir: string): KeyStore {
  const path = (board: string) => join(dir, `${board}.key`);
  return {
    create(board, seed) {
      // "wx" refuses an existing file: a board's key is never replaced, or
      // its earlier receipts would stop verifying.
      const fd = openSync(path(board), "wx", 0o600);
      try {
        writeFileSync(fd, `${hex(seed)}\n`);
        fsyncSync(fd);
      } catch (e) {
        // This call created the file: remove the partial key so the board
        // can be created again, instead of leaving a key no store matches.
        closeSync(fd);
        rmSync(path(board), { force: true });
        throw e;
      }
      closeSync(fd);
    },
    load(board) {
      if (!existsSync(path(board))) return undefined;
      const text = readFileSync(path(board), "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`key file for board ${board} is malformed`);
      return Buffer.from(text, "hex");
    },
    remove(board) {
      rmSync(path(board), { force: true });
    },
  };
}

/** Lock files this process holds, so a second host here is refused without touching the file. */
const held = new Set<string>();

/**
 * Hold an exclusive SQLite lock on `host.lock` for the host's lifetime, or
 * throw if another host holds it. The operating system takes the lock
 * atomically and drops it when the holding process exits or crashes, so
 * there is no stale lock to detect and no takeover to race on.
 */
function lock(dir: string): { path: string; db: Database } {
  const path = resolve(dir, "host.lock");
  if (held.has(path)) throw new Error(`${dir} is in use by another host in this process`);
  const db = new Database(path, { create: true, readwrite: true });
  try {
    db.run("PRAGMA busy_timeout = 0");
    db.run("PRAGMA locking_mode = EXCLUSIVE");
    // The first write under EXCLUSIVE locking mode takes the lock, and the
    // connection keeps it until it closes.
    db.run("CREATE TABLE IF NOT EXISTS host (pid INTEGER)");
    db.run("DELETE FROM host");
    db.run("INSERT INTO host (pid) VALUES (?)", [process.pid]);
  } catch (e) {
    db.close();
    if (/locked|busy/i.test(String((e as Error).message))) {
      throw new Error(`${dir} is in use by another host`);
    }
    throw e;
  }
  held.add(path);
  return { path, db };
}

export class BoardHost {
  readonly #dir: string;
  readonly #module: WebAssembly.Module;
  readonly #policy: (board: string) => Policy;
  readonly #keys: KeyStore;
  readonly #signer: ((board: string) => Signer) | undefined;
  readonly #timers: Timers;
  readonly #onError: (error: unknown, context: { board: string; during: string }) => void;
  readonly #lock: { path: string; db: Database };
  readonly #boards = new Map<string, Promise<Open>>();
  /** Guards create() and the open map, so two callers never open one file twice. */
  readonly #registry = new Queue();
  readonly #listeners = new Set<(event: WakeEvent) => void>();
  /** Boards in `dir` that failed to open at start-up, with the reason. */
  readonly #failed = new Map<string, string>();
  #closed = false;

  private constructor(options: HostOptions, module: WebAssembly.Module, lockHeld: { path: string; db: Database }) {
    this.#dir = options.dir;
    this.#module = module;
    this.#policy = options.policy;
    this.#keys = options.keys ?? fileKeys(options.dir);
    this.#signer = options.signer;
    this.#timers = options.timers ?? {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    this.#onError = options.onError ?? ((e, c) => console.error(`board ${c.board}: ${c.during} failed`, e));
    this.#lock = lockHeld;
  }

  /**
   * Start a host over `dir`: lock it, then open every board in it, so leases
   * on idle boards still expire and cascades a crash left queued still run.
   * A board that fails to open is reported through `onError`, listed by
   * `unavailable()`, and refused with a host error; the others still start.
   */
  static async start(options: HostOptions): Promise<BoardHost> {
    mkdirSync(options.dir, { recursive: true });
    const module =
      options.wasm instanceof WebAssembly.Module ? options.wasm : await WebAssembly.compile(options.wasm);
    const host = new BoardHost(options, module, lock(options.dir));
    try {
      for (const name of readdirSync(options.dir)) {
        const m = /^([0-9A-HJKMNP-TV-Z]{26})\.sqlite$/.exec(name);
        if (!m) continue;
        const board = m[1]!;
        try {
          await host.#open(board);
        } catch (e) {
          host.#boards.delete(board);
          host.#failed.set(board, e instanceof Error ? e.message : String(e));
          host.#onError(e, { board, during: "open" });
        }
      }
    } catch (e) {
      await host.close();
      throw e;
    }
    return host;
  }

  /** Every board this host serves. */
  boards(): string[] {
    // Board ids are ASCII ULIDs: plain code-unit order is byte order.
    return [...this.#boards.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Boards in the directory that failed to open at start-up, with the reason. */
  unavailable(): Map<string, string> {
    return new Map(this.#failed);
  }

  /** Create a board. Without an id, a new ULID is used. */
  create(id?: string): Promise<{ board: string; key: string }> {
    return this.#registry.run(async () => {
      this.#live();
      const board = id ?? ulid();
      if (!ULID.test(board)) throw new Error(`board id ${JSON.stringify(board)} is not a ULID`);
      if (this.#boards.has(board) || this.#failed.has(board) || existsSync(this.#path(board))) {
        throw new Error(`board ${board} already exists`);
      }
      if (!this.#signer) this.#keys.create(board, crypto.getRandomValues(new Uint8Array(32)));
      try {
        const open = this.#load(board, true);
        this.#boards.set(board, Promise.resolve(open));
        this.#rearm(open);
        return { board, key: open.key };
      } catch (e) {
        // Leave nothing behind, so the id can be created again.
        for (const suffix of ["", "-wal", "-shm"]) rmSync(this.#path(board) + suffix, { force: true });
        if (!this.#signer) this.#keys.remove(board);
        throw e;
      }
    });
  }

  /** Listen for wake events from every board. Returns the unsubscribe function. */
  subscribe(listener: (event: WakeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Run an envelope through the write path. The board comes from the
   * envelope itself; the core checks it again against its own id.
   */
  async send(agent: string, envelope: unknown): Promise<Json> {
    let board: unknown;
    if (typeof envelope === "string") {
      try {
        board = (JSON.parse(envelope) as Json)?.board;
      } catch {
        return refusal("not_plain_json", "envelope is not plain JSON", 400, { reason: "syntax" });
      }
    } else if (envelope !== null && typeof envelope === "object" && !Array.isArray(envelope)) {
      board = (envelope as Json).board;
    }
    if (typeof board !== "string") {
      return refusal("bad_envelope", "envelope needs a board", 400, { path: "board" });
    }
    return this.#with(board, (o) => o.board.send(agent, envelope));
  }

  inbox(board: string, agent: string, limit?: number): Promise<Json> {
    return this.#with(board, (o) => o.board.read(limit === undefined ? { op: "inbox", agent } : { op: "inbox", agent, limit }));
  }

  ack(board: string, agent: string, epoch: string, through: number): Promise<Json> {
    return this.#with(board, (o) => o.board.write({ op: "ack", agent, epoch, through }));
  }

  ready(board: string, agent: string, limit?: number): Promise<Json> {
    return this.#with(board, (o) => o.board.read(limit === undefined ? { op: "ready", agent } : { op: "ready", agent, limit }));
  }

  /**
   * Expire every passed lease on a board now, in as many batches as it
   * takes, and drain the cascades they queue. Resolves once none is left,
   * or with a host error if an expiry failed (also reported to onError).
   */
  sweep(board: string): Promise<Json> {
    return this.#with(board, (open) => {
      let state: Settled;
      do state = this.#settle(open);
      while (state === "more");
      return state === "done" ? { ok: {} } : { host_error: "lease expiry failed; see onError" };
    });
  }

  /** Stop timers, wait for queued work, close every store and release the lock. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#registry.idle();
    for (const pending of this.#boards.values()) {
      const open = await pending.catch(() => undefined);
      if (!open) continue;
      this.#timers.clear(open.timer);
      open.armed++;
      await open.queue.idle();
      open.db.close();
    }
    this.#boards.clear();
    this.#lock.db.close();
    held.delete(this.#lock.path);
  }

  #live(): void {
    if (this.#closed) throw new Error("host is closed");
  }

  #path(board: string): string {
    return join(this.#dir, `${board}.sqlite`);
  }

  /**
   * Run `task` on the board's queue, then expire passed leases, drain
   * cascades and rearm the board's timer before the next task starts.
   */
  async #with(board: string, task: (o: Open) => Json): Promise<Json> {
    if (this.#closed) return { host_error: "host is closed" };
    const failed = this.#failed.get(board);
    if (failed !== undefined) return { host_error: `board ${board} is unavailable: ${failed}` };
    if (!ULID.test(board) || !this.#boards.has(board)) {
      return refusal("wrong_board", `board ${board} is not hosted here`, 400);
    }
    const open = await this.#boards.get(board)!;
    return open.queue.run(() => {
      if (this.#closed) return { host_error: "host is closed" };
      try {
        return task(open);
      } finally {
        this.#settle(open);
      }
    });
  }

  /** Open an existing board from disk (start-up only; create() opens new ones). */
  #open(board: string): Promise<Open> {
    const pending = this.#registry.run(() => this.#load(board, false));
    this.#boards.set(board, pending);
    return pending.then((open) => {
      // A crash can leave cascades queued and leases passed: settle both now.
      return open.queue.run(() => {
        this.#settle(open);
        return open;
      });
    });
  }

  #load(board: string, fresh: boolean): Open & { key: string } {
    // The board key: the host's signer, or the board's own seed.
    const signer = this.#signer?.(board);
    let key: Json;
    if (signer) {
      key = { key: signer.keyId };
    } else {
      const seed = this.#keys.load(board);
      if (!seed) throw new Error(`board ${board} has no signing key`);
      key = { seed: hex(seed) };
    }
    const db = new Database(this.#path(board), { create: fresh, readwrite: true });
    try {
      db.run("PRAGMA journal_mode = WAL");
      // Receipts promise the write is stored: never trade that for speed.
      db.run("PRAGMA synchronous = FULL");
      db.run("PRAGMA busy_timeout = 5000");
      const core = Core.fromModule(this.#module);
      const policy = signer ? { ...this.#policy(board), sign: (m: Uint8Array) => signer.sign(m) } : this.#policy(board);
      const opened = core.call({ ...policy, sql: () => [] }, { op: "open", board, ...key }) as { ok?: { key: string } };
      if (!opened.ok) throw new Error(`board ${board} did not open: ${JSON.stringify(opened)}`);
      const bunBoard = new BunBoard(core, db, policy, {
        onCommit: (c) => this.#emit(board, c),
        onCommitError: (e) => this.#onError(e, { board, during: "wake" }),
      });
      const init = bunBoard.init();
      if (!("ok" in init)) throw new Error(`board ${board} store refused: ${JSON.stringify(init)}`);
      checkKey(board, opened.ok.key, db.query("SELECT body FROM receipts ORDER BY seq DESC LIMIT 1").values()[0]?.[0]);
      // Record the board key on first open and hold it to that key on every
      // open after, so a board with no receipts yet cannot change key either.
      db.run("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
      const recorded = db.query("SELECT value FROM _cv_host WHERE name = 'key'").values()[0]?.[0];
      if (recorded === undefined) db.run("INSERT INTO _cv_host (name, value) VALUES ('key', ?)", [opened.ok.key]);
      else if (recorded !== opened.ok.key) {
        throw new Error(`board ${board} key ${opened.ok.key} is not its recorded key ${String(recorded)}`);
      }
      return { id: board, board: bunBoard, now: () => policy.now(), db, queue: new Queue(), timer: undefined, armed: 0, key: opened.ok.key };
    } catch (e) {
      db.close();
      throw e;
    }
  }

  #emit(board: string, committed: Committed): void {
    for (const raw of committed.wake) {
      const event = raw as WakeEvent;
      for (const listener of this.#listeners) {
        try {
          listener(event);
        } catch (e) {
          this.#onError(e, { board, during: "wake listener" });
        }
      }
    }
  }

  /**
   * Expire passed leases (at most SWEEP_BATCH, then yield), drain cascades,
   * and arm the timer for the next lease. Runs inside the board's queue.
   */
  #settle(open: Open): Settled {
    if (this.#closed) return "done";
    const now = open.now;
    let next: Expiry = null;
    try {
      const drained = open.board.drain(SWEEP_BATCH);
      if (drained.error) throw new Error(`cascade failed: ${JSON.stringify(drained.error)}`);
      if (drained.more) {
        // A long cascade queue: come back right away, after other work.
        this.#arm(open, 0);
        return "more";
      }
      for (let i = 0; ; i++) {
        const r = open.board.read({ op: "next_expiry" });
        if (!("ok" in r)) throw new Error(`next_expiry failed: ${JSON.stringify(r)}`);
        next = r.ok as Expiry;
        if (!next || next.at > now()) break;
        if (i === SWEEP_BATCH) {
          // More passed leases than one batch: come back right away, after
          // anything else already waiting on this board.
          this.#arm(open, 0);
          return "more";
        }
        const expired = open.board.write({ op: "expire", card: next.card });
        if (!("ok" in expired)) throw new Error(`expire ${next.card} failed: ${JSON.stringify(expired)}`);
        if (expired.ok === null) {
          // The core saw no passed lease (the clock and the row disagree):
          // do not spin on it; look again later.
          this.#arm(open, RETRY_MS);
          return "failed";
        }
        const after = open.board.drain(SWEEP_BATCH);
        if (after.error) throw new Error(`cascade failed: ${JSON.stringify(after.error)}`);
        if (after.more) {
          this.#arm(open, 0);
          return "more";
        }
      }
    } catch (e) {
      this.#onError(e, { board: open.id, during: "lease expiry" });
      this.#arm(open, RETRY_MS);
      return "failed";
    }
    if (next) this.#arm(open, Math.max(0, next.at - now()));
    else this.#disarm(open);
    return "done";
  }

  #rearm(open: Open): void {
    open.queue.run(() => this.#settle(open)).catch((e) => this.#onError(e, { board: open.id, during: "lease expiry" }));
  }

  #arm(open: Open, ms: number): void {
    this.#disarm(open);
    const token = open.armed;
    open.timer = this.#timers.set(() => {
      if (token !== open.armed || this.#closed) return;
      open.timer = undefined;
      this.#rearm(open);
    }, Math.min(ms, MAX_DELAY));
  }

  #disarm(open: Open): void {
    open.armed++;
    if (open.timer !== undefined) this.#timers.clear(open.timer);
    open.timer = undefined;
  }
}
