// What a run against a good server gives, with every input there is: the
// status of each item, and why its parts that were not checked were not. In
// one place, so that no part can go missing without a word.

import type { ReasonKind, Status } from "../../src/live/outcome";

export const EXPECTED: Readonly<Record<number, { status: Status; open?: Record<string, ReasonKind> }>> = {
  1: { status: "passed" },
  2: { status: "passed" },
  3: { status: "passed" },
};
