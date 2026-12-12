// A board shell on bun:sqlite. The shell owns transactions: each write runs
// in one, and anything but a clean answer rolls it back.

import type { Database } from "bun:sqlite";
import { checkPlain, PlainJsonError } from "@caravanserai/jcs";
import { Core, type Host, type SqlValue } from "./index";

type Json = Record<string, unknown>;

/** Policy the shell supplies: everything in Host except SQL. */
export type Policy = Omit<Host, "sql">;

/** What every committed write returns under `ok`. */
export interface Committed {
  receipt: string;
  seq: number;
  wake: unknown[];
  cascades: boolean;
}

export interface Options {
  /**
   * Called after each write commits, including the expiries and cascades
   * the shell runs on its own, so the caller can send every wake event.
   */
  onCommit?: (committed: Committed) => void;
  /**
   * Called when onCommit throws. The write has already committed, so the
   * error never reaches the caller as a failed write. Default: console.error.
   */
  onCommitError?: (error: unknown, committed: Committed) => void;
}

class Rollback extends Error {
  constructor(readonly response: Json) {
    super("rollback");
  }
}

export class BunBoard {
  readonly #host: Host;
  readonly #onCommit: ((c: Committed) => void) | undefined;
  readonly #onCommitError: (error: unknown, c: Committed) => void;

  constructor(
    readonly core: Core,
    readonly db: Database,
    policy: Policy,
    options: Options = {},
  ) {
    this.#onCommit = options.onCommit;
    this.#onCommitError = options.onCommitError ?? ((e) => console.error("onCommit failed", e));
    this.#host = {
      ...policy,
      sql: (statement: string, params: SqlValue[]) => db.query(statement).values(...params) as SqlValue[][],
    };
  }

  /** Run one request in its own transaction; roll back unless it succeeded. */
  write(request: Json): Json {
    let res: Json;
    try {
      res = this.db.transaction(() => {
        const r = this.core.call(this.#host, request);
        if ("error" in r || "host_error" in r) throw new Rollback(r);
        return r;
      })();
    } catch (e) {
      if (e instanceof Rollback) return e.response;
      throw e;
    }
    const ok = res.ok;
    if (this.#onCommit && ok !== null && typeof ok === "object" && "receipt" in ok) {
      try {
        this.#onCommit(ok as Committed);
      } catch (e) {
        try {
          this.#onCommitError(e, ok as Committed);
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
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    return this.write({ op: "init", nonce });
  }

  /** Read-only requests still run in a transaction, for a consistent snapshot. */
  read(request: Json): Json {
    return this.write(request);
  }

  /**
   * Send an envelope the way section 7 asks: expire a lapsed lease first (its
   * own write), retry, then drain cascades one transaction each.
   */
  send(agent: string, envelope: unknown): Json {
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
        if (!(e instanceof PlainJsonError)) throw e;
        return {
          error: "not_plain_json",
          message: "envelope is not plain JSON",
          details: { reason: e.reason },
          status: 400,
        };
      }
      text = JSON.stringify(envelope);
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = this.write({ op: "send", agent, envelope: text });
      if (typeof res.expire_first === "string") {
        // A failed expiry rolled back: report it instead of retrying a
        // write that would meet the same lapsed lease.
        const expired = this.write({ op: "expire", card: res.expire_first });
        if (!("ok" in expired)) return expired;
        continue;
      }
      if (!("ok" in res)) return res;
      // The send itself committed. A cascade that then fails stays queued
      // (the next drain retries it); the caller learns of it here.
      const drained = this.drain();
      return drained.error ? { ...res, cascade_error: drained.error } : res;
    }
    // The core only asks to expire the envelope's own card, and a committed
    // expiry clears its lease, so this is reached only through a bug. It is
    // reported like any other host failure, not thrown.
    return { host_error: "expire-first did not settle after 8 expiries" };
  }

  /**
   * Run queued cascades, one transaction each, until the queue is empty or
   * one fails. A failed cascade stays queued and is returned as `error`.
   */
  drain(): { drained: number; error?: Json } {
    let drained = 0;
    while (true) {
      const res = this.write({ op: "cascade_next" });
      if (!("ok" in res)) return { drained, error: res };
      if (res.ok === null) return { drained };
      drained++;
    }
  }
}
