// Cases that need one of a driver's optional hooks (driver.ts), or an argument
// that a home may lack. Whether it is there is known only once the case runs,
// and bun:test cannot skip a test that has started; node:test, which
// `bun test` runs beside it, can.

import nodeTest from "node:test";
import type { Agent, BoardHandle, OptionalHook } from "./driver";

/** Thrown by `need` and `needArgument` to end a case as skipped. */
class Missing extends Error {}

/** The board's optional `hook`, or end the case as skipped. */
export function need<K extends OptionalHook>(board: BoardHandle, hook: K): NonNullable<BoardHandle[K]> {
  const f = board[hook];
  if (f === undefined) throw new Missing(`the driver has no ${hook}`);
  return f.bind(board) as NonNullable<BoardHandle[K]>;
}

/** End the case as skipped unless the server's tool has the argument (spec section 15.2). */
export function needArgument(agent: Agent, tool: string, argument: string): void {
  if (!agent.takes(tool, argument)) throw new Missing(`the server's ${tool} takes no ${argument}`);
}

/** Register a case that calls `need` or `needArgument`. */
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
