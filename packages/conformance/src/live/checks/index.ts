// Every check of the live run, in the order of section 16.

import { cards } from "./cards";
import { idempotency } from "./idempotency";
import { identity } from "./identity";
import { inbox } from "./inbox";
import { leases } from "./leases";
import { reads } from "./reads";
import { receipts } from "./receipts";
import { replies } from "./replies";

export const CHECKS = {
  ...identity,
  ...idempotency,
  ...replies,
  ...cards,
  ...leases,
  ...receipts,
  ...reads,
  ...inbox,
};

export type CheckId = keyof typeof CHECKS;
