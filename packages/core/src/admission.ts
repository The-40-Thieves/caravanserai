// Admission limits (spec/v1.md section 7 step 5 and section 14; numbers
// from design/0002-threat-model.md section 6). Host policy, not protocol:
// every limit has a default the operator can change, and `null` turns one
// off. Both hosts use this file unchanged: no Bun or Workers APIs, and every
// call is synchronous, because the core asks for admission inside the write
// transaction.
//
// What counts toward a limit lives in two places. Facts about the board
// (stored bytes, unacknowledged deliveries, when a lease was last set) come
// from the core in each admission request, so they survive restarts. Rates
// are token buckets in memory: a restart or a Durable Object eviction
// refills them, which only ever lets a little more through.

/** What the core sends with each client write it asks to admit. */
export interface AdmitRequest {
  board: string;
  sender: string;
  kind: string;
  recipient: string;
  card: string | null;
  /** Length of the canonical stored envelope, in bytes. */
  bytes: number;
  /** For `card.claim` and `card.heartbeat`: the lease asked for. */
  lease_ms: number | null;
  /** For agent kinds: deliveries to `recipient` not yet acknowledged. */
  waiting: number | null;
  /** Canonical bytes of every envelope the board stores. */
  stored_bytes: number;
  /** Canonical bytes of the stored envelopes `sender` sent. What the board writes itself counts toward no sender. */
  sender_stored_bytes: number;
  /** For `card.heartbeat` on a held card: when its lease was last set, and its length. */
  renewed_at: number | null;
  held_lease_ms: number | null;
  /**
   * A heartbeat, a transition to a terminal state, or the `result` that
   * closes an open assign. Other replies, `progress` included, are not:
   * nothing bounds how many an open assign may get.
   */
  finishing: boolean;
}

/** A refusal: `rate_limited` with `retry_after_ms`, naming the limit. */
export interface Limited {
  retry_after_ms: number;
  limit: string;
}

/** A token bucket's sustained rate and burst. */
export interface Rate {
  perSecond: number;
  burst: number;
}

/** Every limit. `null` turns that limit off. */
export interface Limits {
  /** Writes per (board, sender). Default 20 per second, burst 100. */
  writesPerSender: Rate | null;
  /** Writes per board. Default 200 per second, burst 1,000. */
  writesPerBoard: Rate | null;
  /** A card's heartbeats are at least `lease_ms / heartbeatDivisor` apart. Default 10. */
  heartbeatDivisor: number | null;
  /** `card.create` per (board, sender) per hour. Default 1,000. */
  createsPerHour: number | null;
  /** Unacknowledged deliveries per (board, recipient) before agent kinds to it are refused. Default 10,000. */
  waitingDeliveries: number | null;
  /** Canonical bytes a board stores before all but small finishing writes are refused (`FINISHING_BYTES`). Default 1 GiB. */
  storedBytes: number | null;
  /**
   * Canonical bytes one sender may have stored on a board before all but
   * its small finishing writes are refused. Default 256 MiB, a quarter of
   * the default `storedBytes`; it does not follow a changed one.
   */
  storedBytesPerSender: number | null;
  /** Longest `lease_ms` a claim or heartbeat may ask for. Default none (the spec's 1 hour); hosted boards 30 minutes. */
  leaseMsMax: number | null;
  /** Cascade writes per board. Default 100 per second, burst 100. */
  cascades: Rate | null;
  /** Cascades a host writes before letting other work run. Default 10. */
  cascadeBatch: number;
  /** `inbox`, `ready`, `get_card`, `list_cards`, `whoami`, `ack` and A2A card reads together, per (board, agent). Default 20 per second, burst 50. */
  readsPerAgent: Rate | null;
  /** Open wake streams per (board, agent). Default 4. */
  wakeConnections: number | null;
  /** `inbox` calls held at once for a delivery, per (board, agent). They are not wake streams. One more ends the oldest. Default 3. */
  heldCalls: number | null;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  writesPerSender: { perSecond: 20, burst: 100 },
  writesPerBoard: { perSecond: 200, burst: 1_000 },
  heartbeatDivisor: 10,
  createsPerHour: 1_000,
  waitingDeliveries: 10_000,
  storedBytes: 1024 ** 3,
  storedBytesPerSender: 1024 ** 3 / 4,
  leaseMsMax: null,
  cascades: { perSecond: 100, burst: 100 },
  cascadeBatch: 10,
  readsPerAgent: { perSecond: 20, burst: 50 },
  wakeConnections: 4,
  heldCalls: 3,
});

/** The defaults for a hosted board: leases of at most 30 minutes. */
export const HOSTED_LIMITS: Readonly<Limits> = Object.freeze({ ...DEFAULT_LIMITS, leaseMsMax: 1_800_000 });

/**
 * How long a refusal asks the sender to wait when waiting will not by
 * itself clear it (storage full, too long a lease): the sender should look
 * at `limit` rather than retry in a loop.
 */
export const STUCK_RETRY_MS = 60_000;

/** How long a full delivery backlog asks the sender to wait for the reader. */
export const WAITING_RETRY_MS = 5_000;

/**
 * Largest finishing write a full board still takes, in canonical bytes, so
 * that work in flight can always end in short form. A larger one is held to
 * the cap like any other write.
 */
export const FINISHING_BYTES = 4_096;

/**
 * How far past a stored-bytes cap small finishing writes may go together: a
 * tenth of the cap. Past that only a small terminal transition is taken.
 * Each card has at most one, so the open cards bound what they add.
 */
export const FINISHING_RESERVE_DIVISOR = 10;

/** The rate of a limit that is off: its buckets keep what they hold, and gain nothing. */
const OFF: Rate = { perSecond: 0, burst: Number.POSITIVE_INFINITY };

/** Buckets kept per map before full (idle) ones are dropped. */
export const PRUNE_AT = 10_000;
/** What a prune leaves at most, so the next prune is PRUNE_AT - PRUNE_TO new keys away. */
export const PRUNE_TO = 7_500;

class Bucket {
  #rate: Rate;
  #tokens: number;
  #at: number;

  constructor(rate: Rate, now: number) {
    this.#rate = rate;
    this.#tokens = rate.burst;
    this.#at = now;
  }

  /** Go on at another rate. What it holds stays, cut to the new burst. */
  change(rate: Rate, now: number): void {
    this.#refill(now);
    this.#rate = rate;
    this.#tokens = Math.min(rate.burst, this.#tokens);
  }

  #refill(now: number): void {
    if (now > this.#at) {
      this.#tokens = Math.min(this.#rate.burst, this.#tokens + ((now - this.#at) * this.#rate.perSecond) / 1000);
      this.#at = now;
    }
  }

  /** Milliseconds until one token is there; 0 if it is now. */
  wait(now: number): number {
    this.#refill(now);
    return this.#tokens >= 1 ? 0 : Math.ceil(((1 - this.#tokens) * 1000) / this.#rate.perSecond);
  }

  take(now: number): void {
    this.#refill(now);
    this.#tokens -= 1;
  }

  full(now: number): boolean {
    this.#refill(now);
    return this.#tokens >= this.#rate.burst;
  }
}

/**
 * Token buckets by key, least recently used first. At PRUNE_AT keys, a new
 * key drops every full (idle) bucket, then the least recently used ones
 * down to PRUNE_TO: the map stays bounded, and the scan runs once per
 * PRUNE_AT - PRUNE_TO new keys, never once per key. A dropped bucket that
 * was not full comes back full; the least recently used have had the most
 * time to refill.
 */
export class Buckets {
  readonly #map = new Map<string, Bucket>();
  #rate: Rate | null;

  /** `null` for a limit that is off. */
  constructor(rate: Rate | null) {
    this.#rate = rate;
  }

  /** Whether the limit is on. While it is off, no bucket is to be asked. */
  get on(): boolean {
    return this.#rate !== null;
  }

  /**
   * Change the rate, or turn the limit off with `null`. No bucket gains by
   * it. The buckets stay while the limit is off, and time stops for them:
   * turned on again, each has at most what it had when the limit went off.
   */
  change(rate: Rate | null, now: number): void {
    this.#rate = rate;
    for (const b of this.#map.values()) b.change(rate ?? OFF, now);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: string, now: number): Bucket {
    let b = this.#map.get(key);
    if (b) {
      // Most recently used goes last.
      this.#map.delete(key);
      this.#map.set(key, b);
      return b;
    }
    if (this.#map.size >= PRUNE_AT) {
      for (const [k, v] of this.#map) if (v.full(now)) this.#map.delete(k);
      for (const k of this.#map.keys()) {
        if (this.#map.size <= PRUNE_TO) break;
        this.#map.delete(k);
      }
    }
    this.#map.set(key, (b = new Bucket(this.#rate ?? OFF, now)));
    return b;
  }
}

/** Whether storing `r` on top of `stored` bytes passes `cap` by more than a finishing write may. */
function overStored(r: AdmitRequest, stored: number, cap: number | null): boolean {
  if (cap === null) return false;
  const total = stored + r.bytes;
  if (total <= cap) return false;
  if (!r.finishing || r.bytes > FINISHING_BYTES) return true;
  return r.kind !== "card.transition" && total > cap + Math.floor(cap / FINISHING_RESERVE_DIVISOR);
}

function checkRate(rate: Rate | null, path: string): void {
  if (rate === null) return;
  if (!(rate.perSecond > 0) || !Number.isFinite(rate.perSecond)) throw new RangeError(`${path}.perSecond must be a positive number`);
  if (!(rate.burst >= 1) || !Number.isFinite(rate.burst)) throw new RangeError(`${path}.burst must be at least 1`);
}

function checkCount(n: number | null, path: string): void {
  if (n === null) return;
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError(`${path} must be a positive integer`);
}

/** Check every limit, so a typo fails at startup instead of admitting everything. */
export function checkLimits(limits: Limits): void {
  checkRate(limits.writesPerSender, "writesPerSender");
  checkRate(limits.writesPerBoard, "writesPerBoard");
  checkRate(limits.cascades, "cascades");
  checkRate(limits.readsPerAgent, "readsPerAgent");
  checkCount(limits.heartbeatDivisor, "heartbeatDivisor");
  checkCount(limits.createsPerHour, "createsPerHour");
  checkCount(limits.waitingDeliveries, "waitingDeliveries");
  checkCount(limits.storedBytes, "storedBytes");
  checkCount(limits.storedBytesPerSender, "storedBytesPerSender");
  checkCount(limits.leaseMsMax, "leaseMsMax");
  checkCount(limits.cascadeBatch, "cascadeBatch");
  checkCount(limits.wakeConnections, "wakeConnections");
  checkCount(limits.heldCalls, "heldCalls");
}

/** Every limit, checked: the ones given over `DEFAULT_LIMITS`. */
function complete(limits: Partial<Limits>): Readonly<Limits> {
  const all: Limits = { ...DEFAULT_LIMITS, ...limits };
  checkLimits(all);
  return Object.freeze(all);
}

const hourly = (n: number | null): Rate | null => (n === null ? null : { perSecond: n / 3600, burst: n });

/** Paces one board's cascades: ask before each write, then record it. */
export interface Pacer {
  /** Milliseconds until the next cascade may be written; 0 if now. */
  wait(): number;
  /** One cascade was written. */
  took(): void;
  /** Cascades to write before letting other work run. Read it for each batch: it can change. */
  readonly batch: number;
}

/**
 * The limits a host applies outside the write path: reads, wake streams,
 * waiting `inbox` calls and cascade pacing. A policy carries them as `admission`.
 */
export interface HostLimits {
  /** Admit an `inbox`, `ready`, `get_card`, `list_cards`, `whoami`, `ack` or A2A card read, or say how long to wait. */
  read(board: string, agent: string): Limited | undefined;
  /** Whether an agent with `open` wake streams on a board may open another. */
  wake(open: number): Limited | undefined;
  /**
   * Whether an agent with `held` waiting `inbox` calls on a board may have
   * another beside them. If not, the host ends the oldest, early and with an
   * ordinary page. Optional: a host puts no limit on them without it.
   */
  hold?(held: number): boolean;
  /** The cascade pacer for one board. */
  pacer(board: string): Pacer;
  /**
   * Called by the board after every write, with whether it committed, so
   * capacity shared by every sender is spent only by writes that commit.
   * Required: the board-wide write limit is spent here.
   */
  finish(committed: boolean): void;
}

/**
 * The admission limits of one host. Every state is keyed by board, so one
 * instance can serve many boards.
 */
export class Admission implements HostLimits {
  #limits: Readonly<Limits>;
  readonly #now: () => number;
  readonly #senders: Buckets;
  readonly #boards: Buckets;
  readonly #creates: Buckets;
  readonly #cascades: Buckets;
  readonly #reads: Buckets;
  /** The board bucket the write being run will spend if it commits (`finish`). */
  #pending: Bucket | undefined;

  constructor(limits: Partial<Limits> = {}, now: () => number = Date.now) {
    const all = (this.#limits = complete(limits));
    this.#now = now;
    this.#senders = new Buckets(all.writesPerSender);
    this.#boards = new Buckets(all.writesPerBoard);
    this.#creates = new Buckets(hourly(all.createsPerHour));
    this.#cascades = new Buckets(all.cascades);
    this.#reads = new Buckets(all.readsPerAgent);
  }

  /** The limits in force. */
  get limits(): Readonly<Limits> {
    return this.#limits;
  }

  /**
   * Put other limits in force, in place of all the ones before, for every
   * holder of this object and of its pacers. They are taken as the
   * constructor takes them: one that is not given has its default. Limits
   * that make no sense throw, and change nothing.
   *
   * Nobody gets a fresh allowance: what a bucket holds stays, cut to the new
   * burst, and fills at the new rate. A limit that is turned off and on
   * again goes on where it stopped (`Buckets.change`), so its buckets do not
   * refill meanwhile. A lower `wakeConnections` closes no open stream, and a
   * lower `heldCalls` ends no wait before the agent's next one.
   */
  replace(limits: Partial<Limits>): void {
    const all = complete(limits);
    const now = this.#now();
    this.#limits = all;
    this.#senders.change(all.writesPerSender, now);
    this.#boards.change(all.writesPerBoard, now);
    this.#creates.change(hourly(all.createsPerHour), now);
    this.#cascades.change(all.cascades, now);
    this.#reads.change(all.readsPerAgent, now);
  }

  /**
   * Admit a client write, or say how long to wait and which limit refused.
   * The sender's own buckets are spent now, so a sender pays for its
   * refused writes; the board-wide bucket, which every sender shares, is
   * spent only when the board reports the write committed (`finish`), so
   * writes a later check refuses (no edge, say) cannot use up other
   * senders' capacity. The core runs one write at a time, synchronously,
   * so at most one write is pending.
   */
  admit(r: AdmitRequest): Limited | undefined {
    const l = this.limits;
    const now = this.#now();
    this.#pending = undefined;
    if (l.leaseMsMax !== null && r.lease_ms !== null && r.lease_ms > l.leaseMsMax) {
      return { retry_after_ms: STUCK_RETRY_MS, limit: "lease_ms" };
    }
    if (overStored(r, r.stored_bytes, l.storedBytes)) {
      return { retry_after_ms: STUCK_RETRY_MS, limit: "stored_bytes" };
    }
    if (overStored(r, r.sender_stored_bytes, l.storedBytesPerSender)) {
      return { retry_after_ms: STUCK_RETRY_MS, limit: "stored_bytes_per_sender" };
    }
    if (l.waitingDeliveries !== null && r.waiting !== null && r.waiting >= l.waitingDeliveries) {
      return { retry_after_ms: WAITING_RETRY_MS, limit: "waiting_deliveries" };
    }
    if (l.heartbeatDivisor !== null && r.kind === "card.heartbeat" && r.renewed_at !== null && r.held_lease_ms !== null) {
      const next = r.renewed_at + Math.floor(r.held_lease_ms / l.heartbeatDivisor);
      if (now < next) return { retry_after_ms: next - now, limit: "heartbeat" };
    }
    // Every bucket must have a token before any is spent, so a write one
    // limit refuses costs nothing against the others.
    const take: Bucket[] = [];
    const candidates: [Buckets | undefined, string, string][] = [
      [r.kind === "card.create" ? this.#creates : undefined, `${r.board}\n${r.sender}`, "creates_per_hour"],
      [this.#senders, `${r.board}\n${r.sender}`, "writes_per_sender"],
      [this.#boards, r.board, "writes_per_board"],
    ];
    for (const [buckets, key, limit] of candidates) {
      if (!buckets?.on) continue;
      const b = buckets.get(key, now);
      const wait = b.wait(now);
      if (wait > 0) return { retry_after_ms: wait, limit };
      take.push(b);
    }
    const board = this.#boards.on ? this.#boards.get(r.board, now) : undefined;
    for (const b of take) if (b !== board) b.take(now);
    this.#pending = board;
    return undefined;
  }

  /** Spend the board-wide token of the write just run, if it committed. */
  finish(committed: boolean): void {
    const b = this.#pending;
    this.#pending = undefined;
    if (b && committed) b.take(this.#now());
  }

  /** Admit an `inbox`, `ready`, `get_card`, `list_cards`, `whoami`, `ack` or A2A card read, or say how long to wait. */
  read(board: string, agent: string): Limited | undefined {
    if (!this.#reads.on) return undefined;
    const now = this.#now();
    const b = this.#reads.get(`${board}\n${agent}`, now);
    const wait = b.wait(now);
    if (wait > 0) return { retry_after_ms: wait, limit: "reads_per_agent" };
    b.take(now);
    return undefined;
  }

  /** Whether an agent with `open` wake streams on a board may open another. */
  wake(open: number): Limited | undefined {
    const max = this.limits.wakeConnections;
    return max !== null && open >= max ? { retry_after_ms: 1_000, limit: "wake_connections" } : undefined;
  }

  /** Whether an agent with `held` waiting `inbox` calls on a board may have another beside them. */
  hold(held: number): boolean {
    const max = this.limits.heldCalls;
    return max === null || held < max;
  }

  /** The cascade pacer for one board. It follows `replace`. */
  pacer(board: string): Pacer {
    const limits = () => this.#limits;
    const cascades = this.#cascades;
    return {
      get batch() {
        return limits().cascadeBatch;
      },
      wait: () => {
        if (!cascades.on) return 0;
        const now = this.#now();
        return cascades.get(board, now).wait(now);
      },
      took: () => {
        if (!cascades.on) return;
        const now = this.#now();
        cascades.get(board, now).take(now);
      },
    };
  }
}

/** A refusal object the hosts return, as the core shapes `rate_limited`. */
export function rateLimited(l: Limited): { error: string; message: string; details: Limited; status: number } {
  return { error: "rate_limited", message: "admission policy refused this request", details: l, status: 429 };
}
