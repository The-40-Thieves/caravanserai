// What a host needs to hold an `inbox` call that waits for a delivery (spec
// section 11): whether the call has to wait, what ends its wait early, and
// the token check after it (section 14). No Bun or Workers APIs, so that both
// hosts can use it. How a call is kept meanwhile is each host's own: `Holds`
// keeps it in the process that has the board.

import type { Store } from "./board";
import { expiryMs } from "./hub";
import type { Verified } from "./request";
import type { InboxWait } from "./tools";

export type { Verified } from "./request";

type Json = Record<string, unknown>;

/** Timer functions, injectable so tests can drive them. */
export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** setTimeout's ceiling; a later expiry is looked at again when this fires. */
const MAX_DELAY = 2 ** 31 - 1;

/**
 * Whether a call that waits has nothing to answer with yet: `page` is no
 * refusal, and no delivery to `agent` has a `dseq` above both its cursor and
 * `seen`. The store says which is the newest, not the page, which may have no
 * room for it. Ask in the same synchronous turn as the read, and let the call
 * be known as held before that turn ends: a delivery is then in the page, or
 * ends the wait.
 */
export function nothingNew(store: Pick<Store, "sql">, agent: string, page: Json, seen = 0): boolean {
  const read = page.ok as { cursor: number } | undefined;
  if (!read) return false;
  const newest = store.sql("SELECT COALESCE(MAX(dseq), 0) FROM deliveries WHERE recipient = ?", [agent])[0]![0] as number;
  return newest <= Math.max(read.cursor, seen);
}

/** The calls that one process holds, by board and agent. */
export class Holds {
  /** What ends each call, the oldest first. */
  readonly #held = new Map<string, Map<string, Set<() => void>>>();
  readonly #timers: Timers;
  #stopped = false;

  constructor(timers: Timers) {
    this.#timers = timers;
  }

  /**
   * Hold a call of `agent` until a delivery to it (`end`), its time or its
   * signal ends the wait: the promise resolves then. Undefined for a call
   * that is not to be held. `another` says whether the agent may have one
   * more beside those it has. If not, its oldest ends first: a client that
   * gave up on a call may leave its request open, so the host cannot tell.
   */
  hold(board: string, agent: string, wait: Pick<InboxWait, "ms" | "signal">, another?: (held: number) => boolean): Promise<void> | undefined {
    const { ms, signal } = wait;
    if (this.#stopped || signal?.aborted) return undefined;
    while (another && !another(this.#of(board, agent)?.size ?? 0)) {
      const [oldest] = this.#of(board, agent) ?? [];
      if (!oldest) return undefined;
      oldest();
    }
    let agents = this.#held.get(board);
    if (!agents) this.#held.set(board, (agents = new Map()));
    let calls = agents.get(agent);
    if (!calls) agents.set(agent, (calls = new Set()));
    return new Promise((over) => {
      const end = () => {
        if (!calls.delete(end)) return;
        if (calls.size === 0) agents.delete(agent);
        if (agents.size === 0) this.#held.delete(board);
        this.#timers.clear(timer);
        signal?.removeEventListener("abort", end);
        over();
      };
      calls.add(end);
      const timer = this.#timers.set(end, ms);
      signal?.addEventListener("abort", end, { once: true });
    });
  }

  /** End the wait of every call of `agent` on `board`. */
  end(board: string, agent: string): void {
    for (const end of [...(this.#of(board, agent) ?? [])]) end();
  }

  /** End the wait of every call on `board`. */
  endBoard(board: string): void {
    for (const agent of [...(this.#held.get(board)?.keys() ?? [])]) this.end(board, agent);
  }

  /** End every wait, and hold no call from now on. */
  stop(): void {
    this.#stopped = true;
    for (const board of [...this.#held.keys()]) this.endBoard(board);
  }

  #of(board: string, agent: string): Set<() => void> | undefined {
    return this.#held.get(board)?.get(agent);
  }
}

/**
 * What a held call answers when its token is no longer good. The class of
 * `unauthenticated` is `no`, but here the token was good when the call came:
 * the same call again meets the token check of its own request. The HTTP 401
 * there makes a client renew its token, which this answer does not.
 */
const REFUSED = { error: "unauthenticated", message: "token refused after the wait: send the same call again", details: { retry: "same" }, status: 401 };
/** What it answers for a client that has left. Nobody gets this, and in the metrics it is no refusal. */
const NOBODY = { ok: { epoch: "", cursor: 0, items: [] } };

/** What a transport gives `callTool` for a call that may wait, and how to let go of it after the call. */
export interface CallerHold {
  hold: Pick<InboxWait, "signal" | "check">;
  end(): void;
}

/**
 * The end of one call's wait as far as its caller is concerned, for a call
 * on `board`. Make one for each call: a token may lose the board of one and
 * keep that of another in the same request. The signal fires when the client
 * leaves (`left`), when the token expires, and at once when its `standing`
 * says that it is no longer good. A check that can only be asked says so at
 * the end of the wait: `again` runs it once more, as the request's first
 * check ran. The caller gets the page only as the same agent, for as long as
 * the token lasts, and only if it is good for `board`. If the first check,
 * asked at `asked`, took the token after its expiry (`clockTolerance`), that
 * expiry says nothing more: the check at the end of the wait decides. For a
 * client that has left nothing is checked and nothing is read.
 */
export function callerHold(who: Verified, options: { board: string; asked: number; again: () => Promise<Verified | undefined>; left?: AbortSignal }): CallerHold {
  const { board, asked, again, left } = options;
  const { standing } = who;
  const expired = (v: Verified, at = Date.now()) => v.expiresAt !== undefined && expiryMs(v.expiresAt) <= at;
  const tolerated = expired(who, asked);
  const good = (now: Verified | undefined): now is Verified =>
    now !== undefined &&
    now.agent === who.agent &&
    (tolerated || !expired(now)) &&
    (now.boards === undefined || now.boards.includes(board));

  // An expiry that is not the standing's own was set by a check around it, which may allow less.
  const limit = standing && who.expiresAt === standing.expiresAt ? undefined : who.expiresAt;
  const over = new AbortController();
  const leave = () => over.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unwatch: (() => void) | undefined;
  let watched = false;
  const look = () => {
    if (timer !== undefined) clearTimeout(timer);
    if (over.signal.aborted) return;
    let now: Verified | undefined;
    try {
      now = standing ? standing.current() : who;
    } catch {
      // Whether the token is still good is unknown: `check` finds out.
    }
    if (!good(now)) return leave();
    if (tolerated) return;
    const at = Math.min(limit ?? Infinity, now.expiresAt ?? Infinity);
    if (at === Infinity) return;
    const ms = expiryMs(at) - Date.now();
    if (ms <= 0) return leave();
    timer = setTimeout(look, Math.min(ms, MAX_DELAY));
  };

  return {
    hold: {
      /** Watched only once a call that waits asks for it, so that the others cost nothing. */
      get signal() {
        if (watched) return over.signal;
        watched = true;
        if (left?.aborted) leave();
        left?.addEventListener("abort", leave, { once: true });
        try {
          // First listen, then look: the token may have been revoked since the check accepted it.
          unwatch = standing?.onChange(look);
        } catch {
          leave();
        }
        look();
        return over.signal;
      },
      async check() {
        if (left?.aborted) return NOBODY;
        const now = await again();
        return left?.aborted ? NOBODY : good(now) ? undefined : REFUSED;
      },
    },
    end() {
      if (timer !== undefined) clearTimeout(timer);
      unwatch?.();
      left?.removeEventListener("abort", leave);
    },
  };
}
