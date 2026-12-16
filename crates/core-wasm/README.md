# caravanserai-core-wasm

The board core (`crates/core`) as one wasm module, for the TypeScript shells
(a Durable Object and Bun). The ABI is hand-rolled JSON; there is no
wasm-bindgen.

```sh
cargo build -p caravanserai-core-wasm --target wasm32-unknown-unknown --release
```

## Memory

| Export | Meaning |
| --- | --- |
| `alloc(len) -> ptr` | A buffer of `len` bytes in the module's memory. |
| `dealloc(ptr, len)` | Free a buffer from `alloc` or from a response. |
| `call(ptr, len) -> u64` | One UTF-8 JSON request in (ownership passes to the core), one response out as `ptr << 32 \| len`. The shell reads it, then frees it with `dealloc`. |

| Import (`env`) | Meaning |
| --- | --- |
| `host(ptr, len) -> u64` | One host request in (the core keeps and frees it), one host response out, written by the shell into a buffer from `alloc`. The core frees it. |

`alloc` may grow memory: take `memory.buffer` again after calling it.

## Requests (`call`)

| `op` | Members | `ok` |
| --- | --- | --- |
| `open` | `board` and exactly one of `seed` (64 hex digits, the Ed25519 seed) or `key` (a board key id the host holds: `ed25519:` + base64url of the 32-byte public key) | `{"key": <key id>}` |
| `init` | `nonce` (16 random bytes as 32 hex digits) | `{}` |
| `send` | `agent`, `envelope` (the envelope's raw JSON text, as a string) | see below |
| `expire` | `card` | committed or `null` |
| `cascade_next` | | committed or `null` |
| `cascades_queued` | | `true` if any cascade is queued (one whose dependent is already terminal counts), else `false` |
| `next_expiry` | | `{"at": <ms>, "card": <id>}` for the earliest lease, or `null` |
| `inbox` | `agent`, optional `limit` | `{epoch, cursor, items}` |
| `ack` | `agent`, `epoch`, `through` | `{epoch, cursor}` |
| `ready` | `agent`, optional `limit` | ready cards |
| `forward` | `machine` (the asking machine's key_id), `agent`, `envelope` (raw JSON text) | as `send` |
| `query` | `machine`, `agent`, `tool` (`inbox`, `ack` or `ready`), optional `args` object | what the tool returns |

`forward` and `query` serve a federation frame (section 12.5) the home
machine's daemon has already checked. Peer policy (the `peer` host request)
takes the place of the token check and runs after the `moved` check, before
anything else. A `query` keeps an `inbox` or `ready` answer within the
federation frame limit; `ack` writes, so run it in a transaction like `send`.

The envelope travels as text so the core sees duplicate member names and
applies the depth limit to the envelope alone, not to this request. A shell
that holds a parsed value runs the plain-JSON checks on it first
(`checkPlain` in `@caravanserai/jcs`), since `JSON.stringify` turns `NaN`
into `null` and drops `undefined` members.

`init` refuses a store that belongs to another board before changing it. The
nonce makes the delivery epoch unique even when a store is rebuilt within one
millisecond.

`open` holds no host state and needs no transaction. Every other call can
read or write SQL and must run inside one transaction the shell owns.

A response is one of:

- `{"ok": ...}`: commit. For a write, *committed* is
  `{receipt, seq, wake, cascades}`; `receipt` is the canonical receipt text.
- `{"duplicate": <receipt>}`: a replay; nothing was written.
- `{"expire_first": <card>}`: commit nothing, run `expire` for that card in its
  own transaction, then send again (section 7 step 3).
- `{"error": <code>, "message", "details"?, "status"}`: the spec's error body
  plus the HTTP status. Roll back.
- `{"host_error": <text>}`: the host failed. Roll back.

After a committed write with `cascades: true`, call `cascade_next` in its own
transaction until it returns `null`. Every committed write, the shell's own
expiries and cascades included, carries `wake` events for the shell to send;
`BunBoard` reports each one through its `onCommit` option.

## Host requests (`host`)

| Request | Response |
| --- | --- |
| `{"sql", "params"}` | `{"rows": [[...], ...]}`; values are `null`, integers or strings |
| `{"now": true}` | `{"now": <ms>}` |
| `{"edge": [sender, recipient, action]}` | `{"allow": bool}` |
| `{"peer": [machine, agent]}` | `{"allow": bool}`; only `forward` and `query` ask it, and anything but `true` denies |
| `{"admit": {board, sender, kind, recipient, card, bytes, lease_ms, waiting, stored_bytes, renewed_at, held_lease_ms, finishing}}` | `{}` to admit, `{"retry_after_ms": n, "limit"?: name}` to rate-limit |
| `{"approve": <stored envelope>}` | `{"approval": "allow" \| "deny"}` or `{"approval": "hold", "ref": ...}` |
| `{"sign": <base64url message>}` | `{"sig": <base64url of the 64-byte Ed25519 signature>}` |

`sign` is sent only for a board opened with `key`, once per receipt, inside
the write's transaction. The message is the exact bytes to sign: the section
8.3 domain prefix followed by the canonical receipt body. The core checks the
signature against `key` (strict verification) before storing the receipt; a
failed, malformed or wrong signature fails the call with `host_error`, so
nothing is stored.

Any request may be answered `{"error": <text>}`. A failed `approve` denies and
a failed `admit` rate-limits: the gates fail closed.

`packages/core` is the TypeScript loader; `packages/core/src/bun.ts` is a
shell on `bun:sqlite`.
