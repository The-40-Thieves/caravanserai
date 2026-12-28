// Files that count from the moment they change: `serve` takes a new token
// list or policy while it runs. It reads the files whole, again and again, and
// compares the bytes. A watcher of the system misses changes on network
// drives, in containers and after a rename, and a time can be the same for two
// changes. A revoked token must not be missed.
//
// A version counts once two looks in a row have seen it, so half a file that
// an editor is still writing does not. Whatever is wrong with a version, the
// one before it stays in force, whole.
//
// A read may never end: that of a link to a mount whose server is gone, for
// example. The first file, the token list, waits for no other one. A read that
// takes too long counts as one that failed.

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
  /** In the order they are applied. The first one is looked at and applied whatever the reads of the others do. */
  files: readonly Watched[];
  log: (line: string) => void;
  /**
   * After each look, with the bytes in force, in the order of `files`. It gets
   * undefined for a file after the first while a read of it is under way: that
   * read may have begun before a change, and its end can still put the version
   * from before the change in force.
   */
  after?: (inForce: readonly (Uint8Array | undefined)[]) => void | Promise<void>;
  /** Milliseconds between looks. Default 500. For tests. */
  every?: number;
  /** Milliseconds until an error is said again. Default 60_000. For tests. */
  again?: number;
  /** Milliseconds that a read may take. Default 5_000. For tests. */
  limit?: number;
  /** For tests. */
  read?: (path: string) => Promise<Uint8Array>;
}

/** How long a look waits for the files after the first, in milliseconds. A read that takes longer is judged by the look that finds it done, or over its limit. */
const MOMENT_MS = 500;

/** What a look saw at a path: the bytes, or why they cannot be read. */
type Seen = Uint8Array | string;

const same = (a: Seen, b: Seen): boolean => (typeof a === "string" || typeof b === "string" ? a === b : Buffer.compare(a, b) === 0);

/** One file: the read of it, what of it is in force, and what the looks at it saw. */
class State {
  inForce: Uint8Array;
  /** Whether a read is under way. */
  reading = false;
  /** When the last read ended. */
  ended = -Infinity;
  /** What the next look judges: what the read saw, or that it is over its limit, for as long as it is. */
  seen: Seen | undefined;
  #last: Seen;
  /** Whether a look has judged that the read under way is over its limit. */
  #judged = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** What is wrong with the file, until it is right again. */
  #error: { seen: Seen; line: string; at: number } | undefined;

  constructor(
    readonly file: Watched,
    readonly log: (line: string) => void,
    readonly again: number,
  ) {
    this.inForce = this.#last = file.bytes;
  }

  /** Whether a read is under way that can still put something in force. One over its limit cannot. */
  get open(): boolean {
    return this.reading && this.seen === undefined;
  }

  /** Begin a read, unless one is still under way: each that hangs keeps a thread. `ready` is called once there is something to judge. */
  begin(read: (path: string) => Promise<Uint8Array>, limit: number, ready: () => void): void {
    if (this.reading || this.seen !== undefined) return;
    this.reading = true;
    this.#judged = false;
    const { path } = this.file;
    let late = false;
    this.#timer = setTimeout(() => {
      late = true;
      // The next look says so: this has lasted, so it needs no second one.
      this.#last = this.seen = `${path} cannot be read within ${limit / 1_000} seconds`;
      ready();
    }, limit);
    const ended = (seen: Seen) => {
      clearTimeout(this.#timer);
      this.reading = false;
      this.ended = performance.now();
      // What a late read saw is old, and is never judged. That it was late is, once.
      if (!late) this.seen = seen;
      else if (this.#judged) this.seen = undefined;
      ready();
    };
    read(path).then(ended, (e: unknown) => ended(unreadable(path, e).message));
  }

  /** Wait for the limit of a read no more, so that it does not keep the program from ending. */
  leave(): void {
    clearTimeout(this.#timer);
  }

  /** Judge what there is to judge, if anything. */
  judge(): void {
    const now = this.seen;
    if (now === undefined) return;
    if (this.reading) this.#judged = true;
    else this.seen = undefined;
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

/**
 * Look at the files until `stop`, which waits for no read. The first look is
 * at once. A look that is under way when `stop` is called takes nothing more
 * and does not call `after`.
 */
export function watchFiles({ files, log, after, every = 500, again = 60_000, limit = 5_000, read = readFile }: WatchOptions): { stop(): Promise<void> } {
  const states = files.map((file) => new State(file, log, again));
  let stopped = false;
  /** Has the wait under way look again whether it is over. */
  let wake: (() => void) | undefined;

  /** Wait until `over` or `stop`, for `ms` at the most. */
  const until = (over: () => boolean, ms?: number) =>
    new Promise<void>((next) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const end = () => {
        clearTimeout(timer);
        wake = undefined;
        next();
      };
      if (stopped || over()) return end();
      if (ms !== undefined) timer = setTimeout(end, Math.max(ms, 0));
      wake = () => {
        if (stopped || over()) end();
      };
    });
  const begin = (state: State) => state.begin(read, limit, () => wake?.());

  const looks = async () => {
    const first = states[0]!;
    const others = states.slice(1);
    while (!stopped) {
      // Side by side with the first, so that this look sees both files when a
      // program has changed both. Its read begins first, so that a new version
      // of it is seldom seen a look before one of the first file.
      if (others[0]) begin(others[0]);
      begin(first);
      await until(() => first.seen !== undefined);
      if (stopped) return;
      first.judge();
      const judged = performance.now();
      // One after the other, and none after one that hangs. With one or two
      // processors, two reads that hang take all the threads there are for
      // reads, and the first file could not be read any more either.
      for (const other of others) {
        begin(other);
        await until(() => other.seen !== undefined, judged + MOMENT_MS - performance.now());
        if (stopped) return;
        if (other.reading) break;
      }
      // From here to `after` nothing waits, so nothing is taken once `stop` was called.
      for (const other of others) other.judge();
      await after?.(states.map((state) => (state.open ? undefined : state.inForce)));
      // Counted from the end of the last read, because two reads right after
      // each other can both find the same half of a file. One that has not
      // ended does not count, so a read that hangs makes no look rarer.
      const last = Math.max(judged, ...others.map(({ ended }) => ended));
      await until(() => false, last + every - performance.now());
    }
  };
  const ended = looks();

  return {
    stop() {
      stopped = true;
      for (const state of states) state.leave();
      wake?.();
      return ended;
    },
  };
}
