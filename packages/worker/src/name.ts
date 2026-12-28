// The server name of the MCP handshake. It is a label and decides nothing: no
// policy, audience or log line may be built from it. No Workers imports, so
// it runs (and is tested) anywhere.

/** The MCP server name of every board, or how to find one board's. */
export type ServerNameOption<Env> = string | ((env: Env, board: string) => string | undefined);

const DEFAULT_NAME = "caravanserai";

/** What a function may return: MCP clients also take these characters in a config key. */
const NAME = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;

/** One board's server name. A function that fails is reported, and the board gets the default. */
export function serverName<Env>(
  option: ServerNameOption<Env> | undefined,
  env: Env,
  board: string,
  onError: (error: unknown) => void,
): string {
  if (typeof option !== "function") return option ?? DEFAULT_NAME;
  try {
    const name: unknown = option(env, board);
    if (name === undefined) return DEFAULT_NAME;
    if (typeof name === "string" && NAME.test(name)) return name;
    throw new TypeError("boardWorker's `name` function must return a letter, then up to 31 letters, digits or hyphens, or undefined for the default");
  } catch (e) {
    try {
      onError(e);
    } catch {
      // A broken reporter must not take the board out of service either.
    }
    return DEFAULT_NAME;
  }
}
