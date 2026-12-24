// The admission limits a board object enforces when its policy has none.
// No Workers imports, so it runs (and is tested) anywhere.

import { Admission, HOSTED_LIMITS } from "@caravanserai/core/admission";
import type { Policy } from "@caravanserai/core/board";

/**
 * `policy` with admission limits. A policy that brings its own `admission`
 * is used as it is: its `admit` already applies them, and a second set would
 * count every write twice. Any other gets HOSTED_LIMITS, asked before the
 * policy's own `admit`, unless `admission` is false.
 */
export function limited(policy: Policy, admission?: false): Policy {
  if (policy.admission || admission === false) return policy;
  const limits = new Admission(HOSTED_LIMITS, () => policy.now());
  return { ...policy, admit: (request) => limits.admit(request) ?? policy.admit(request), admission: limits };
}
