// A board shell on bun:sqlite: the shared write path of board.ts, with
// bun:sqlite statements and transactions as its store.

import type { Database } from "bun:sqlite";
import { Board, type Options, type Policy } from "./board";
import type { Core, SqlValue } from "./index";

export type { Committed, Options, Policy } from "./board";

export class BunBoard extends Board {
  constructor(
    core: Core,
    readonly db: Database,
    policy: Policy,
    options: Options = {},
  ) {
    super(
      core,
      {
        sql: (statement, params) => db.query(statement).values(...params) as SqlValue[][],
        transaction: (fn) => db.transaction(fn)(),
      },
      policy,
      options,
    );
  }
}
