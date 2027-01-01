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

A `call` that traps is a bug, and leaves the instance unusable: it still
counts that write as running. Roll the transaction back, discard the
instance, and `open` the board in a new one. Nothing is lost, since the
board's state is in its store.

## Requests (`call`)

| `op` | Members | `ok` |
| --- | --- | --- |
| `open` | `board` and exactly one of `seed` (64 hex digits, the Ed25519 seed) or `key` (a board key id the host holds: `ed25519:` + base64url of the 32-byte public key) | `{"key": <key id>}` |
| `init` | `nonce` (16 random bytes as 32 hex digits) | `{}` |
| `send` | `agent`, `envelope` (the envelope's raw JSON text, as a string) | see below |
| `expire` | `card` | committed or `null` |
| `cascade_next` | | committed; `{"dropped": true}` when it only dropped entries whose dependent was already terminal (at most 100 in one call), so call it again; `null` when the queue is empty |
| `cascades_queued` | | `true` if any cascade is queued (one whose dependent is already terminal counts), else `false` |
| `next_expiry` | | `{"at": <ms>, "card": <id>}` for the earliest lease, or `null` |
| `inbox` | `agent`, optional `limit` | `{epoch, cursor, items}` |
| `ack` | `agent`, `epoch`, `through` | `{epoch, cursor}` |
| `ready` | `agent`, optional `limit` | ready cards |
| `get_card` | `agent`, `card_id` | the whole card |
| `list_cards` | `agent`, optional `role`, `state`, `after`, `limit`; one of the wrong type is a `bad_request` | `{cards, next}`, `next` only when more cards follow |
| `whoami` | `agent` | `{agent, board, inbox, edges, complete}` |
| `forward` | `machine` (the asking machine's key_id), `agent`, `envelope` (raw JSON text) | as `send` |
| `query` | `machine`, `agent`, `tool` (`inbox`, `ack`, `ready`, `get_card`, `list_cards` or `whoami`; any other is a `bad_request`, after peer policy), optional `args` object | what the tool returns |

`forward` and `query` serve a federation frame (section 12.5) the home
machine's daemon has already checked. Peer policy (the `peer` host request)
takes the place of the token check and runs after the `moved` check, before
anything else. A `query` keeps every answer within the
federation frame limit; `ack` writes, so run it in a transaction like `send`.

The envelope travels as text so the core sees duplicate member names and
applies the depth limit to the envelope alone, not to this request. A shell
that holds a parsed value runs the plain-JSON checks on it first
(`checkPlain` in `@caravanserai/jcs`), since `JSON.stringify` turns `NaN`
into `null` and drops `undefined` members. The core stops parsing once the
canonical form has to pass the stored-envelope limit, so a text far over it
never becomes a value; the shell limits the text itself before copying it in.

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
| `{"edges": agent}` | `{"edges": [{"action", "resource"}, ...], "complete": bool}`: the agent's rows of the edge-kind policy, `{"edges": [], "complete": false}` when the policy cannot list them; anything else fails the call with `host_error`. Only `whoami` asks it |
| `{"peer": [machine, agent]}` | `{"allow": bool}`; only `forward` and `query` ask it, and anything but `true` denies |
| `{"admit": {board, sender, kind, recipient, card, bytes, lease_ms, waiting, stored_bytes, sender_stored_bytes, renewed_at, held_lease_ms, finishing}}` | `{"admit": true}` to admit, `{"retry_after_ms": n, "limit"?: name}` (whole ms, a name of 1 to 64 bytes) to rate-limit; anything else fails the call with `host_error` |
| `{"approve": <stored envelope>}` | `{"approval": "allow"}`, `{"approval": "deny", "limit"?: name}` (a name of 1 to 64 bytes; with any other the write is denied without it) or `{"approval": "hold", "ref": ...}`; anything else denies |
| `{"sign": <base64url message>}` | `{"sig": <base64url of the 64-byte Ed25519 signature>}` |

`sign` is sent only for a board opened with `key`: once per receipt, inside
the write's transaction, and once for a home record (section 12.3) or a move
export (section 12.4). The message is the exact bytes to sign: the domain
prefix of its section followed by canonical JSON. The core checks the
signature against `key` (strict verification) before using it; a
failed, malformed or wrong signature fails the call with `host_error`, so
nothing is stored.

Any request may be answered `{"error": <text>}`. A failed `approve` denies and
a failed `admit` rate-limits: the gates fail closed.

`packages/core` is the TypeScript loader; `packages/core/src/bun.ts` is a
shell on `bun:sqlite`.
