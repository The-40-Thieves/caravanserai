// Loader for the board core: one wasm module, a JSON request in and a JSON
// response out. See crates/core-wasm/src/lib.rs for the ABI.

import type { AdmitRequest, Limited } from "./admission";

export type { AdmitRequest, Limited } from "./admission";

/** A value bound to or read from SQLite through the host. */
export type SqlValue = null | number | string;

/** What the core asks the shell for. The shell answers every call synchronously. */
export interface Host {
  sql(statement: string, params: SqlValue[]): SqlValue[][];
  now(): number;
  edge(sender: string, recipient: string, action: string): boolean;
  /**
   * Admission (section 7 step 5): undefined to admit; a retry delay in ms,
   * or one with the name of the limit, to refuse with `rate_limited`.
   */
  admit(request: AdmitRequest): number | Limited | undefined;
  approve(stored: unknown): { approval: "allow" | "deny" } | { approval: "hold"; ref: string };
  /**
   * Receipt signer (spec/v1.md section 14). Synchronous: returns the 64-byte
   * Ed25519 signature by the board key over exactly these bytes (the section
   * 8.3 domain prefix and the canonical receipt body). Only called for boards
   * opened with `key`; the core verifies the signature before it stores the
   * receipt, and a failure rolls the write back.
   */
  sign?(message: Uint8Array): Uint8Array;
  /**
   * Peer policy (spec/v1.md section 12.5): may the machine whose key_id is
   * `machine` speak for `agent` on this board? Asked only for a federated
   * `forward` or `query`. Absent, or anything but `true`, denies.
   */
  peer?(machine: string, agent: string): boolean;
}

/** A board key held by the host, for boards opened with `key`. */
export interface Signer {
  /** `ed25519:` + base64url of the 32-byte public key: the `key` for `open`. */
  keyId: string;
  /** Synchronous Ed25519 signature (64 bytes) over `message`. */
  sign(message: Uint8Array): Uint8Array;
}

type Json = Record<string, unknown>;

interface Exports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  call(ptr: number, len: number): bigint;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function toB64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  // "=" appears in base64 only as padding.
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromB64url(text: string): Uint8Array {
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function hostAnswer(host: Host, req: Json): Json {
  if ("sql" in req) return { rows: host.sql(req.sql as string, req.params as SqlValue[]) };
  if ("now" in req) return { now: host.now() };
  if ("edge" in req) {
    const [s, r, a] = req.edge as [string, string, string];
    return { allow: host.edge(s, r, a) };
  }
  if ("peer" in req) {
    const [m, a] = req.peer as [string, string];
    return { allow: host.peer?.(m, a) === true };
  }
  if ("admit" in req) {
    const out = host.admit(req.admit as AdmitRequest);
    if (out === undefined) return {};
    return typeof out === "number" ? { retry_after_ms: out } : { retry_after_ms: out.retry_after_ms, limit: out.limit };
  }
  if ("approve" in req) return host.approve(req.approve);
  if ("sign" in req) {
    if (!host.sign) return { error: "host has no receipt signer" };
    return { sig: toB64url(host.sign(fromB64url(req.sign as string))) };
  }
  return { error: "unknown host request" };
}

/** One instance of the core. Not reentrant: one call at a time. */
export class Core {
  #exports!: Exports;
  #host: Host | undefined;

  private constructor() {}

  /**
   * Compile (if given bytes) and instantiate. Bytes need run-time
   * compilation, which Workers refuse: there, import the module (wrangler
   * compiles it at build time) and use `fromModule`. Passing a compiled
   * module works everywhere.
   */
  static async load(wasm: ArrayBuffer | Uint8Array | WebAssembly.Module): Promise<Core> {
    // Workers refuse to compile at run time (they import a compiled module),
    // so their types omit compile; Bun and browsers have it.
    const compile = (WebAssembly as unknown as { compile(b: ArrayBuffer | Uint8Array): Promise<WebAssembly.Module> }).compile;
    const module = wasm instanceof WebAssembly.Module ? wasm : await compile(wasm);
    return Core.fromModule(module);
  }

  /**
   * Instantiate synchronously from a module compiled once, so a host with
   * many boards compiles the core a single time.
   */
  static fromModule(module: WebAssembly.Module): Core {
    const core = new Core();
    const imports = { env: { host: (ptr: number, len: number) => core.#onHost(ptr, len) } };
    core.#exports = new WebAssembly.Instance(module, imports).exports as unknown as Exports;
    return core;
  }

  /** Send one request; `host` serves every callback made while it runs. */
  call(host: Host, request: Json): Json {
    this.#host = host;
    try {
      const out = this.#exports.call(...this.#write(JSON.stringify(request)));
      return JSON.parse(this.#take(out)) as Json;
    } finally {
      this.#host = undefined;
    }
  }

  #write(text: string): [number, number] {
    const bytes = encoder.encode(text);
    const ptr = this.#exports.alloc(bytes.length);
    // alloc may grow memory, so take the buffer after it.
    new Uint8Array(this.#exports.memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  }

  #take(packed: bigint): string {
    const ptr = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const text = decoder.decode(new Uint8Array(this.#exports.memory.buffer, ptr, len).slice());
    this.#exports.dealloc(ptr, len);
    return text;
  }

  #onHost(ptr: number, len: number): bigint {
    // The core owns the request buffer and frees it; we own the response until it takes it.
    const req = decoder.decode(new Uint8Array(this.#exports.memory.buffer, ptr, len).slice());
    let answer: Json;
    try {
      if (!this.#host) throw new Error("host called outside a call");
      answer = hostAnswer(this.#host, JSON.parse(req) as Json);
    } catch (e) {
      answer = { error: e instanceof Error ? e.message : String(e) };
    }
    const [p, l] = this.#write(JSON.stringify(answer));
    return (BigInt(p) << 32n) | BigInt(l);
  }
}
