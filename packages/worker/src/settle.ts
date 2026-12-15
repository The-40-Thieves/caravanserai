// One settle pass of a board object: drain cascades, expire passed leases,
// and say when the expiry job should next run. No Workers imports, so it
// runs (and is tested) anywhere.

import type { HostLimits } from "@caravanserai/core/admission";
import type { Board } from "@caravanserai/core/board";

type Expiry = { at: number; card: string } | null;

/** Delay before retrying a sweep that failed, so a broken board cannot spin. */
export const RETRY_MS = 1_000;
/** Expiries per sweep before yielding to other work. */
export const SWEEP_BATCH = 64;

export interface Open {
  board: Pick<Board, "drain" | "drainPaced" | "read" | "write">;
  now: () => number;
  /** The policy's admission limits, for reads and wake streams. */
  admission?: HostLimits;
}

/** How a settle pass ended, and when the expiry job should next run (null: no lease). */
export interface Settled {
  state: "done" | "more" | "failed";
  at: number | null;
}

/**
 * Expire passed leases (at most SWEEP_BATCH), drain cascades, and say when
 * the expiry job should run next. A paced pass drains one batch of cascades
 * as the board's pacer allows (admission.ts) and, when the pacer asks to
 * wait, comes back after that wait; an unpaced one drains SWEEP_BATCH. Every failure goes to `onError` and ends
 * the pass as "failed", retried after RETRY_MS. An expiry refused with
 * `moved` is no failure: the board has left, so the pass is done and no
 * expiry is scheduled.
 */
export function settle(open: Open, onError: (error: unknown) => void, paced = true): Settled {
  const now = open.now;
  let next: Expiry = null;
  // When cascades still queued want another pass (null: none queued).
  let cascades: number | null = null;
  try {
    const drain = () => {
      const drained = paced ? open.board.drainPaced() : open.board.drain(SWEEP_BATCH);
      if (drained.error) throw new Error(`cascade failed: ${JSON.stringify(drained.error)}`);
      // A long cascade queue: come back right away, or after the pacer's wait.
      if (drained.more) cascades = now() + (drained.wait_ms ?? 0);
    };
    drain();
    // Passed leases expire even while cascades wait, so a long cascade
    // queue never holds back an expiry.
    for (let i = 0; ; i++) {
      const r = open.board.read({ op: "next_expiry" });
      if (!("ok" in r)) throw new Error(`next_expiry failed: ${JSON.stringify(r)}`);
      next = r.ok as Expiry;
      if (!next || next.at > now()) break;
      // More passed leases than one batch: come back right away.
      if (i === SWEEP_BATCH) return { state: "more", at: now() };
      const expired = open.board.write({ op: "expire", card: next.card });
      // A board that has moved holds no leases here: nothing is left to do.
      if (expired.error === "moved") return { state: "done", at: null };
      if (!("ok" in expired)) throw new Error(`expire ${next.card} failed: ${JSON.stringify(expired)}`);
      // The core saw no passed lease (the clock and the row disagree): do
      // not spin on it. It is a failure like any other, reported and retried.
      if (expired.ok === null) {
        throw new Error(`expire ${next.card} found no passed lease (lease at ${next.at}, clock at ${now()})`);
      }
      // The expiry's cascades join the queue; drain them now unless it waits.
      if (cascades === null) drain();
    }
  } catch (e) {
    onError(e);
    return { state: "failed", at: now() + RETRY_MS };
  }
  if (cascades !== null) return { state: "more", at: next ? Math.min(cascades, next.at) : cascades };
  return { state: "done", at: next ? next.at : null };
}
