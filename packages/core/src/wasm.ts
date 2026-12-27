// Where the compiled board core is, for HostOptions.wasm: in the workspace,
// cargo's release build. The published package has a module of the same name
// that points at the copy inside it (scripts/pack.ts), so an importer finds
// the core in both.

/** The release build of the board core, for HostOptions.wasm (read it, or pass the URL to fetch). */
export const wasmUrl = new URL("../../../target/wasm32-unknown-unknown/release/caravanserai_core_wasm.wasm", import.meta.url);
