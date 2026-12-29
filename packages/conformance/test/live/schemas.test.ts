// checkShape: the part of checkResult that the live command uses.

import { expect, test } from "bun:test";
import { checkResult, checkShape } from "../../src/schemas";

const refusal = { error: "stale_generation", message: "card A is at generation 8", details: { current: 8 } };

test("a refusal without details.retry fits its shape, and only checkResult asks for one", () => {
  checkShape("claim", true, refusal);
  expect(() => checkResult("claim", true, refusal)).toThrow("claim: the refusal has no details.retry");
});

test("a code that is not in the spec, a missing detail and an output with too much in it do not fit", () => {
  expect(() => checkShape("claim", true, { error: "no_such_code", message: "m" })).toThrow("claim: the refusal does not fit");
  expect(() => checkShape("claim", true, { ...refusal, details: {} })).toThrow("current");
  expect(() => checkShape("ack", false, { epoch: "01JF3Q2Z8X5V7W9Y0A1B2C3D4E", cursor: 0, extra: 1 })).toThrow("ack: the output does not fit");
  expect(() => checkShape("ack", false, undefined)).toThrow("ack: the output does not fit");
});
