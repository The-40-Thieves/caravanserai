// Cases that need one of a driver's optional hooks (driver.ts). Whether the
// driver has it is known only once the case runs, and bun:test cannot skip a
// test that has started; node:test, which `bun test` runs beside it, can.

import nodeTest from "node:test";
import type { BoardHandle, OptionalHook } from "./driver";

/** Thrown by `need` to end a case as skipped. */
class Missing extends Error {}

/** The board's optional `hook`, or end the case as skipped. */
export function need<K extends OptionalHook>(board: BoardHandle, hook: K): NonNullable<BoardHandle[K]> {
  const f = board[hook];
  if (f === undefined) throw new Missing(`the driver has no ${hook}`);
  return f.bind(board) as NonNullable<BoardHandle[K]>;
}

/** Register a case that calls `need`. */
export function optionalTest(name: string, run: () => Promise<void>, timeout = 10_000): void {
  nodeTest(name, { timeout }, async (t) => {
    try {
      await run();
    } catch (e) {
      if (!(e instanceof Missing)) throw e;
      t.skip(e.message);
    }
  });
}
