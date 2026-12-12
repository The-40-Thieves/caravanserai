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
}

class Rollback extends Error {
  constructor(readonly response: Json) {
    super("rollback");
  }
}

export class BunBoard {
  readonly #host: Host;
  readonly #onCommit: ((c: Committed) => void) | undefined;

  constructor(
    readonly core: Core,
    readonly db: Database,
    policy: Policy,
    options: Options = {},
  ) {
    this.#onCommit = options.onCommit;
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
    if (ok !== null && typeof ok === "object" && "receipt" in ok) this.#onCommit?.(ok as Committed);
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
        this.write({ op: "expire", card: res.expire_first });
        continue;
      }
      this.drain();
      return res;
    }
    throw new Error("expire-first did not settle");
  }

  drain(): number {
    let n = 0;
    while (true) {
      const res = this.write({ op: "cascade_next" });
      if (!("ok" in res) || res.ok === null) return n;
      n++;
    }
  }
}
