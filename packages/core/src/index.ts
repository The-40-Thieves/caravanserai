// Loader for the board core: one wasm module, a JSON request in and a JSON
// response out. See crates/core-wasm/src/lib.rs for the ABI.

import type { AdmitRequest, Limited } from "./admission";

export type { AdmitRequest, Limited } from "./admission";

/** A value bound to or read from SQLite through the host. */
export type SqlValue = null | number | string;

/**
 * One row of an agent's edge-kind policy, for `whoami`: `send:<kind>`,
 * `send:card.notify` or `send:*`, towards an agent ID, `@board` or `*`.
 */
export interface Edge {
  action: string;
  resource: string;
}

/** `complete` is true only when the agent has no other edge, implied ones apart. */
export interface EdgeList {
  edges: Edge[];
  complete: boolean;
}

/** The edge-kind policy (spec/v1.md section 14): may `sender` perform `action` toward `recipient`? */
export interface EdgeCheck {
  (sender: string, recipient: string, action: string): boolean;
  /**
   * The edges of `agent`, for `whoami`. Optional. They must agree with the
   * check. Synchronous. undefined when this policy cannot list them. An
   * answer of any other shape fails the `whoami` call.
   */
  list?(agent: string): EdgeList | undefined;
}

/** What the core asks the shell for. The shell answers every call synchronously. */
export interface Host {
  sql(statement: string, params: SqlValue[]): SqlValue[][];
  now(): number;
  edge: EdgeCheck;
  /**
   * Admission (section 7 step 5): undefined to admit; a retry delay in whole
   * ms, or one with the name of the limit (1 to 64 bytes), to refuse with
   * `rate_limited`. Anything else, a promise or `null` included, admits
   * nothing: the write fails with a host error.
   */
  admit(request: AdmitRequest): number | Limited | undefined;
  /**
   * Approval gate (section 7 step 7). `limit` (1 to 64 bytes) names the
   * gate's own limit that refused, and reaches the sender as `details.limit`
   * of `approval_denied`: `open_approvals` when too many of the sender's
   * writes wait for a decision, or for the retry that uses it, `held_bytes`
   * when the write is too large to hold. Give none for a decision about the
   * write itself, such as a person's. A `limit` that is no such name still
   * denies, without it.
   */
  approve(stored: unknown): { approval: "allow" } | { approval: "deny"; limit?: string } | { approval: "hold"; ref: string };
  /**
   * Receipt signer (spec/v1.md section 14). Synchronous: returns the 64-byte
   * Ed25519 signature by the board key over exactly these bytes (the section
   * 8.3 domain prefix and the canonical receipt body). Only called for boards
   * opened with `key`; the core verifies the signature before it stores the
   * receipt, and a failure rolls the write back. Home records (section 12.3)
   * and move exports (section 12.4) are signed the same way, each under its
   * own domain prefix.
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

/**
 * The wire form of an admission answer. Checked before it is serialized,
 * because JSON drops `undefined` and turns NaN into null: a refusal that
 * lost its delay must not read as an admission.
 */
function admitAnswer(out: unknown): Json {
  if (out === undefined) return { admit: true };
  const refusal: Partial<Limited> | undefined =
    typeof out === "number" ? { retry_after_ms: out } : out !== null && typeof out === "object" ? out : undefined;
  if (!refusal || !("retry_after_ms" in refusal)) throw new Error("host sent a malformed admission answer");
  const { retry_after_ms, limit } = refusal;
  if (!Number.isSafeInteger(retry_after_ms) || (retry_after_ms as number) < 0) throw new Error("host sent a malformed retry_after_ms");
  if (limit === undefined) return { retry_after_ms };
  if (typeof limit !== "string") throw new Error("host sent a malformed limit");
  return { retry_after_ms, limit };
}

/**
 * The wire form of an approval answer. A limit that JSON or the core's parser
 * would not take is left out, so the write is denied and does not fail with a
 * host error. The core checks the length of the name.
 */
function approveAnswer(out: unknown): Json {
  const answer = out as { approval?: unknown; limit?: unknown } | null | undefined;
  if (answer?.approval !== "deny") return out as Json;
  const { limit } = answer;
  return typeof limit === "string" && !/\p{Surrogate}/u.test(limit) ? { approval: "deny", limit } : { approval: "deny" };
}

function hostAnswer(host: Host, req: Json): Json {
  if ("sql" in req) return { rows: host.sql(req.sql as string, req.params as SqlValue[]) };
  if ("now" in req) return { now: host.now() };
  if ("edge" in req) {
    const [s, r, a] = req.edge as [string, string, string];
    return { allow: host.edge(s, r, a) };
  }
  if ("edges" in req) {
    const list = host.edge.list?.(req.edges as string);
    // Only undefined means "cannot list": the core refuses any other answer
    // that is not a list, null included.
    return list === undefined ? { edges: [], complete: false } : (list as unknown as Json);
  }
  if ("peer" in req) {
    const [m, a] = req.peer as [string, string];
    return { allow: host.peer?.(m, a) === true };
  }
  if ("admit" in req) return admitAnswer(host.admit(req.admit as AdmitRequest));
  if ("approve" in req) return approveAnswer(host.approve(req.approve));
  if ("sign" in req) {
    if (!host.sign) return { error: "host has no receipt signer" };
    return { sig: toB64url(host.sign(fromB64url(req.sign as string))) };
  }
  return { error: "unknown host request" };
}

/** The core's own answer to a write inside another one (spec/v1.md section 7). */
export function reentrantWrite(): Json {
  return { error: "reentrant_write", message: "another write on this board is in progress", status: 500 };
}

/**
 * One instance of the core, for one board. Not reentrant: one call at a time,
 * and a call made while another runs (from a host callback) is refused with
 * `reentrant_write`, leaving the running one as it was.
 */
export class Core {
  readonly #module: WebAssembly.Module;
  /** The live instance; undefined after a call threw, until the next call. */
  #exports: Exports | undefined;
  /** The last `open` that succeeded, to open a replacement instance with. */
  #opened: string | undefined;
  #host: Host | undefined;

  private constructor(module: WebAssembly.Module) {
    this.#module = module;
    this.#exports = this.#instantiate();
  }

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
    return new Core(module);
  }

  #instantiate(): Exports {
    // An instance only ever calls back while it runs a call, so its own
    // exports are the ones to answer through.
    const exports: Exports = new WebAssembly.Instance(this.#module, {
      env: { host: (ptr: number, len: number) => this.#onHost(exports, ptr, len) },
    }).exports as unknown as Exports;
    return exports;
  }

  /**
   * Send one request; `host` serves every callback made while it runs.
   *
   * A call that throws (a trap in the core, or memory it could not get) is a
   * bug, and it skipped the core's own cleanup: the instance still counts a
   * write as running. The throw reaches the caller, so its transaction rolls
   * back, and the next call gets a new instance with the same board open.
   * The board's state is in its store, so nothing is lost with the old one.
   */
  call(host: Host, request: Json): Json {
    if (this.#host) return reentrantWrite();
    const text = JSON.stringify(request);
    this.#host = host;
    try {
      if (!this.#exports) {
        const fresh = this.#instantiate();
        if (this.#opened !== undefined) this.#ask(fresh, this.#opened);
        this.#exports = fresh;
      }
      const answer = this.#ask(this.#exports, text);
      if (request.op === "open" && "ok" in answer) this.#opened = text;
      return answer;
    } catch (e) {
      this.#exports = undefined;
      throw e;
    } finally {
      this.#host = undefined;
    }
  }

  #ask(exports: Exports, text: string): Json {
    const packed = exports.call(...this.#write(exports, text));
    const ptr = Number(packed >> 32n);
    const len = Number(packed & 0xffffffffn);
    const out = decoder.decode(new Uint8Array(exports.memory.buffer, ptr, len).slice());
    exports.dealloc(ptr, len);
    return JSON.parse(out) as Json;
  }

  #write(exports: Exports, text: string): [number, number] {
    const bytes = encoder.encode(text);
    const ptr = exports.alloc(bytes.length);
    // alloc may grow memory, so take the buffer after it.
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    return [ptr, bytes.length];
  }

  #onHost(exports: Exports, ptr: number, len: number): bigint {
    // The core owns the request buffer and frees it; we own the response until it takes it.
    const req = decoder.decode(new Uint8Array(exports.memory.buffer, ptr, len).slice());
    let answer: string;
    try {
      if (!this.#host) throw new Error("host called outside a call");
      // Serialized inside the try: an answer JSON cannot hold (a bigint, a
      // cycle) is a failed host call like any other.
      answer = JSON.stringify(hostAnswer(this.#host, JSON.parse(req) as Json));
    } catch (e) {
      answer = JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
    }
    const [p, l] = this.#write(exports, answer);
    return (BigInt(p) << 32n) | BigInt(l);
  }
}
