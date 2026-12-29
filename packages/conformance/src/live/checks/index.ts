// Every check of the live run, in the order of section 16.

import { identity } from "./identity";

export const CHECKS = {
  ...identity,
};

export type CheckId = keyof typeof CHECKS;
