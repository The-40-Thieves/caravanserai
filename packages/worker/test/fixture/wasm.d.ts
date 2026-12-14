declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

// node:crypto under nodejs_compat, as far as the fixture's host signer uses it.
declare module "node:crypto" {
  interface KeyObject {}
  export function createPrivateKey(options: { key: object; format: "jwk" }): KeyObject;
  export function sign(algorithm: null, data: Uint8Array, key: KeyObject): Uint8Array;
}
