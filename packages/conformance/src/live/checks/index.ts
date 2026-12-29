// Every check of the live run, in the order of section 16.

import { cards } from "./cards";
import { idempotency } from "./idempotency";
import { identity } from "./identity";
import { replies } from "./replies";

export const CHECKS = {
  ...identity,
  ...idempotency,
  ...replies,
  ...cards,
};

export type CheckId = keyof typeof CHECKS;
