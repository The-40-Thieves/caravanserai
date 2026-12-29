// How a check ends. It returns when it has passed, and throws one of these
// when it has not. Anything else it throws is a fault in this command.

export type Status = "passed" | "failed" | "not_checked";

/** Why a part was not checked. */
export type ReasonKind =
  /** Only code inside the server can do it or see it. */
  | "needs_hook"
  /** The operator did not give something. */
  | "needs_setup"
  /** The server lacks an optional part. */
  | "not_offered"
  /** Not on this endpoint: federation, or a rule for the reader. */
  | "other_surface"
  /** Trouble: the run ended, a limit or a slow network, or a step before it did not work. */
  | "not_reached"
  /** A bug in this command. */
  | "runner_error";

/** The server broke a rule of the spec. */
export class Failed extends Error {}

/** The check could not tell. */
export class NotChecked extends Error {
  constructor(
    readonly kind: ReasonKind,
    reason: string,
  ) {
    super(reason);
  }
}

/** The rule is for another kind of server. Only the checks of item 27 may say so. */
export class NotApplicable extends Error {}

/** The run cannot go on: a guard stopped it. `lines` is more for the person who started it. */
export class Stop extends NotChecked {
  constructor(
    reason: string,
    readonly lines: readonly string[] = [],
  ) {
    super("not_reached", reason);
  }
}

/** The message of anything thrown. */
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
