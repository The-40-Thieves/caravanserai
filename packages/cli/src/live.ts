// Files that count from the moment they change: `serve` takes a new token
// list or policy while it runs. It reads the files whole, again and again, and
// compares the bytes. A watcher of the system misses changes on network
// drives, in containers and after a rename, and a time can be the same for two
// changes. A revoked token must not be missed.
//
// A version counts once two looks in a row have seen it, so half a file that
// an editor is still writing does not. Whatever is wrong with a version, the
// one before it stays in force, whole.

import { readFile } from "node:fs/promises";
import { reason } from "./output";
import { unreadable } from "./setup";

/** A file that is looked at while the server runs. */
export interface Watched {
  path: string;
  /** What is in force at the start. */
  bytes: Uint8Array;
  /** Put a new version in force, and return the line to log. Throws, with nothing changed, when it is bad. */
  take(bytes: Uint8Array): string;
  /** What follows the reason when a version is bad. */
  kept: string;
}

export interface WatchOptions {
  /** In the order they are applied. */
  files: readonly Watched[];
  log: (line: string) => void;
  /** After each look, with the bytes in force, in the order of `files`. */
  after?: (inForce: readonly Uint8Array[]) => void | Promise<void>;
  /** Milliseconds between looks. Default 500. For tests. */
  every?: number;
  /** Milliseconds until an error is said again. Default 60_000. For tests. */
  again?: number;
}

/** What a look saw at a path: the bytes, or why they cannot be read. */
type Seen = Uint8Array | string;

const same = (a: Seen, b: Seen): boolean => (typeof a === "string" || typeof b === "string" ? a === b : Buffer.compare(a, b) === 0);

const see = (path: string): Promise<Seen> => readFile(path).catch((e: unknown) => unreadable(path, e).message);

/** One file: what of it is in force, and what the looks at it saw. */
class State {
  inForce: Uint8Array;
  #last: Seen;
  /** What is wrong with the file, until it is right again. */
  #error: { seen: Seen; line: string; at: number } | undefined;

  constructor(
    readonly file: Watched,
    readonly log: (line: string) => void,
    readonly again: number,
  ) {
    this.inForce = this.#last = file.bytes;
  }

  judge(now: Seen): void {
    if (!same(now, this.#last)) {
      this.#last = now;
      return;
    }
    const error = this.#error;
    if (same(now, this.inForce)) {
      this.#error = undefined;
      if (error) this.log(`${this.file.path}: this is the version in force again`);
      return;
    }
    if (error && same(now, error.seen)) {
      if (performance.now() - error.at >= this.again) this.#fail(now, error.line);
      return;
    }
    let line: string;
    try {
      if (typeof now === "string") throw new Error(now);
      line = this.file.take(now);
      this.inForce = now;
    } catch (e) {
      return this.#fail(now, `${reason(e)}. ${this.file.kept}`);
    }
    this.#error = undefined;
    this.log(line);
  }

  #fail(seen: Seen, line: string): void {
    this.#error = { seen, line, at: performance.now() };
    this.log(line);
  }
}

/** Look at the files until `stop`, which resolves once no look is under way. The first look is at once. A look that is under way when `stop` is called takes nothing more and does not call `after`. */
export function watchFiles({ files, log, after, every = 500, again = 60_000 }: WatchOptions): { stop(): Promise<void> } {
  const states = files.map((file) => new State(file, log, again));
  let stopped = false;
  /** Ends the pause between two looks. */
  let wake: (() => void) | undefined;

  const looks = async () => {
    while (!stopped) {
      const seen = await Promise.all(files.map(({ path }) => see(path)));
      // From here to `after` nothing waits. So no request is judged by a part
      // of what this look takes, and nothing is taken once `stop` was called.
      if (stopped) return;
      for (const [i, state] of states.entries()) state.judge(seen[i]!);
      await after?.(states.map(({ inForce }) => inForce));
      if (stopped) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await new Promise<void>((next) => {
        wake = next;
        timer = setTimeout(next, every);
      });
      clearTimeout(timer);
    }
  };
  const ended = looks();

  return {
    stop() {
      stopped = true;
      wake?.();
      return ended;
    },
  };
}
