// The board shell, independent of the SQLite binding: each write runs in one
// transaction of the store, and anything but a clean answer rolls it back.
// bun.ts adapts it to bun:sqlite; the Durable Object host adapts it to
// ctx.storage.sql and transactionSync.

import { canonicalize, checkPlain, parsePlain, PlainJsonError } from "@caravanserai/jcs";
import type { HostLimits, Pacer } from "./admission";
import { type Core, type Host, reentrantWrite, type SqlValue } from "./index";
import { type Telemetry, traceWrite } from "./telemetry";

type Json = Record<string, unknown>;

/**
 * Policy the shell supplies: everything in Host except SQL, and the
 * admission limits the host also applies outside writes (reads, wake
 * streams, cascade pacing) when the policy has them.
 */
export type Policy = Omit<Host, "sql"> & { admission?: HostLimits };

/** A policy document kept outside the host, for a board object that reads it again while it runs. */
export interface PolicySource<Env> {
  /** The document's text for one board. Anything but a string is a failure, null included. */
  read(board: string, env: Env): string | null | undefined | Promise<string | null | undefined>;
  /**
   * A policy over the document `text`. Throws for one with a mistake.
   * `replace` puts another document in force on that same policy; when it
   * throws, it has changed nothing.
   */
  open(text: string, board: string): { policy: Policy; replace(text: string): void };
  /** How old the last read may be when a call comes, in milliseconds. Default 30,000. 0 reads at every call. */
  maxAgeMs?: number;
}

/** The SQLite store a board runs on. Both calls are synchronous. */
export interface Store {
  /** Run one statement and return its rows as arrays of values. */
  sql(statement: string, params: SqlValue[]): SqlValue[][];
  /** Run `fn` in one transaction: commit if it returns, roll back if it throws. */
  transaction<T>(fn: () => T): T;
}

/** What every committed write returns under `ok`. */
export interface Committed {
  receipt: string;
  seq: number;
  wake: unknown[];
  cascades: boolean;
}

export interface Options {
  /**
   * Called inside each write's transaction, after the core accepted it and
   * before it commits, for the same writes as onCommit. What it stores
   * commits or rolls back with the write. A throw rolls the write back, so
   * catch anything that must not. The write is still in progress, so a call
   * to the same board from here is refused with `reentrant_write`.
   */
  beforeCommit?: (committed: Committed) => void;
  /**
   * Called after each write commits, including the expiries and cascades
   * the shell runs on its own, so the caller can send every wake event. The
   * write is over, so it may use the board.
   */
  onCommit?: (committed: Committed) => void;
  /**
   * Called when onCommit throws. The write has already committed, so the
   * error never reaches the caller as a failed write. Default: console.error.
   */
  onCommitError?: (error: unknown, committed: Committed) => void;
  /** The board id, for span attributes (telemetry.ts). */
  id?: string;
  /**
   * Paces cascades (admission.ts): a send drains at most `pacer.batch`,
   * and `drainPaced` stops when the pacer says to wait. Without one, a
   * send drains DRAIN_BATCH and nothing waits.
   */
  pacer?: Pacer;
  /**
   * Where writes are counted and traced. Spans go to the global OpenTelemetry
   * tracer when no tracer is given; nothing is counted without `metrics`.
   */
  telemetry?: Telemetry;
}

/**
 * Cascades one drain runs before handing back: a failure can queue one per
 * dependent card, and the rest are left for the host's settle pass, so one
 * request never holds the store for the whole queue.
 */
export const DRAIN_BATCH = 64;

/**
 * Longest envelope text the shell hands to the core, in UTF-8 bytes. The
 * core limits the stored form (262,144 bytes); this limits what is copied
 * into its memory, which never shrinks, whatever the text is padded with.
 */
export const MAX_ENVELOPE_TEXT = 4 * 1024 * 1024;

/** The stored-envelope limit (spec/v1.md section 3.1). */
const MAX_ENVELOPE_BYTES = 262_144;

const utf8 = new TextEncoder();

function textTooLarge(text: string): Json | undefined {
  // UTF-8 is never shorter than the string and at most three times as long,
  // so most texts are judged without encoding them.
  if (text.length * 3 <= MAX_ENVELOPE_TEXT) return undefined;
  if (text.length <= MAX_ENVELOPE_TEXT && utf8.encode(text).length <= MAX_ENVELOPE_TEXT) return undefined;
  return tooLarge("envelope text is too large", MAX_ENVELOPE_TEXT);
}

function tooLarge(message: string, limit: number): Json {
  return { error: "too_large", message, details: { limit }, status: 413 };
}

function notPlain(e: unknown): Json {
  if (!(e instanceof PlainJsonError)) throw e;
  return { error: "not_plain_json", message: "envelope is not plain JSON", details: { reason: e.reason }, status: 400 };
}

/**
 * The refusal for an envelope that names no board, for a host that picks the
 * board by the envelope and so has no core to ask. The checks of section 7
 * step 2 that come before the shape still come first.
 */
export function refuseBoardless(envelope: unknown): Json {
  let value: unknown = envelope;
  if (typeof envelope === "string") {
    const large = textTooLarge(envelope);
    if (large) return large;
  }
  try {
    if (typeof envelope === "string") value = parsePlain(envelope);
    else checkPlain(envelope);
  } catch (e) {
    return notPlain(e);
  }
  if (value === null || typeof value !== "object" || (value as Json).v !== 1) {
    return { error: "unsupported_version", message: "unsupported envelope version", details: { supported: [1] }, status: 400 };
  }
  if (utf8.encode(canonicalize(value as Parameters<typeof canonicalize>[0])).length > MAX_ENVELOPE_BYTES) {
    return tooLarge("stored envelope is too large", MAX_ENVELOPE_BYTES);
  }
  return { error: "bad_envelope", message: "envelope needs a board", details: { path: "board" }, status: 400 };
}

class Rollback extends Error {
  constructor(readonly response: Json) {
    super("rollback");
  }
}

function randomHex(bytes: number): string {
  let out = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * Refuse a board whose key is not the one its last receipt was signed with:
 * a swapped seed or signer would fork the receipt chain (section 8.5).
 */
export function checkKey(board: string, key: string, lastReceipt: string | undefined): void {
  if (lastReceipt === undefined) return;
  const signed = typeof lastReceipt === "string" ? (JSON.parse(lastReceipt) as Json).key : undefined;
  if (signed !== key) {
    throw new Error(`board ${board} key ${key} does not match its receipts (signed by ${String(signed)})`);
  }
}

/**
 * Where the board in `store` has moved to, read straight from the store: a
 * moved board's host may have deleted its key and cannot open the core.
 * Undefined for a board that has not moved or a store not yet created.
 */
export function movedTo(store: Store): string | undefined {
  return metaValue(store, "moved_to");
}

/** The newest home record kept in `store`, read the same way as `movedTo`. */
export function storedHomeRecord(store: Store): string | undefined {
  return metaValue(store, "home_record");
}

function metaValue(store: Store, k: string): string | undefined {
  const table = store.sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'", []);
  if (table.length === 0) return undefined;
  const v = store.sql("SELECT v FROM meta WHERE k = ?", [k])[0]?.[0];
  return typeof v === "string" ? v : undefined;
}

/** Whether a write's `ok` is a committed write (it carries a receipt). */
function committed(ok: unknown): ok is Committed {
  return ok !== null && typeof ok === "object" && "receipt" in ok;
}

/** Writes and reads running now, on any board: more than one when a callback of one calls another board. */
let running = 0;

/**
 * Whether a board of this process is in the middle of a write or a read, so
 * the caller is a policy, a signer or a beforeCommit that it called. For
 * code that changes a policy, which must not happen in the middle of a write
 * (spec section 12.5). Not so in onCommit: that write is over.
 */
export function inWrite(): boolean {
  return running > 0;
}

export class Board {
  readonly #host: Host;
  readonly #store: Store;
  readonly #beforeCommit: ((c: Committed) => void) | undefined;
  readonly #onCommit: ((c: Committed) => void) | undefined;
  readonly #onCommitError: (error: unknown, c: Committed) => void;
  readonly #id: string | undefined;
  readonly #telemetry: Telemetry | undefined;
  readonly #pacer: Pacer | undefined;
  readonly #admission: HostLimits | undefined;
  /** A write is running, from before its transaction until after it. */
  #busy = false;
  /** Cascades the last send drained, taken from the next paced drain's batch. */
  #spent = 0;

  constructor(
    readonly core: Core,
    store: Store,
    policy: Policy,
    options: Options = {},
  ) {
    this.#store = store;
    this.#beforeCommit = options.beforeCommit;
    this.#onCommit = options.onCommit;
    this.#onCommitError = options.onCommitError ?? ((e) => console.error("onCommit failed", e));
    this.#id = options.id;
    this.#telemetry = options.telemetry;
    this.#pacer = options.pacer;
    this.#admission = policy.admission;
    this.#host = { ...policy, sql: (statement, params) => store.sql(statement, params) };
  }

  /** The body of the board's latest receipt, or undefined before its first write. */
  lastReceipt(): string | undefined {
    return this.#store.sql("SELECT body FROM receipts ORDER BY seq DESC LIMIT 1", [])[0]?.[0] as string | undefined;
  }

  /**
   * Run one request in its own transaction; roll back unless it succeeded.
   * A write (not a read) is traced and counted (telemetry.ts). `pacer` hears
   * of a write that commits before onCommit does, whose listener may replace
   * the limits: a cascade is paid for under those it was written under.
   */
  write(request: Json, pacer?: Pacer): Json {
    return traceWrite(this.#telemetry, this.#id, typeof request.op === "string" ? request.op : "", () => this.#write(request, pacer));
  }

  #write(request: Json, pacer?: Pacer): Json {
    // A policy, signer or beforeCommit that calls back into the board. The
    // core refuses a write inside its own, but not one inside the rest of
    // the transaction, so the shell refuses all of them, before touching
    // anything the running write uses.
    if (this.#busy) return reentrantWrite();
    this.#busy = true;
    running++;
    let res: Json;
    // Whether this write committed, for admission's shared capacity.
    let done = false;
    try {
      res = this.#store.transaction(() => {
        const r = this.core.call(this.#host, request);
        if ("error" in r || "host_error" in r) throw new Rollback(r);
        if (this.#beforeCommit && committed(r.ok)) this.#beforeCommit(r.ok);
        return r;
      });
      done = committed(res.ok);
    } catch (e) {
      if (e instanceof Rollback) return e.response;
      throw e;
    } finally {
      this.#busy = false;
      running--;
      this.#admission?.finish(done);
    }
    if (done) pacer?.took();
    const ok = res.ok;
    if (this.#onCommit && committed(ok)) {
      try {
        this.#onCommit(ok);
      } catch (e) {
        try {
          this.#onCommitError(e, ok);
        } catch {
          // The write has committed; a broken error handler must not make
          // it look failed. Nothing is left to report to.
        }
      }
    }
    return res;
  }

  /** Create the store, or check that it belongs to this board. */
  init(): Json {
    return this.write({ op: "init", nonce: randomHex(16) });
  }

  /** Read-only requests still run in a transaction, for a consistent snapshot. */
  read(request: Json): Json {
    return this.write(request);
  }

  /**
   * Send an envelope the way section 7 asks: expire a lapsed lease first (its
   * own write), retry, then drain cascades one transaction each.
   *
   * A store that throws before the send commits throws out of here, as it
   * does from `write` and `read`: nothing was written, so the caller sees the
   * failure and may retry. Only after the commit are failures returned
   * instead (`cascade_error`), because a throw would hide the receipt.
   */
  send(agent: string, envelope: unknown): Json {
    return this.#deliver({ op: "send", agent }, envelope);
  }

  /**
   * Serve a federated `forward` frame (spec/v1.md section 12.5) that the
   * home machine's daemon has checked: machine `machine` (its key_id) speaks
   * for `agent`. Peer policy (`Policy.peer`) takes the place of the token
   * check; otherwise this is `send`, expire-first and cascades included.
   */
  forward(machine: string, agent: string, envelope: unknown): Json {
    return this.#deliver({ op: "forward", machine, agent }, envelope);
  }

  /**
   * Serve a federated `query` frame: `inbox`, `ack`, `ready`, `get_card`,
   * `list_cards` or `whoami` for `agent`, asked by machine `machine`. Peer
   * policy runs first, then any other tool is a `bad_request`. Every answer
   * stays within the frame limit.
   */
  query(machine: string, agent: string, tool: string, args: Json = {}): Json {
    return this.write({ op: "query", machine, agent, tool, args });
  }

  #deliver(request: Json, envelope: unknown): Json {
    // Raw JSON text (an HTTP body) goes to the core as is, so it sees
    // duplicate names. A parsed value is checked first: JSON.stringify would
    // otherwise turn NaN into null and drop undefined members silently.
    let text: string;
    if (typeof envelope === "string") {
      text = envelope;
    } else {
      try {
        checkPlain(envelope);
      } catch (e) {
        return notPlain(e);
      }
      text = JSON.stringify(envelope);
    }
    const large = textTooLarge(text);
    if (large) return large;
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = this.write({ ...request, envelope: text });
      if (typeof res.expire_first === "string") {
        // A failed expiry rolled back: report it instead of retrying a
        // write that would meet the same lapsed lease.
        const expired = this.write({ op: "expire", card: res.expire_first });
        if (!("ok" in expired)) return expired;
        continue;
      }
      if (!("ok" in res)) return res;
      // The send itself committed, so its receipt is returned whatever the
      // cascades do. A cascade that fails, or throws, stays queued (the next
      // drain retries it); the caller learns of it here. Cascades past the
      // first batch are left for the next drain (the hosts' settle pass),
      // and `cascades_pending` says so to a caller driving the board directly.
      let drained: Drained;
      this.#spent = 0;
      try {
        drained = this.drainPaced();
        this.#spent = drained.drained;
      } catch (e) {
        return { ...res, cascade_error: { host_error: e instanceof Error ? e.message : String(e) } };
      }
      if (drained.error) return { ...res, cascade_error: drained.error };
      return drained.more ? { ...res, cascades_pending: true } : res;
    }
    // The core only asks to expire the envelope's own card, and a committed
    // expiry clears its lease, so this is reached only through a bug. It is
    // reported like any other host failure, not thrown.
    return { host_error: "expire-first did not settle after 8 expiries" };
  }

  /**
   * The board's newest home record (section 12.3) as canonical JSON. The
   * first call signs one for `locator`, the board's own address; later
   * calls return the stored record, which after a move names the new home.
   */
  homeRecord(locator: string): Json {
    return this.write({ op: "home", locator });
  }

  /**
   * Move the board to `locator` (section 12.4): run every queued cascade,
   * then commit `board.move` as the board's last write. `ok` carries the
   * move's receipt and the home record naming the new home. A cascade that
   * fails is returned as is and nothing moves. `from` is this home's own
   * locator, when the host knows it, so a move to where the board already
   * lives is refused even before its first home record.
   *
   * The drain is unpaced on purpose: section 12.4 has queued cascades commit
   * before the move, and the old home refuses every write after it, so a
   * cascade the pacer held back would never commit. A move is an operator
   * action, not a client write, so admission does not limit it.
   */
  move(locator: string, from?: string): Json {
    const drained = this.drain();
    if (drained.error) return drained.error;
    return this.write(from === undefined ? { op: "move", locator } : { op: "move", locator, from });
  }

  /** The moved board's tables, signed by the board key, for its new home's `importBoard`. */
  exportBoard(): Json {
    return this.read({ op: "export" });
  }

  /**
   * Load a moved board into this fresh store as its home at `locator`,
   * after verifying the export's signature and the whole chain against this
   * board's key, and that its last write is a `board.move` naming `locator`.
   */
  importBoard(exportText: string, locator: string): Json {
    return this.write({ op: "import", export: exportText, locator });
  }

  /**
   * Run queued cascades, one transaction each, until the queue is empty,
   * one fails, or `limit` have run. A step that only drops entries whose
   * card has already ended counts toward the limit, but writes nothing and
   * so costs the pacer nothing. A failed cascade stays queued and is
   * returned as `error`. At the limit the queue is checked without writing,
   * and `more` is set only if a cascade is still queued (one whose dependent
   * has since gone terminal counts, so the next drain may run none).
   */
  drain(limit = Number.POSITIVE_INFINITY, pacer?: Pacer): Drained {
    let drained = 0;
    for (let steps = 0; steps < limit; steps++) {
      const wait = pacer?.wait() ?? 0;
      if (wait > 0) {
        const queued = this.read({ op: "cascades_queued" });
        if (!("ok" in queued)) return { drained, error: queued };
        return queued.ok === true ? { drained, more: true, wait_ms: wait } : { drained };
      }
      const res = this.write({ op: "cascade_next" }, pacer);
      if (!("ok" in res)) return { drained, error: res };
      if (res.ok === null) return { drained };
      if (committed(res.ok)) drained++; // else dropped
    }
    const queued = this.read({ op: "cascades_queued" });
    if (!("ok" in queued)) return { drained, error: queued };
    return queued.ok === true ? { drained, more: true } : { drained };
  }

  /**
   * One batch of cascades as the board's pacer allows: at most its batch,
   * stopping early with `wait_ms` when the pacer says to wait. Without a
   * pacer, DRAIN_BATCH with no waiting.
   *
   * A send drains a batch itself, and the host's settle pass runs right after
   * it, before any other client: the first drain after a send has only what
   * the send left of the batch, so the two together write one.
   */
  drainPaced(): Drained {
    const batch = Math.max(0, (this.#pacer?.batch ?? DRAIN_BATCH) - this.#spent);
    this.#spent = 0;
    return this.drain(batch, this.#pacer);
  }
}

/** How a drain ended. `more`: cascades are still queued; `wait_ms`: the pacer asked to wait that long first. */
export interface Drained {
  drained: number;
  error?: Json;
  more?: true;
  wait_ms?: number;
}
