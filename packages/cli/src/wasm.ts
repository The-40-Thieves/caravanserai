// The board core the hosts run. `@caravanserai/core/wasm` says where it is:
// cargo's build in this workspace, and the bundled file once core is
// installed from npm. Nothing else in this package knows either place.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { wasmUrl } from "@caravanserai/core/wasm";
import { CliError, reason } from "./output";

const BUILD = "cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release";

/** The bytes of the board core. */
export function readWasm(url: URL = wasmUrl): Uint8Array<ArrayBuffer> {
  const path = fileURLToPath(url);
  try {
    return new Uint8Array(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new CliError(`the board core is not built: ${path} is missing. In the repository, run: ${BUILD}`);
    }
    throw new CliError(`the board core at ${path} cannot be read: ${reason(e)}`);
  }
}
