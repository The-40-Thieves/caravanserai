// The policy of one board object when its document is kept outside the code
// (PolicySource in core/board.ts): read again when a call comes and the last
// read is old, with the last good document in force until a better one comes.
// No Workers imports, so it runs (and is tested) anywhere.

import type { Policy } from "@caravanserai/core/board";

/** How long a read may take: as long as a token check waits for its list. */
const READ_TIMEOUT_MS = 5_000;

/** A policy over one document, and the way to put another in force on it. */
export interface Opened {
  policy: Policy;
  replace(text: string): void;
}

/** A source's `maxAgeMs`, checked, or its default. */
export function checkMaxAge(maxAgeMs: number | undefined): number {
  if (maxAgeMs === undefined) return 30_000;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0 || maxAgeMs > 3_600_000) {
    throw new RangeError("the policy source's maxAgeMs must be a whole number from 0 to 3600000");
  }
  return maxAgeMs;
}

/** The text `read` gives, or a rejection: also when it hangs, since every call of the board would then hang too. */
async function readText(read: () => unknown): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the policy source gave no document within ${READ_TIMEOUT_MS / 1_000} seconds`)), READ_TIMEOUT_MS);
  });
  try {
    // The race goes on listening to the one that lost, so a failure after the limit is no unhandled rejection.
    const text = await Promise.race([(async () => read())(), late]);
    if (typeof text !== "string") throw new Error("the policy source gave no document");
    return text;
  } finally {
    clearTimeout(timer!);
  }
}

export interface PolicyKeeperOptions {
  /** Asks the source. */
  read: () => unknown;
  /** The source's `open`, for this board. */
  open: (text: string) => Opened;
  maxAgeMs: number;
  /** The last good document this board has read, from the object's own store. */
  stored: () => string | undefined;
  /** "policy refresh": an earlier policy decides on. "policy load": there is none. */
  report: (error: unknown, during: "policy refresh" | "policy load") => void;
  now?: () => number;
}

export class PolicyKeeper {
  readonly #options: PolicyKeeperOptions;
  readonly #now: () => number;
  #opened: Opened | undefined;
  #text: string | undefined;
  /** When the last read began. */
  #readAt = Number.NEGATIVE_INFINITY;
  #reading: Promise<void> | undefined;
  #reads = 0;

  constructor(options: PolicyKeeperOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  /** The policy in force, or undefined. The same object for as long as there is one. */
  get policy(): Policy | undefined {
    return this.#opened?.policy;
  }

  /** The document in force, or undefined. */
  get text(): string | undefined {
    return this.#text;
  }

  /** How many reads have ended, good or bad. */
  get reads(): number {
    return this.#reads;
  }

  /**
   * Read the source if the last read is too old. Callers at the same time
   * share one read. A failed read counts as one, so the next comes
   * `maxAgeMs` later; with no policy in force, every call tries. `since` is
   * `reads` as it was when the call came: a read that ended after that, such
   * as the one of the board's wake, is the call's own. Never rejects:
   * failures go to `report`.
   */
  refresh(since = this.#reads): Promise<void> {
    if (this.#reads > since) return Promise.resolve();
    if (this.#reading) return this.#reading;
    const age = this.#now() - this.#readAt;
    // A negative age is a clock set back: read, rather than wait for it to catch up.
    if (this.#opened && age >= 0 && age < this.#options.maxAgeMs) return Promise.resolve();
    this.#readAt = this.#now();
    return (this.#reading = this.#read().finally(() => {
      this.#reading = undefined;
      this.#reads++;
    }));
  }

  async #read(): Promise<void> {
    let failure: unknown;
    try {
      const text = await readText(this.#options.read);
      if (text === this.#text) return;
      if (this.#opened) this.#opened.replace(text);
      else this.#opened = this.#options.open(text);
      this.#text = text;
      return;
    } catch (e) {
      failure = e;
    }
    if (this.#opened) return this.#report(failure, "policy refresh");
    try {
      const text = this.#options.stored();
      if (text === undefined) return this.#report(failure, "policy load");
      this.#opened = this.#options.open(text);
      this.#text = text;
    } catch (e) {
      this.#report(failure, "policy load");
      return this.#report(e, "policy load");
    }
    this.#report(failure, "policy refresh");
  }

  #report(error: unknown, during: "policy refresh" | "policy load"): void {
    try {
      this.#options.report(error, during);
    } catch {
      // Nobody is left to tell.
    }
  }
}
