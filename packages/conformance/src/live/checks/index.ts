// Every check of the live run, in the order of section 16.

import { idempotency } from "./idempotency";
import { identity } from "./identity";

export const CHECKS = {
  ...identity,
  ...idempotency,
};

export type CheckId = keyof typeof CHECKS;
