// A board shell on bun:sqlite. The shell owns transactions: each write runs
// in one, and anything but a clean answer rolls it back.

import type { Database } from "bun:sqlite";
import { Core, type Host, type SqlValue } from "./index";

type Json = Record<string, unknown>;

/** Policy the shell supplies: everything in Host except SQL. */
export type Policy = Omit<Host, "sql">;

class Rollback extends Error {
  constructor(readonly response: Json) {
    super("rollback");
  }
}

export class BunBoard {
  readonly #host: Host;

  constructor(
    readonly core: Core,
    readonly db: Database,
    policy: Policy,
  ) {
    this.#host = {
      ...policy,
      sql: (statement: string, params: SqlValue[]) => db.query(statement).values(...params) as SqlValue[][],
    };
  }

  /** Run one request in its own transaction; roll back unless it succeeded. */
  write(request: Json): Json {
    try {
      return this.db.transaction(() => {
        const res = this.core.call(this.#host, request);
        if ("error" in res || "host_error" in res) throw new Rollback(res);
        return res;
      })();
    } catch (e) {
      if (e instanceof Rollback) return e.response;
      throw e;
    }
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
    for (let attempt = 0; attempt < 8; attempt++) {
      const res = this.write({ op: "send", agent, envelope });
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
