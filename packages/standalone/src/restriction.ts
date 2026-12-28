// What this package keeps about the token checks it built, for the warning
// about subject `*` rows (threat model F-05). Internal: not exported.

import type { TokenCheck } from "./tokens";

export interface Restriction {
  /**
   * Whether the check now accepts a token only for the boards it names.
   * Undefined for a check that asks a function for its list: only a list
   * that has come could tell.
   */
  restricted(): boolean | undefined;
  /**
   * Set for a check whose list can be replaced: a policy was given this
   * check, and `inForce` says whether it has subject `*` rows now. The check
   * warns when `restricted` is lost while one has.
   */
  wildcard?(inForce: () => boolean): void;
}

/** By check. Absent for a check built elsewhere. */
export const RESTRICTIONS = new WeakMap<TokenCheck, Restriction>();
