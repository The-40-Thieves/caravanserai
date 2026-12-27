// What this package keeps about the token checks it built, for the warning
// about subject `*` rows (threat model F-05). Internal: not exported.

import type { TokenCheck } from "./tokens";

export interface Restriction {
  /** Whether the check now accepts a token only for the boards it names. */
  restricted(): boolean;
  /**
   * Set for a check whose list can be replaced: a policy with subject `*`
   * rows was given this check, so the check warns when `restricted` is lost.
   */
  wildcard?(): void;
}

/** By check. Absent for a check built elsewhere. */
export const RESTRICTIONS = new WeakMap<TokenCheck, Restriction>();
