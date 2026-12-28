// Tool results against the full schemas in spec/schemas. What a server
// advertises may say less than these (spec section 11), so an MCP client that
// checks results against the tool list no longer checks all that the spec asks
// of them.

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import common from "../../../spec/schemas/common.schema.json";
import envelope from "../../../spec/schemas/envelope.schema.json";
import error from "../../../spec/schemas/error.schema.json";
import receipt from "../../../spec/schemas/receipt.schema.json";
import tools from "../../../spec/schemas/tools.schema.json";

// One document with the five files in it: they name each other by their $id,
// and the validator takes only one schema at a time.
const files = { common, envelope, error, receipt, tools };
type Schema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];
type Check = ReturnType<AjvJsonSchemaValidator["getValidator"]>;
const checks = new Map<string, Check>();

function check(ref: string): Check {
  let found = checks.get(ref);
  if (found === undefined) {
    found = new AjvJsonSchemaValidator().getValidator({ $defs: files, $ref: ref } as unknown as Schema);
    checks.set(ref, found);
  }
  return found;
}

/** Throw unless a tool's structuredContent is what the spec says the tool returns: its output, or a refusal. */
export function checkResult(tool: string, isError: boolean, structured: unknown): void {
  const ref = isError ? error.$id : `${tools.$id}#/$defs/${tool}_output`;
  const { valid, errorMessage } = check(ref)(structured);
  if (!valid) throw new Error(`${tool}: ${isError ? "the refusal" : "the output"} does not fit the spec's schema: ${errorMessage}`);
}
