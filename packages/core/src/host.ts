// The Bun host (THE-1921): many boards in one process, one SQLite file and one
// core instance per board, writes to a board serialized through its own
// queue, and lease expiry that survives restarts.
//
// Layout of `dir`:
//   <board>.sqlite   the board's store (WAL)
//   <board>.key      the board's Ed25519 seed, 64 hex digits, mode 0600
//                    (absent when a `signer` holds the board key instead)
//   <board>.import   the X25519 key a board moving here is sealed to, mode
//                    0600, from prepareImport() until its import() succeeds
//   <board>.importing  there from the start of an import() until it is done
//                    or undone: a board next to it is never served, see
//                    #recoverImport
//   host.lock        held under an exclusive SQLite lock by the owning host
// On Unix the host makes `dir` with mode 0700 and each of these files with
// mode 0600. It does not change the mode of what was there before. The files
// SQLite keeps beside a database (-wal, -shm, -journal) take the database's
// mode, so beside an old store that others can read, new ones are as open.
//
// Transports sit on top of this: the MCP tool surface (mcp.ts, THE-1923)
// calls send/inbox/ack/ready/getCard/listCards/whoami, the A2A projection
// (a2a.ts, THE-1930) calls cards, and the partyline wake stream (wake.ts, THE-1926) calls
// openWake/closeWake. Each board keeps its wake events in its
// own store, written in the same transaction as the write that produced
// them (the hub of hub.ts, shared with the Durable Object host), and sends
// them to the recipient's open sockets once that write has committed.
//
// Moving a board (spec section 12.4) is an operator call, never a tool:
// prepareImport() on the new home, move() on the old home with the key it
// returned, import() on the new one, then releaseKey() on the old home. The
// seed crosses sealed to the new home's key, never in plaintext (F-11). A moved board keeps its store here, serves its home record and
// refuses every call with `moved`, across restarts and without its key.

import { Database } from "bun:sqlite";
import type { Tracer } from "@opentelemetry/api";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CardQuery } from "./a2a";
import { type HostLimits, rateLimited } from "./admission";
import { checkKey, movedTo, type Store, storedHomeRecord } from "./board";
import { BunBoard, type Committed, type Policy } from "./bun";
import { exportSize } from "./export-size";
import { Holds, nothingNew, type Timers } from "./hold";
import { CLOSE, type Cursor, Hub, type HubSocket } from "./hub";
import { Core, type Signer, type SqlValue } from "./index";
import { Metrics } from "./metrics";
import { createSealKey, isSealKey, maxExportOf, openSeed, sealKeyOf, sealSeed } from "./seal";
import type { Telemetry } from "./telemetry";
import { type CardListQuery, envelopeBoard, type InboxWait } from "./tools";
import { ULID, ulid } from "./ulid";

export type { Timers } from "./hold";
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

/** A wake stream socket, as the host needs it: the hub sends frames, a move closes it. */
export interface WakeSocket extends HubSocket {
  close(code?: number, reason?: string): void;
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
  /**
   * Called with an operator warning: a moved board whose seed is still here
   * (F-11), or a seed that an import() cut short by a crash left here.
   * Default: `console.warn`. Never given the seed.
   */
  warn?: (message: string, context: { board: string }) => void;
  timers?: Timers;
  /**
   * This host's home locator for a board (section 12.2): an
   * `https://<host>/boards/<board>` URL or an `iroh:<key_id>`. Needed to
   * sign a board's first home record; see home().
   */
  locator?: (board: string) => string;
  /**
   * The metrics recorder (THE-1935). Default: a new one, always live and
   * cheap. It is read through `metrics`; serve it with `serveMetrics`
   * (@caravanserai/core/metrics-endpoint), which is off unless started.
   */
  metrics?: Metrics;
  /**
   * The OpenTelemetry tracer for MCP tool calls and board writes. Default:
   * the global one, a no-op until the deployment registers a provider.
   */
  tracer?: Tracer;
}

export interface MoveOptions {
  /**
   * The largest export the new home can take, in bytes (see exportSize in
   * @caravanserai/core/export-size): a board whose export would be larger
   * does not move. `null` says that the new home has no limit. A Durable
   * Object home puts its own limit in the key from its prepareImport(); the
   * smaller of the two counts, and `null` does not lift the key's. Needed
   * when move() is given no such key, as when the new home is a Bun host
   * with a signer.
   */
  maxExportBytes?: number | null;
}

/** What move() hands the operator for the board's new home. */
export interface Moved {
  /** The board's tables as JSON text, for the new home's import(). */
  export: string;
  /** The home record naming the new home, canonical JSON. */
  record: string;
  /**
   * The board's signing seed sealed to the new home's key (a
   * `sealed-seed.v1.` string, see `@caravanserai/core/seal`), for its
   * import(), when this host keeps a seed; absent with a host signer. The
   * Durable Object host uses the same format.
   */
  sealedSeed?: string;
}

/** Thrown by home() for a board this host does not have. */
export class UnknownBoard extends Error {
  constructor(readonly board: string) {
    super(`board ${board} is not hosted here`);
  }
}

/** A refusal from the board, thrown by the operator calls (move, import). */
export class BoardRefused extends Error {
  constructor(
    message: string,
    readonly response: Record<string, unknown>,
  ) {
    super(`${message}: ${JSON.stringify(response)}`);
  }
}

/**
 * Thrown by KeyStore.load() for a key that is there but not whole, as a crash
 * during KeyStore.create() can leave it. An import cut short removes such a
 * key; a load() that fails in any other way says nothing about the key, and
 * loses none.
 */
export class PartialKey extends Error {}

/**
 * Storage for board signing seeds. A store belongs to one host: never give
 * two hosts the same one, the old and the new home of a board included. A
 * host deletes from it (releaseKey(), and an import() or create() that did
 * not finish), and a seed deleted under another host is lost once that host
 * restarts.
 */
export interface KeyStore {
  /** Store a new seed; refuse if the board already has one. */
  create(board: string, seed: Uint8Array): void;
  /** The board's seed, or undefined if it has none. Throws PartialKey for one that is not whole. */
  load(board: string): Uint8Array | undefined;
  /**
   * Delete the board's seed: after releaseKey(), when create() or import()
   * did not finish in this process, or when one that crashed left only part
   * of it.
   */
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
  /** The same database, for plain SQL. */
  store: Store;
  /** The board's wake events: one partyline channel per recipient, in the board's store. */
  hub: Hub;
  queue: Queue;
  timer: unknown;
  /** Bumped on every rearm, so a stale timer callback does nothing. */
  armed: number;
  /** Set once the board has moved: its store is closed and nothing runs on it again. */
  moved?: Gone;
  /** The policy's admission limits, for reads and wake streams (writes and cascades get them through the board). */
  admission?: HostLimits;
  /** The policy's peer policy (section 12.5), for federated queries. */
  peer?: Policy["peer"];
}

/** A board that has moved away: where to, and the home record it serves. */
interface Gone {
  home: string;
  record: string | undefined;
}

function refusal(error: string, message: string, status: number, details?: Json): Json {
  return details ? { error, message, details, status } : { error, message, status };
}

function movedRefusal(board: string, home: string): Json {
  return refusal("moved", `board ${board} has moved`, 409, { home });
}

function goneRecord(board: string, gone: Gone): string {
  if (gone.record === undefined) throw new Error(`board ${board} has moved to ${gone.home} but keeps no home record`);
  return gone.record;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Flush a directory, so files made or removed in it stay so after a power loss. Best effort: not every system can. */
function syncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Windows, and some network file systems, cannot flush a directory.
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Write a new file, mode 0600, and flush it and its directory. Refuses an
 * existing file. A write that fails leaves no file.
 */
function writeNew(dir: string, name: string, text: string): void {
  const path = join(dir, name);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(path, { force: true });
    throw e;
  }
  closeSync(fd);
  syncDir(dir);
}

/**
 * Make the empty file of a new database, mode 0600: left to SQLite, it would
 * be readable by whoever the umask lets in. SQLite takes an empty file for a
 * new database, and gives the files it keeps beside one the same mode.
 * Refuses an existing file.
 */
function newDatabase(path: string): void {
  closeSync(openSync(path, "wx", 0o600));
}

/** The default key store: one `<board>.key` file per board, mode 0600. */
export function fileKeys(dir: string): KeyStore {
  const path = (board: string) => join(dir, `${board}.key`);
  return {
    create(board, seed) {
      // Refuses an existing file: a board's key is never replaced, or its
      // earlier receipts would stop verifying. A key only partly written is
      // removed, so the board can be created again.
      writeNew(dir, `${board}.key`, `${hex(seed)}\n`);
    },
    load(board) {
      if (!existsSync(path(board))) return undefined;
      const text = readFileSync(path(board), "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(text)) throw new PartialKey(`key file for board ${board} is malformed`);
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
  try {
    newDatabase(path);
  } catch (e) {
    // An earlier host's, or that of one starting now: SQLite says who has the lock.
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const db = new Database(path, { readwrite: true });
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
  readonly #warn: (message: string, context: { board: string }) => void;
  readonly #locator: ((board: string) => string) | undefined;
  readonly #lock: { path: string; db: Database };
  readonly #boards = new Map<string, Promise<Open>>();
  /** Boards that moved away. Never in #boards: no core, no store held open, no timers. */
  readonly #gone = new Map<string, Gone>();
  /** Guards create() and the open map, so two callers never open one file twice. */
  readonly #registry = new Queue();
  readonly #listeners = new Set<(event: WakeEvent) => void>();
  /** Open wake sockets, by board and then by agent. */
  readonly #sockets = new Map<string, Map<string, Set<WakeSocket>>>();
  /** The `inbox` calls that wait for a delivery. */
  readonly #holds: Holds;
  /** Frames a write stored in its transaction, delivered once it commits. */
  readonly #staged = new WeakMap<Committed, [string, string][]>();
  /** Boards whose key an import() in this process wrote and has not finished with. */
  readonly #importedKeys = new Set<string>();
  /** Boards in `dir` that failed to open at start-up, with the reason. */
  readonly #failed = new Map<string, string>();
  readonly #telemetry: Telemetry & { metrics: Metrics };
  readonly #unwatchSockets: () => void;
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
    this.#holds = new Holds(this.#timers);
    this.#onError = options.onError ?? ((e, c) => console.error(`board ${c.board}: ${c.during} failed`, e));
    this.#warn = options.warn ?? ((m) => console.warn(m));
    this.#locator = options.locator;
    this.#lock = lockHeld;
    this.#telemetry = { metrics: options.metrics ?? new Metrics(), ...(options.tracer && { tracer: options.tracer }) };
    this.#unwatchSockets = this.#telemetry.metrics.wakeSockets.source(() => {
      let n = 0;
      for (const agents of this.#sockets.values()) for (const set of agents.values()) n += set.size;
      return n;
    });
  }

  /** The metrics recorder: every board's writes, wake events and tool calls. */
  get metrics(): Metrics {
    return this.#telemetry.metrics;
  }

  /** What the MCP tools record to (the ToolHost member; see tools.ts). */
  get telemetry(): Telemetry {
    return this.#telemetry;
  }

  /**
   * Start a host over `dir`: lock it, settle every import a crash cut short
   * (see #recoverImport), then open every board in it, so leases on idle
   * boards still expire and cascades a crash left queued still run.
   * A board that fails to open is reported through `onError`, listed by
   * `unavailable()`, and refused with a host error; the others still start.
   */
  static async start(options: HostOptions): Promise<BoardHost> {
    // The mode goes for the parents it makes too, as for the command line's init.
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    const module =
      options.wasm instanceof WebAssembly.Module ? options.wasm : await WebAssembly.compile(options.wasm);
    const host = new BoardHost(options, module, lock(options.dir));
    try {
      for (const name of readdirSync(options.dir)) {
        const board = /^([0-9A-HJKMNP-TV-Z]{26})\.importing$/.exec(name)?.[1];
        if (board === undefined) continue;
        try {
          host.#recoverImport(board);
        } catch (e) {
          // Whether the import committed is unknown, or what it left is
          // still here: the board is not served, and the next start tries again.
          host.#failed.set(board, e instanceof Error ? e.message : String(e));
          host.#onError(e, { board, during: "import" });
        }
      }
      for (const name of readdirSync(options.dir)) {
        const m = /^([0-9A-HJKMNP-TV-Z]{26})\.sqlite$/.exec(name);
        if (!m) continue;
        const board = m[1]!;
        if (host.#failed.has(board)) continue;
        try {
          // A moved board is read from its store alone: its key may be gone.
          const gone = host.#readGone(board);
          if (gone) {
            host.#gone.set(board, gone);
            host.#warnSeed(board, gone.home);
            continue;
          }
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
    return [...this.#boards.keys(), ...this.#gone.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
      this.#fresh(board);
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

  /**
   * The newest home record this host serves for a board (section 12.3), as
   * canonical JSON. A live board signs its first record for the `locator`
   * option on first call; a board that arrived by import() already has one;
   * a moved board serves the record naming its new home.
   */
  async home(board: string): Promise<string> {
    this.#live();
    if (!this.has(board)) throw new UnknownBoard(board);
    const gone = this.#gone.get(board);
    if (gone) return goneRecord(board, gone);
    const locator = this.#locator?.(board) ?? "";
    const r = await this.#with(board, (o) => o.board.homeRecord(locator));
    if (r.error === "moved") {
      const now = this.#gone.get(board);
      if (now) return goneRecord(board, now);
    }
    const record = (r.ok as { record?: unknown } | undefined)?.record;
    if (typeof record === "string") return record;
    if (!this.#locator && r.error !== undefined) {
      throw new Error(`board ${board} has no home record yet and this host has no locator option to sign one`);
    }
    throw new BoardRefused(`board ${board} home record`, r);
  }

  /**
   * Move a board to the home at `locator` (section 12.4 steps 1 to 3): run
   * its queued cascades, commit `board.move` as its last write here, then
   * stop its timers and close its store. From then on every call is refused
   * with `moved`, and home() serves the record naming the new home.
   *
   * Returns what the new home's import() needs. Call releaseKey() once the
   * new home has accepted the board (step 5). A refusal throws BoardRefused
   * and leaves the board where it was.
   *
   * `to` is the new home's key from its prepareImport(): the board's seed
   * is sealed to it (F-11). A host that keeps seeds refuses to move without
   * one, before anything is committed. With a host signer it is not needed,
   * but the move must then say what the new home can take: a move with
   * neither `to` nor `maxExportBytes` (a number, or null for no limit) is
   * refused with a TypeError before anything is committed.
   *
   * A moved board takes no more writes, so one whose export is larger than
   * the new home can take (`maxExportBytes`, or the limit `to` names) is
   * refused with `export_too_large`, after its queued cascades have run and
   * before board.move commits.
   *
   * Repeating the move to the same locator (after an export that failed, or
   * a crash) commits nothing: the board has already moved, and while its key
   * is still here the export is made again from the store, whatever its
   * size, so a repeat needs no `maxExportBytes`. A move to another
   * locator is refused with `moved`; after releaseKey() there is no key to
   * reopen the store with, so a repeat throws.
   */
  async move(board: string, locator: string, to?: string, options: MoveOptions = {}): Promise<Moved> {
    const { maxExportBytes } = options;
    if (maxExportBytes !== undefined && maxExportBytes !== null && !(Number.isSafeInteger(maxExportBytes) && maxExportBytes > 0)) {
      throw new RangeError("maxExportBytes must be a whole number of bytes, at least 1, or null for no limit");
    }
    // Undefined: nothing says what the new home can take.
    const said = maxExportBytes !== undefined || isSealKey(to);
    const maxExport = said ? Math.min(maxExportBytes ?? Infinity, maxExportOf(to) ?? Infinity) : undefined;
    try {
      let sealedSeed: string | undefined;
      if (!this.#signer) {
        if (!isSealKey(to)) {
          throw new Error(`moving board ${board} needs the new home's key from its prepareImport(), to seal the board's seed to`);
        }
        // Sealed before board.move commits: a key that is well formed but
        // cannot be sealed to (the zero point, say) leaves the board here.
        const seed = this.#keys.load(board);
        if (seed) sealedSeed = await sealSeed(seed, to, board, locator);
        else if (this.#boards.has(board)) {
          // Moved without its seed, the board could never be exported.
          throw new Error(`board ${board} has no signing key here to seal for its new home; it did not move`);
        }
      }
      const moved = await this.#move(board, locator, maxExport);
      if (this.#signer) return moved;
      if (sealedSeed === undefined) throw new Error(`board ${board} has moved but its seed is gone; it cannot be sealed`);
      return { ...moved, sealedSeed };
    } finally {
      // Once the board has moved here, warn whether the export succeeded,
      // failed or was made again by a repeat: the seed is still here.
      if (this.#gone.get(board)?.home === locator) this.#warnSeed(board, locator);
    }
  }

  async #move(board: string, locator: string, maxExport: number | undefined): Promise<Moved> {
    this.#live();
    const gone = this.#gone.get(board);
    if (gone) return this.#reexport(board, locator, gone);
    const failed = this.#failed.get(board);
    if (failed !== undefined) throw new Error(`board ${board} is unavailable: ${failed}`);
    const pending = this.#boards.get(board);
    if (!pending) throw new Error(`board ${board} is not hosted here`);
    const open = await pending;
    const moved = await open.queue.run((): Moved | Gone => {
      if (this.#closed) throw new Error("host is closed");
      // Moved while this call waited: answer as a repeat, outside the queue.
      if (open.moved) return open.moved;
      if (maxExport === undefined) {
        throw new TypeError(
          `board ${board} did not move: say what its new home can take. Pass that home's prepareImport() key, or maxExportBytes: its limit in bytes, or null if it has none`,
        );
      }
      // This home's own locator lets the core refuse a move to where the
      // board already is, even before any home record was signed.
      const from = this.#locator?.(board);
      const res = (maxExport < Infinity && this.#overExport(open, maxExport)) || open.board.move(locator, from);
      const ok = res.ok as { record?: unknown } | undefined;
      if (!ok || typeof ok.record !== "string") {
        // Nothing moved: carry on as before, timers included.
        this.#settle(open);
        throw new BoardRefused(`board ${board} did not move`, res);
      }
      const gone: Gone = { home: locator, record: ok.record };
      try {
        // Export first; whatever it does, the board has moved, so it is
        // then refused, swept no more and closed. A failed export is made
        // again by repeating the move (see #reexport).
        return this.#exported(board, open.board.exportBoard(), gone);
      } finally {
        // The board is gone first: whatever fails after, repeating the move
        // exports it again.
        open.moved = gone;
        this.#boards.delete(board);
        this.#gone.set(board, gone);
        this.#disarm(open);
        this.#closeSockets(board, CLOSE.forbidden, "board moved");
        // Each call that waits reads again, and gets `moved`.
        this.#holds.endBoard(board);
        open.db.close();
      }
    });
    return "export" in moved ? moved : await this.#reexport(board, locator, moved);
  }

  /**
   * Run the queued cascades, which the export includes, then refuse a board
   * whose export would be over `max` bytes. Also the error of a cascade that
   * fails; undefined when the board can move.
   */
  #overExport({ id, board, db }: Open, max: number): Json | undefined {
    const drained = board.drain();
    if (drained.error) return drained.error;
    const rows = function* (sql: string) {
      for (const row of db.query(sql).iterate()) yield Object.values(row as Record<string, SqlValue>);
    };
    if (exportSize(rows, max) <= max) return undefined;
    return { error: "export_too_large", message: `board ${id} stays here: its export is over ${max} bytes, the most its new home takes`, details: { limit: max } };
  }

  /**
   * Warn while a moved board's seed is still here (F-11): until releaseKey(),
   * two homes can sign for the board. Nothing to warn about with a host
   * signer, which keeps no local seed.
   */
  #warnSeed(board: string, home: string): void {
    // Nothing here may fail the caller: a move has committed, and a moved
    // board serves its home record without its key. So a key that cannot
    // be read, a throwing `warn` and a throwing `onError` all stop here.
    if (this.#signer) return;
    try {
      if (this.#keys.load(board) === undefined) return;
      this.#warn(
        `board ${board} has moved to ${home}, but this host still holds its seed. Call releaseKey("${board}") once the new home has committed its first write.`,
        { board },
      );
    } catch (e) {
      this.#report(e, { board, during: "warn" });
    }
  }

  /** Whether this host has the board: live, moved away, or failed to open. */
  has(board: string): boolean {
    return this.#boards.has(board) || this.#gone.has(board) || this.#failed.has(board);
  }

  /** The new home's locator if the board has moved away from this host. */
  moved(board: string): string | undefined {
    return this.#gone.get(board)?.home;
  }

  /** Whether any board has moved away from this host. */
  anyMoved(): boolean {
    return this.#gone.size > 0;
  }

  /**
   * Delete this host's copy of a moved board's key (section 12.4 step 5).
   * Refused for a board that has not moved. With a host signer there is no
   * local copy; retiring the signer's key for this board is the operator's.
   */
  async releaseKey(board: string): Promise<void> {
    this.#live();
    if (!this.#gone.has(board)) throw new Error(`board ${board} has not moved from this host; its key stays`);
    if (!this.#signer) this.#keys.remove(board);
  }

  /**
   * Make the key a board moving here is sealed to (section 12.4 step 3,
   * F-11), and return its public half, `x25519:<base64url>`, for the old
   * home's move(). The private half stays in `<board>.import` (mode 0600)
   * until import() succeeds. Repeating it returns the same key. Refused for
   * a board this host already has, and with a host signer, which takes no
   * seed.
   */
  prepareImport(board: string): Promise<string> {
    return this.#registry.run(async () => {
      this.#live();
      if (!ULID.test(board)) throw new Error(`board id ${JSON.stringify(board)} is not a ULID`);
      if (this.#signer) throw new Error("this host signs with its own signer; it takes no board seed, so it needs no import key");
      this.#fresh(board);
      const existing = this.#importSecret(board);
      if (existing !== undefined) return sealKeyOf(existing);
      const { publicKey, secret } = await createSealKey();
      writeNew(this.#dir, `${board}.import`, `${secret}\n`);
      return publicKey;
    });
  }

  /** The file that marks an import() of `board` as begun, and neither finished nor undone. */
  #markerPath(board: string): string {
    return join(this.#dir, `${board}.importing`);
  }

  /**
   * Settle an import a crash cut short: finish it if its store committed,
   * else remove its store, so it can be repeated (see #discardImport for its
   * key). The import commits in one transaction, and every moved board has
   * receipts.
   */
  #recoverImport(board: string): void {
    const committed =
      existsSync(this.#path(board)) &&
      this.#withStore(
        board,
        ({ sql }) =>
          sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'receipts'", []).length > 0 &&
          sql("SELECT 1 FROM receipts LIMIT 1", []).length > 0,
      );
    if (committed) this.#finishImport(board);
    else if (this.#discardImport(board)) this.#warnImport(board);
  }

  /** Warn while the seed of an import() that a crash cut short is still here: nothing else shows it. */
  #warnImport(board: string): void {
    // As in #warnSeed: a `warn` that throws must not stop the start.
    try {
      this.#warn(
        `an import of board ${board} was cut short, and this host still holds the board's seed. Repeat import("${board}"). If another home already serves the board, delete the seed from this host's key store (${board}.key by default), and ${board}.import.`,
        { board },
      );
    } catch (e) {
      this.#report(e, { board, during: "warn" });
    }
  }

  /**
   * After an import has committed: the key it was sealed to is spent, and
   * the marker goes last. A file that cannot be removed is reported, not
   * thrown: the board is in, and the next start finishes this.
   */
  #finishImport(board: string): void {
    try {
      rmSync(this.#importPath(board), { force: true });
      rmSync(this.#markerPath(board), { force: true });
    } catch (e) {
      this.#report(e, { board, during: "import" });
    }
  }

  /**
   * Remove the store of an import that did not commit, and its key if an
   * import() in this process wrote it, then the marker. After a crash
   * nothing says who wrote a key that is whole, so it stays, and the marker
   * with it: the repeated import takes that key if it is the board's.
   * Returns whether a key stayed.
   */
  #discardImport(board: string): boolean {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(this.#path(board) + suffix, { force: true });
    let kept = false;
    if (!this.#signer) {
      let partial = false;
      try {
        kept = this.#keys.load(board) !== undefined;
      } catch (e) {
        if (!(e instanceof PartialKey)) throw e;
        partial = true;
      }
      if (partial || (kept && this.#importedKeys.has(board))) {
        this.#keys.remove(board);
        kept = false;
      }
      this.#importedKeys.delete(board);
    }
    syncDir(this.#dir);
    if (!kept) rmSync(this.#markerPath(board), { force: true });
    return kept;
  }

  #importPath(board: string): string {
    return join(this.#dir, `${board}.import`);
  }

  /** The secret prepareImport() made for `board`, if any. */
  #importSecret(board: string): string | undefined {
    const path = this.#importPath(board);
    if (!existsSync(path)) return undefined;
    const secret = readFileSync(path, "utf8").trim();
    sealKeyOf(secret); // throws on a malformed file
    return secret;
  }

  /**
   * Take in a board moved here (section 12.4 step 4): create its store and
   * key as create() does, then load `exportText` (from the old home's
   * move()) after the core verifies the whole chain and that its last write
   * is a `board.move` naming `locator`. `sealedSeed` is the board's seed as
   * the old home's move() sealed it to this host's prepareImport() key; it
   * opens only for this board and `locator`. With a host signer it is not
   * given (the signer must hold the same board key). A refused import
   * throws and leaves nothing behind but the import key, so it can be
   * repeated; one that a crash cuts short is cleaned up, or finished if it
   * had committed, at the next start. A board that already has a key here is
   * refused, unless a crash cut an import of it short here and the key is
   * the one just opened. After it the import key is deleted, and the board
   * serves as any other: retried envelopes get their original receipts and
   * new writes continue the chain.
   */
  import(board: string, exportText: string, locator: string, sealedSeed?: string): Promise<{ board: string; key: string; record: string }> {
    return this.#registry.run(async () => {
      this.#live();
      if (!ULID.test(board)) throw new Error(`board id ${JSON.stringify(board)} is not a ULID`);
      this.#fresh(board);
      // Still marked after #fresh: a crash cut an import short, and left a key.
      const again = existsSync(this.#markerPath(board));
      let seed: Uint8Array | undefined;
      let held: Uint8Array | undefined;
      if (this.#signer) {
        if (sealedSeed) throw new Error("this host signs with its own signer; it does not take a board seed");
      } else {
        if (sealedSeed === undefined) throw new Error(`board ${board} needs its sealed seed, from the old home's move(), to be imported here`);
        const secret = this.#importSecret(board);
        if (secret === undefined) throw new Error(`board ${board} has no import key here: call prepareImport("${board}") before the old home's move()`);
        const taken = () => new Error(`board ${board} already has a key here; it is not replaced`);
        held = this.#keys.load(board);
        if (held && !again) throw taken();
        seed = await openSeed(sealedSeed, secret, board, locator);
        if (held && hex(held) !== hex(seed)) throw taken();
      }
      // From here until the marker is gone, a crash leaves a store and a key
      // that the next start does not serve.
      if (!again) writeNew(this.#dir, `${board}.importing`, "");
      let open: (Open & { key: string }) | undefined;
      let record: unknown;
      try {
        if (seed && !held) {
          this.#keys.create(board, seed);
          this.#importedKeys.add(board);
        }
        // A fresh store, initialized and holding the board key in _cv_host,
        // exactly as create() leaves it; the import then fills it.
        open = this.#load(board, true);
        const res = open.board.importBoard(exportText, locator);
        record = (res.ok as { record?: unknown } | undefined)?.record;
        if (typeof record !== "string") throw new BoardRefused(`board ${board} import refused`, res);
        checkKey(board, open.key, open.board.lastReceipt());
      } catch (e) {
        open?.db.close();
        try {
          this.#discardImport(board);
        } catch (left) {
          // The marker stays, so what is left is never served.
          this.#report(left, { board, during: "import" });
        }
        throw e;
      }
      this.#importedKeys.delete(board);
      this.#boards.set(board, Promise.resolve(open));
      this.#rearm(open);
      this.#finishImport(board);
      return { board, key: open.key, record };
    });
  }

  /**
   * Open a partyline wake stream (spec section 9.3) for `agent` on a board:
   * send Hello, then the replay or Reset its cursor asks for, then each of
   * the agent's wake events as its write commits. The caller has checked
   * the token and that it names `agent`. When the board cannot serve the
   * stream this sends nothing and returns the refusal instead: `moved`,
   * `wrong_board`, or a host error.
   */
  async openWake(board: string, agent: string, socket: WakeSocket, cursor: Cursor | undefined): Promise<Json | undefined> {
    const ready = this.#serving(board);
    if (ready) return ready;
    const open = await this.#boards.get(board)!;
    // Moved or closed while this call waited.
    if (this.#closed) return { host_error: "host is closed" };
    if (open.moved) return movedRefusal(board, open.moved.home);
    let agents = this.#sockets.get(board);
    if (!agents) this.#sockets.set(board, (agents = new Map()));
    let set = agents.get(agent);
    const full = open.admission?.wake(set?.size ?? 0);
    if (full) {
      if (agents.size === 0) this.#sockets.delete(board);
      return rateLimited(full);
    }
    if (!set) agents.set(agent, (set = new Set()));
    set.add(socket);
    try {
      // Synchronous, so no write commits between the replay and live events.
      open.hub.open(socket, agent, cursor);
    } catch (e) {
      this.closeWake(board, agent, socket);
      this.#report(e, { board, during: "wake" });
      return { host_error: `board ${board} wake stream failed` };
    }
    return undefined;
  }

  /** Forget a wake socket that has closed. */
  closeWake(board: string, agent: string, socket: WakeSocket): void {
    const agents = this.#sockets.get(board);
    const set = agents?.get(agent);
    if (!agents || !set) return;
    set.delete(socket);
    if (set.size === 0) agents.delete(agent);
    if (agents.size === 0) this.#sockets.delete(board);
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
    const board = envelopeBoard(envelope);
    if (typeof board !== "string") return board;
    return this.#with(board, (o) => o.board.send(agent, envelope));
  }

  /**
   * Serve a federated `forward` frame (spec/v1.md section 12.5) that the
   * home machine's daemon has already checked: machine `machine` (its
   * key_id) speaks for `agent`. The board's `Policy.peer` takes the place of
   * the token check. A board this host never served is refused with
   * `wrong_board` and a moved one with `moved` (check 7).
   */
  async forward(machine: string, agent: string, envelope: unknown): Promise<Json> {
    const board = envelopeBoard(envelope);
    if (typeof board !== "string") return board;
    return this.#with(board, (o) => o.board.forward(machine, agent, envelope));
  }

  /**
   * Serve a federated `query` frame: `inbox`, `ack`, `ready`, `get_card`,
   * `list_cards` or `whoami` for `agent` on `board`, asked by machine `machine`, with the
   * tool's own arguments.
   * Peer policy runs first; each counts against the agent's read limit as
   * the MCP tools do, and so does a call for a tool this version does not
   * have, which is a `bad_request`. A `home` query names no agent: answer it
   * with home().
   */
  query(board: string, machine: string, agent: string, tool: string, args: Json = {}): Promise<Json> {
    return this.#with(board, (o) => {
      // Only a machine peer policy allows spends the agent's read budget, so
      // a denied machine cannot throttle another agent's reads. The core
      // asks peer policy again and gives the refusal (or the host error of a
      // policy that throws).
      const allowed = this.#peerAllows(o, machine, agent);
      return (allowed ? this.#limitRead(o, agent) : undefined) ?? o.board.query(machine, agent, tool, args);
    });
  }

  /** Whether the board's peer policy allows `machine` for `agent`; a throw is no. */
  #peerAllows(open: Open, machine: string, agent: string): boolean {
    try {
      return open.peer?.(machine, agent) === true;
    } catch {
      return false;
    }
  }

  /**
   * The agent's inbox after its cursor. With `wait`, a call that finds
   * nothing new is held (hold.ts) until a delivery to the agent commits, its
   * time is over, its signal fires, the board moves, a later call takes its
   * place (`heldCalls`) or the host stops. It is then answered by a second
   * read, which counts against the read limit like the first, once `check`
   * has said that the caller may have the page. `check` is also asked when the
   * signal had fired before the call could be held: the token may have ended
   * since it was accepted.
   */
  async inbox(board: string, agent: string, limit?: number, wait?: InboxWait): Promise<Json> {
    const read = (o: Open) => this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "inbox", agent } : { op: "inbox", agent, limit });
    if (!wait) return this.#with(board, read);
    let over = undefined as Promise<void> | undefined;
    let ended = false;
    const page = await this.#with(board, (o) => {
      const page = read(o);
      if (nothingNew(o.store, agent, page, wait.seen)) {
        over = this.#holds.hold(board, agent, wait, o.admission?.hold && ((held) => o.admission!.hold!(held)));
        ended = !over && wait.signal?.aborted === true;
      }
      return page;
    });
    if (ended) return (await wait.check?.()) ?? page;
    if (!over) return page;
    const began = performance.now();
    await over;
    wait.waited?.(performance.now() - began);
    return (await wait.check?.()) ?? this.#with(board, read);
  }

  /**
   * End every wait of an `inbox` call now, each with an ordinary answer, and
   * hold none from then on. Call it before you wait for the running requests
   * of a server that stops: a held call would keep it up to 50 seconds.
   */
  endHolds(): void {
    this.#holds.stop();
  }

  /** Counts against the read limit: one ack covers a whole inbox page, so an agent needs no more of them than `inbox` calls. */
  ack(board: string, agent: string, epoch: string, through: number): Promise<Json> {
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.write({ op: "ack", agent, epoch, through }));
  }

  ready(board: string, agent: string, limit?: number): Promise<Json> {
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.read(limit === undefined ? { op: "ready", agent } : { op: "ready", agent, limit }));
  }

  /**
   * One whole card, for its parties and for an agent that `ready` lists it
   * to; `unknown_card` for anyone else. Counted against the agent's read
   * limit.
   */
  getCard(board: string, agent: string, card: string): Promise<Json> {
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.read({ op: "get_card", agent, card_id: card }));
  }

  /** One page of the cards `getCard` would show the agent, by ID. Counted against its read limit. */
  listCards(board: string, agent: string, query: CardListQuery): Promise<Json> {
    // `query` first, so that nothing in it can replace the agent or the operation.
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.read({ ...query, op: "list_cards", agent }));
  }

  /** The agent's ID, inbox position and own policy edges. Counted against its read limit. */
  whoami(board: string, agent: string): Promise<Json> {
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.read({ op: "whoami", agent }));
  }

  /**
   * The cards an agent may see, for the A2A projection (a2a.ts): its own
   * cards as a party, and its `ready` list. Read-only, and counted against
   * the agent's read limit.
   */
  cards(board: string, agent: string, query: CardQuery = {}): Promise<Json> {
    return this.#with(board, (o) => this.#limitRead(o, agent) ?? o.board.read({ op: "cards", agent, ...query }));
  }

  /**
   * Expire every passed lease on a board now, in as many batches as it
   * takes, and drain the cascades they queue. Resolves once none is left,
   * or with a host error if an expiry failed (also reported to onError).
   */
  sweep(board: string): Promise<Json> {
    return this.#with(board, (open) => {
      let state: Settled;
      // Unpaced: the caller asked for everything now, and a paced pass
      // would only spin here until the pacer refilled.
      do state = this.#settle(open, false);
      while (state === "more");
      return state === "done" ? { ok: {} } : { host_error: "lease expiry failed; see onError" };
    });
  }

  /** End every wait, stop timers, wait for queued work, close every store and release the lock. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#holds.stop();
    await this.#registry.idle();
    for (const pending of this.#boards.values()) {
      const open = await pending.catch(() => undefined);
      if (!open) continue;
      this.#timers.clear(open.timer);
      open.armed++;
      await open.queue.idle();
      // A board that moved while queued closed its own store.
      if (!open.moved) open.db.close();
    }
    this.#boards.clear();
    this.#gone.clear();
    // 1001, going away: a client reconnects from its cursor.
    for (const board of [...this.#sockets.keys()]) this.#closeSockets(board, 1001, "host closing");
    this.#unwatchSockets();
    this.#lock.db.close();
    held.delete(this.#lock.path);
  }

  #live(): void {
    if (this.#closed) throw new Error("host is closed");
  }

  #path(board: string): string {
    return join(this.#dir, `${board}.sqlite`);
  }

  /** Refuse an id this host already has, in any state. */
  #fresh(board: string): void {
    // An import that failed or was cut short here, and is not all cleaned
    // up: do that first, or the next start would clean up a board made under
    // this id.
    if (!this.has(board) && existsSync(this.#markerPath(board))) this.#discardImport(board);
    if (this.#boards.has(board) || this.#gone.has(board) || this.#failed.has(board) || existsSync(this.#path(board))) {
      throw new Error(`board ${board} already exists`);
    }
  }

  /**
   * Whether the board in `dir` has moved away, read from its store with
   * plain SQL (no core, no key): a moved board's key may have been deleted.
   */
  #readGone(board: string): Gone | undefined {
    return this.#withStore(board, (store) => {
      const home = movedTo(store);
      return home === undefined ? undefined : { home, record: storedHomeRecord(store) };
    });
  }

  /** Read a board's store in `dir` with plain SQL, without opening the board. */
  #withStore<T>(board: string, read: (store: Store) => T): T {
    const db = new Database(this.#path(board), { readwrite: true });
    try {
      return read({
        sql: (statement, params) => db.query(statement).values(...params) as ReturnType<Store["sql"]>,
        transaction: (fn) => db.transaction(fn)(),
      });
    } finally {
      db.close();
    }
  }

  /** The operator's answer for a committed move: the export and the record. */
  #exported(board: string, exported: Json, gone: Gone): Moved {
    if (!("ok" in exported)) throw new BoardRefused(`board ${board} moved but did not export; repeat the move to export again`, exported);
    if (gone.record === undefined) throw new Error(`board ${board} has moved but keeps no home record`);
    // The seed is added by move(), sealed to the new home's key.
    return { export: JSON.stringify(exported.ok), record: gone.record };
  }

  /**
   * A repeated move of a board that has moved: to the same locator, reopen
   * its store with its key (still here) and export it again; nothing is
   * committed. Another locator is refused with `moved`.
   */
  #reexport(board: string, locator: string, gone: Gone): Promise<Moved> {
    if (gone.home !== locator) {
      return Promise.reject(new BoardRefused(`board ${board} has already moved elsewhere`, movedRefusal(board, gone.home)));
    }
    return this.#registry.run(() => {
      this.#live();
      if (!this.#signer && !this.#keys.load(board)) {
        throw new Error(`board ${board} has moved to ${gone.home} and its key was released; it cannot be exported again`);
      }
      // The core only reads the moved store: no timers, nothing settled.
      const open = this.#load(board, false);
      try {
        return this.#exported(board, open.board.exportBoard(), gone);
      } finally {
        open.db.close();
      }
    });
  }

  /**
   * Run `task` on the board's queue, then expire passed leases, drain
   * cascades and rearm the board's timer before the next task starts.
   */
  async #with(board: string, task: (o: Open) => Json): Promise<Json> {
    const ready = this.#serving(board);
    if (ready) return ready;
    const open = await this.#boards.get(board)!;
    return open.queue.run(() => {
      if (this.#closed) return { host_error: "host is closed" };
      // Moved while this call waited in the queue.
      if (open.moved) return movedRefusal(board, open.moved.home);
      try {
        return task(open);
      } finally {
        this.#settle(open);
      }
    });
  }

  /** Undefined for a board this host serves now, or the refusal a call to it gets. */
  #serving(board: string): Json | undefined {
    if (this.#closed) return { host_error: "host is closed" };
    // Section 12.4 step 2: a moved board refuses every call with `moved`.
    // (The MCP endpoint answers it before the token check; see mcp.ts.)
    const gone = this.#gone.get(board);
    if (gone) return movedRefusal(board, gone.home);
    // Why it failed went to onError, and is in unavailable(): this answer
    // can reach a client or another machine.
    if (this.#failed.has(board)) return { host_error: `board ${board} is unavailable` };
    if (!ULID.test(board) || !this.#boards.has(board)) {
      return refusal("wrong_board", `board ${board} is not hosted here`, 400);
    }
    return undefined;
  }

  /** Close every wake socket open on a board. */
  #closeSockets(board: string, code: number, reason: string): void {
    const agents = this.#sockets.get(board);
    this.#sockets.delete(board);
    for (const set of agents?.values() ?? []) {
      for (const socket of set) {
        try {
          socket.close(code, reason);
        } catch {
          // Already closed.
        }
      }
    }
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
    if (fresh) newDatabase(this.#path(board));
    const db = new Database(this.#path(board), { readwrite: true });
    try {
      db.run("PRAGMA journal_mode = WAL");
      // Receipts promise the write is stored: never trade that for speed.
      db.run("PRAGMA synchronous = FULL");
      db.run("PRAGMA busy_timeout = 5000");
      const core = Core.fromModule(this.#module);
      const policy = signer ? { ...this.#policy(board), sign: (m: Uint8Array) => signer.sign(m) } : this.#policy(board);
      const opened = core.call({ ...policy, sql: () => [] }, { op: "open", board, ...key }) as { ok?: { key: string } };
      if (!opened.ok) throw new Error(`board ${board} did not open: ${JSON.stringify(opened)}`);
      const store: Store = {
        sql: (statement, params) => db.query(statement).values(...params) as ReturnType<Store["sql"]>,
        transaction: (fn) => db.transaction(fn)(),
      };
      const hub = new Hub(
        store,
        (agent) => this.#sockets.get(board)?.get(agent) ?? [],
        {
          onError: (e) => this.#report(e, { board, during: "wake" }),
          inTransaction: () => db.inTransaction,
          metrics: this.#telemetry.metrics,
        },
      );
      const bunBoard = new BunBoard(core, db, policy, {
        beforeCommit: (c) => this.#stage(board, hub, c),
        onCommit: (c) => this.#emit(board, hub, c),
        onCommitError: (e) => this.#report(e, { board, during: "wake" }),
        id: board,
        telemetry: this.#telemetry,
        pacer: policy.admission?.pacer(board),
      });
      const init = bunBoard.init();
      if (!("ok" in init)) throw new Error(`board ${board} store refused: ${JSON.stringify(init)}`);
      checkKey(board, opened.ok.key, bunBoard.lastReceipt());
      // Record the board key on first open and hold it to that key on every
      // open after, so a board with no receipts yet cannot change key either.
      db.run("CREATE TABLE IF NOT EXISTS _cv_host (name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID");
      const recorded = db.query("SELECT value FROM _cv_host WHERE name = 'key'").values()[0]?.[0];
      if (recorded === undefined) db.run("INSERT INTO _cv_host (name, value) VALUES ('key', ?)", [opened.ok.key]);
      else if (recorded !== opened.ok.key) {
        throw new Error(`board ${board} key ${opened.ok.key} is not its recorded key ${String(recorded)}`);
      }
      return { id: board, board: bunBoard, now: () => policy.now(), db, store, hub, queue: new Queue(), timer: undefined, armed: 0, key: opened.ok.key, admission: policy.admission, peer: policy.peer };
    } catch (e) {
      db.close();
      throw e;
    }
  }

  /**
   * Store each wake event of a write in its recipient's channel, inside the
   * write's transaction: the events commit with the write or not at all. A
   * failure here is reported and loses only the hint (section 9.3); the
   * agent still reads the write from its inbox.
   */
  #stage(board: string, hub: Hub, committed: Committed): void {
    const frames: [string, string][] = [];
    for (const event of committed.wake) {
      const recipient = (event as { recipient?: unknown }).recipient;
      if (typeof recipient !== "string") continue;
      try {
        frames.push([recipient, hub.append(recipient, event).frame]);
      } catch (e) {
        // Inside the write's transaction: a reporter that throws must not
        // roll back the accepted write.
        this.#report(e, { board, during: "wake" });
      }
    }
    if (frames.length > 0) this.#staged.set(committed, frames);
  }

  /** Report an error through onError; a reporter that throws is ignored. */
  #report(error: unknown, context: { board: string; during: string }): void {
    try {
      this.#onError(error, context);
    } catch {
      // A broken reporter must not undo or skip the work around it.
    }
  }

  /** After a write commits: send its stored events to open sockets, then end the waits of their recipients and tell the listeners. */
  #emit(board: string, hub: Hub, committed: Committed): void {
    const frames = this.#staged.get(committed);
    this.#staged.delete(committed);
    // Each delivery on its own: one that throws (a reporter that throws, say)
    // must not cost the other recipients or the listeners below their event.
    for (const [recipient, frame] of frames ?? []) {
      try {
        hub.deliver(recipient, frame);
      } catch (e) {
        this.#report(e, { board, during: "wake" });
      }
    }
    for (const raw of committed.wake) {
      const event = raw as WakeEvent;
      this.#holds.end(board, event.recipient);
      for (const listener of this.#listeners) {
        try {
          listener(event);
        } catch (e) {
          this.#report(e, { board, during: "wake listener" });
        }
      }
    }
  }

  /**
   * Expire passed leases (at most SWEEP_BATCH, then yield), drain cascades,
   * and arm the timer for the next lease. Runs inside the board's queue.
   */
  #settle(open: Open, paced = true): Settled {
    if (this.#closed || open.moved) return "done";
    const now = open.now;
    let next: Expiry = null;
    // How long cascades still queued want before another pass (null: none queued).
    let cascades: number | null = null;
    const drain = () => {
      const drained = paced ? open.board.drainPaced() : open.board.drain(SWEEP_BATCH);
      if (drained.error) throw new Error(`cascade failed: ${JSON.stringify(drained.error)}`);
      // A long cascade queue: come back after other work, and after the
      // wait the pacer asked for.
      if (drained.more) cascades = drained.wait_ms ?? 0;
    };
    try {
      drain();
      // Passed leases expire even while cascades wait, so a long cascade
      // queue never holds back an expiry.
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
        // A moved store refuses expiry; a moved board is never settled, so
        // this only guards against the store moving under an open board.
        if (expired.error === "moved") {
          this.#disarm(open);
          return "done";
        }
        if (!("ok" in expired)) throw new Error(`expire ${next.card} failed: ${JSON.stringify(expired)}`);
        if (expired.ok === null) {
          // The core saw no passed lease (the clock and the row disagree):
          // do not spin on it; look again later.
          this.#arm(open, RETRY_MS);
          return "failed";
        }
        // The expiry's cascades join the queue; drain them now unless it waits.
        if (cascades === null) drain();
      }
    } catch (e) {
      this.#onError(e, { board: open.id, during: "lease expiry" });
      this.#arm(open, RETRY_MS);
      return "failed";
    }
    if (cascades !== null) {
      this.#arm(open, next ? Math.min(cascades, Math.max(0, next.at - now())) : cascades);
      return "more";
    }
    if (next) this.#arm(open, Math.max(0, next.at - now()));
    else this.#disarm(open);
    return "done";
  }

  /** A read refused by the board's read limit, or undefined to go ahead. */
  #limitRead(open: Open, agent: string): Json | undefined {
    const limited = open.admission?.read(open.id, agent);
    return limited ? rateLimited(limited) : undefined;
  }

  #rearm(open: Open): void {
    open.queue.run(() => this.#settle(open)).catch((e) => this.#onError(e, { board: open.id, during: "lease expiry" }));
  }

  #arm(open: Open, ms: number): void {
    this.#disarm(open);
    const token = open.armed;
    open.timer = this.#timers.set(() => {
      if (token !== open.armed || this.#closed || open.moved) return;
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
