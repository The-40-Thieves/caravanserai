// Tool results against the full schemas in spec/schemas. What a server
// advertises may say less than these (spec section 11), so an MCP client that
// checks results against the tool list no longer checks all that the spec asks
// of them. And a call that a server took against the inputSchema it advertises.

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import common from "../../../spec/schemas/common.schema.json";
import envelope from "../../../spec/schemas/envelope.schema.json";
import error from "../../../spec/schemas/error.schema.json";
import receipt from "../../../spec/schemas/receipt.schema.json";
import tools from "../../../spec/schemas/tools.schema.json";
import wake from "../../../spec/schemas/wake-event.schema.json";

// One document with the six files in it: they name each other by their $id,
// and the validator takes only one schema at a time.
const files = { common, envelope, error, receipt, tools, wake };
type Schema = Parameters<AjvJsonSchemaValidator["getValidator"]>[0];
type Check = ReturnType<AjvJsonSchemaValidator["getValidator"]>;
/** Kept, as making one takes much longer than using it, and every case has clients of its own. */
const checks = new Map<string, Check>();

function check(key: string, schema: () => object): Check {
  let found = checks.get(key);
  if (found === undefined) {
    found = new AjvJsonSchemaValidator().getValidator(schema() as Schema);
    checks.set(key, found);
  }
  return found;
}

/**
 * For a server's tool list, a check that throws unless a call fits the tool's
 * inputSchema. Some clients check a call before they send it, so a schema that
 * refuses a call the board takes keeps their agents from making it (section
 * 11). An envelope given as JSON text is an extra of these hosts: that one
 * argument may be any text, and the rest of the call is checked.
 */
export function inputCheck(list: readonly { name: string; inputSchema: object }[]): (tool: string, args: Record<string, unknown>) => void {
  const inputs = new Map(list.map((t) => [t.name, t.inputSchema]));
  // A client that takes the other entry would check its calls against another schema.
  if (inputs.size < list.length) throw new Error("the server's tool list has a tool twice");
  return (tool, args) => {
    let input: { properties?: Record<string, unknown> } | undefined = inputs.get(tool);
    if (input === undefined) throw new Error(`${tool}: not in the server's tool list`);
    if (typeof args.envelope === "string" && input.properties?.envelope !== undefined) {
      input = { ...input, properties: { ...input.properties, envelope: { type: "string" } } };
    }
    const schema = input;
    const { valid, errorMessage } = check(JSON.stringify(schema), () => schema)(args);
    if (!valid) throw new Error(`${tool}: the tool's inputSchema refuses the call: ${errorMessage}`);
  };
}

/** Throw unless `event` has the shape of a wake event (section 9.3). */
export function checkEvent(event: unknown): void {
  const { valid, errorMessage } = check(wake.$id, () => ({ $defs: files, $ref: wake.$id }))(event);
  if (!valid) throw new Error(`the wake event does not fit the spec's schema: ${errorMessage}`);
}

/** Throw unless a tool's structuredContent has the shape the spec gives the tool's output, or a refusal. */
export function checkShape(tool: string, isError: boolean, structured: unknown): void {
  const ref = isError ? error.$id : `${tools.$id}#/$defs/${tool}_output`;
  const { valid, errorMessage } = check(ref, () => ({ $defs: files, $ref: ref }))(structured);
  if (!valid) throw new Error(`${tool}: ${isError ? "the refusal" : "the output"} does not fit the spec's schema: ${errorMessage}`);
}

/**
 * Throw unless a tool's structuredContent is what the spec says the tool
 * returns: its output, or a refusal that says whether to repeat the call.
 */
export function checkResult(tool: string, isError: boolean, structured: unknown): void {
  checkShape(tool, isError, structured);
  // The schema leaves `retry` open, for a value that a later version adds.
  const { details } = structured as { details?: { retry?: unknown } };
  if (isError && !["same", "changed", "no"].includes(details?.retry as string)) throw new Error(`${tool}: the refusal has no details.retry (section 10)`);
}
