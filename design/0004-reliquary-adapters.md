# Reliquary-TC adapters: hosting boards in Reliquary

Status: **proposed** 2026-12-17 (THE-1925). Written against caravanserai `main` at 85338ec and reliquary-tc `main` at b05427661. Brought up to date 2026-12-31 with what Reliquary-TC has built. The board host there is not released yet.

The spec is `spec/v1.md`. The four host interfaces are the ones THE-1924 put in place: the token check (`TokenCheck` in `@caravanserai/standalone/tokens`), the edge policy, the approval gate and the receipt signing key (`Policy`, and `KeyStore` or `Signer`, in `@caravanserai/core`). This document says how Reliquary-TC supplies each one, and what each side has to build.

## 1. Direction of the dependency

Reliquary depends on the board packages; the board never imports Reliquary. Every adapter below lives in the Reliquary repo and is written against the published board packages. Nothing in this repo learns about personas, folder ACLs or Reliquary's key registry.

The board packages are private today. They export TypeScript source and need a wasm build, so nothing outside this repo can depend on them. Decided (2026-12-17): **publish them to npm**, built and versioned by a release workflow, as:

| Package | Contents |
| -- | -- |
| `@the-40-thieves/caravanserai-jcs` | Plain JSON and canonical bytes. The others depend on it. |
| `@the-40-thieves/caravanserai-core` | The host, board, MCP, A2A, home and wake modules, compiled to JavaScript with type declarations, plus the release wasm build: `import { wasmUrl } from "@the-40-thieves/caravanserai-core/wasm"`, then `wasm: readFileSync(wasmUrl)`. |
| `@the-40-thieves/caravanserai-standalone` | The token checks and policy builders. |
| `@the-40-thieves/caravanserai-conformance` | The conformance suite, so Reliquary can run it against its host. |

The scope matches Reliquary's own packages (`@the-40-thieves/reliquary-tc-shared` and so on). `scripts/pack.ts` builds them without touching the workspace: it compiles each package's `src` one file per module, adds `.js` to relative imports, renames `@caravanserai/*` to the published names, and turns the spec schemas core imports into modules inside the package. `scripts/pack-check.ts` (run in CI) installs the packed tarballs into a scratch project, type-checks a consumer under `nodenext` resolution, and runs a board on them. A tag `packages-v<version>` publishes all four at that version with npm provenance (`.github/workflows/release-packages.yml`), from CI only: one job builds the tarballs and checks them, and a second, which runs no repository code, publishes those same tarballs.

`BoardHost` needs Bun (`bun:sqlite`, Bun's WebSocket upgrade). Reliquary's production already runs on Bun, so THE-2024 hosts boards only when Reliquary runs on Bun, and refuses a `boards` config under Node with a clear error. A Node SQLite adapter for the host is not planned.

## 2. Where boards live

Reliquary serves one Hono app (`createHttpApp`). The board host mounts into it under `/boards/*` (MCP, A2A, the Agent Card, `/home`, the wake stream), the paths the hosts already serve. It does not share `/mcp`: the board tools are a separate endpoint, as the ticket asks.

Each board has addresses of its own. They are on the origin of `auth.resource`, whatever its path is, and two of them are resources that a token can be bound to:

| Address | What it is | A token with this audience is good at |
| -- | -- | -- |
| `{origin}/boards/{id}` | The board's home locator | The board's MCP endpoint, A2A endpoint and wake stream |
| `{origin}/boards/{id}/mcp` | The board's MCP endpoint | That endpoint only |

So a program that uses both the MCP endpoint and the wake stream needs a token for the home locator. A token for one board is refused at every other board. A token minted for the vault endpoint is not a board token, and a board token cannot call vault tools.

Where Reliquary publishes OAuth protected resource metadata (RFC 9728), each of the two addresses has its own document, at `/.well-known/oauth-protected-resource/boards/{id}` and `/.well-known/oauth-protected-resource/boards/{id}/mcp`. Its `resource` is that address.

Config (in Reliquary's server schema):

```yaml
boards:
  dir: <cacheDir>/boards        # the BoardHost directory
  hosted:
    - id: 01JF3Q2Z8X5V7W9Y0A1B2C3D4E
      vault: work               # the vault whose personas and ACL decide edges
      folder: boards/build      # the folder in that vault this board stands for
      approval: [card.create]   # kinds held for a human (section 6)
```

Boards are hosted on the cave, the machine Reliquary already runs on. A Reliquary host is an ordinary home: its board host can `move` a board in and out as the Bun and DO hosts can. Reliquary has no command for a move.

## 3. Token check: OAuth, JWT and personas

`TokenCheck` is `(token, resource?) => Promise<string | Verified | undefined>`: the agent id alone, or `{ agent, expiresAt?, boards? }`, which also closes wake streams when the token expires. Reliquary builds it from its own verifier (`createTokenVerifier`), not from `jwtTokens`, so `as` tokens, revocation, `requireJti` and HS-signed tokens behave exactly as they do for `/mcp`.

The agent id comes from the **persona**, never from a claim the user controls (threat model F-04). A persona gains an optional `agent`:

```yaml
personas:
  builder:
    vaults: [work]
    scopes: [read:*, write:*]
    agent: codex@cave
```

The check:

1. Verify the token with Reliquary's verifier. Refuse one whose `aud` does not name the board of the request: at the MCP endpoint its home locator or the endpoint's own address, at the A2A endpoint and the wake stream the home locator only (section 2).
2. Resolve its `persona` claim with `resolvePersona`. A token with no persona, or a persona with no `agent`, is not a board token.
3. Return the persona's `agent`. A board token for a board whose vault is not one of the persona's vaults is refused.

The persona claim is chosen at consent by the user and stored on the grant, so it is issuer-set: a client cannot pick another agent id.

## 4. Edge policy: personas and folder ACLs

Edges are generated, not hand-written. For each hosted board, Reliquary builds `EdgeRule` rows from the personas bound to the board's vault and from that vault's folder ACL, then hands them to `configEvaluator` and `edgePolicy` from the standalone package. The config is read at the start, so a change to it needs a restart.

| Access to the board's `folder`, for the persona's scopes | Rows for `subject = persona.agent` |
| -- | -- |
| Write: the scopes grant `write:notes`, and the ACL allows it (`evaluatePathAcl(acl, "write", folder, scopes)`) | `send:*` towards `@board` (every card kind), and `send:message` and `send:card.notify` towards every other agent of the board. |
| Only read: the scopes grant `read:notes`, and the ACL allows it | None. The agent can read its own inbox and wake stream (not edge-checked), but cannot write. |
| Neither | None, and the token check refuses it for this board. |

The ACL has to allow it for the folder itself and for a note in it. If a folder rule asks for more scopes, the persona needs those too.

`send:card.notify` is there because naming an agent on a card, as owner, reviewer or the target of a handoff, needs the same permission as messaging them (spec section 6.4). A persona can narrow both with `board.to: [agent ids]`, the only agents it may message or name on a card. Anything no row allows is denied, as in the standalone policy. No row has `send:assign` towards an agent, so an `assign` is refused with `no_edge`. Peer policy (federation) is not generated: it stays a hand-written `peers` list in the board's config entry.

The rows are the agent's, so they are the same for every token of its persona. A token from Reliquary's authorization server can carry fewer scopes than the persona has, and the table is then applied to the scopes that are left. If that is only read, every send with the token is refused with `no_edge`, and `whoami` lists no edges (spec section 11). If it is neither, the token is refused.

The rules are deliberately coarse. A finer mapping (say, an ACL rule per card label) can replace `configEvaluator` later behind the same `AccessEvaluator` seam.

## 5. Receipt signing: a per-board key

A board's key must stay **the same for the life of the board**: a board whose key no longer matches its receipts refuses to open. Reliquary's provenance signer uses the active `mint` key, which can be rotated, so it cannot sign receipts.

Decided (2026-12-17): **a per-board key kept by Reliquary**, beside the registry's keys but not one of them:

- One Ed25519 seed per board, created when the board is created (or imported on a move in), in `auth-keys/board-<board>.key`. It is written and read with the registry's key-file trust: owner-only file in a 0700 directory, no symlinks followed, checked on every read.
- Not a registry key purpose, and no row in `auth.db`. So it is never rotated, never listed in `/.well-known/jwks.json`, never usable for `as` or `mint` signing, and the token verifier cannot resolve it. A board key file alone does not mark the auth registry as initialised.
- Moving a board out hands its seed to the new home through the sealed-seed path (THE-2019), then deletes the local key file.

Revised (2026-12-17, while building THE-2025): the adapter is a **key store**, `keys: boardKeyStore(authKeysDir)` on `HostOptions`, not `signer`. The store has the core's `KeyStore` shape (`create`, `load`, `remove` of a 32-byte seed), and the host signs receipts itself. A host given `signer` instead never sees the seed, so `move()` returns no sealed seed and `import` refuses one: a board signed that way could not move between homes. `boardKeyId(seed)` gives the board's `ed25519:` key id for display and for signing ledger lines (section 7).

## 6. Approval gate: a human decides

The core's `approve(stored)` is synchronous and may return `hold` with a reference. The board then refuses the write with `approval_pending` and the reference, and the sender retries the identical envelope later (spec section 7, step 7). So an asynchronous human gate needs no change to the core.

Decided (2026-12-17): **a human approves through Reliquary, never the agent.** MCP elicitation is not used: on a board write the calling client is the agent itself.

- `approve(stored)` hashes the stored envelope (the receipt's `envelope` hash). If a decision for that hash exists and has not expired, it returns it. Otherwise, for a kind the board's `approval` list names, it records a pending hold, within the limits below, and returns `{ approval: "hold", ref }`, with `ref` the hash. Every other kind is allowed.
- Where Reliquary's managed review pages run, an operator decides in the browser, at `<issuer>/oauth/review/board`. They need a passkey and an account whose scope bound names `admin:board`.
- Everywhere else they decide with the `reliquary-tc board` command: `board holds` lists the held writes and `board approve|deny <ref>` decides one. Access to the server's files is what allows it. A managed review deployment refuses the command.
- A decision is single-use: the retry it answers consumes it. It expires after 24 hours, after which the retry is held again.
- A sender can have at most 50 writes on a board that wait for a decision or for the retry that uses it, each of at most 64 KiB. A write past a limit is not held: the gate returns `deny`, the sender gets `approval_denied`, and the server log says why. A hold that nobody decides is dropped after 30 days.
- Holds and decisions live in `auth.db`, and every decision is audited.

## 7. Anchoring chain heads in git

Reliquary had no git ledger: provenance seq ranges could go into commit trailers, but no chain head was ever written to git. Decided (2026-12-17): **a ledger file in the vault, committed through the companion plugin.**

- `.reliquary/ledger.jsonl` in each vault that `ledger.vaults` names. Anchoring is off for every other vault, and so for the boards hosted for it. One line per anchor: `{ts, chain, head_seq, head_hash, kid, sig}`, where `kid` names the signing key and `chain` is `board:<id>` (the board's latest receipt seq and hash, signed by the board key) or `provenance:<vault>` (the provenance head, signed by the provenance key).
- Anchored every `ledger.intervalMinutes` (default 15) when a head moved. The file is staged and committed with the git bridge (`/git/stage`, `/git/commit`), with the message `reliquary-tc: anchor <chain>@<seq>`.
- A clean stop writes a last anchor once the boards have closed, so it covers their last receipts. The server waits at most 5 seconds for it. An anchor that was not written then is written after the next start.
- A verifier with the repo and a board's receipts checks that each anchored head is a receipt in the chain, and that the chain never forks from an earlier anchor. That turns a quiet rewrite of board history into a visible change in git history.
- With no companion plugin, or a vault that is not a git repo, anchoring is off and the server logs it once.
- In the first release no deployment has both browser decisions (section 6) and git anchors: the managed review pages need a headless vault, and anchoring needs one that is open in Obsidian. Where receipts are anchored, held writes are decided with the command.

## 8. Work and order

| Ticket | Repo | What |
| -- | -- | -- |
| THE-2023 | caravanserai | Build and publish the four packages (section 1). Everything else waits on it. |
| THE-2024 | reliquary-tc | Mount the board host, the addresses of each board, the token check and the edge policy (sections 2 to 4). Runs the conformance suite against the Reliquary host. |
| THE-2025 | reliquary-tc | The board key store (section 5). |
| THE-2026 | reliquary-tc | Holds, decisions, the CLI and review pages (section 6). |
| THE-2027 | reliquary-tc | The vault ledger and anchoring (section 7). Also waits on THE-2025. |

THE-2024 to THE-2026 each depend only on THE-2023. THE-2025 lands before THE-2024 ships to users, so THE-2024 mounts the host with the board key store from the start and no hosted board ever keeps its seed in the host's default `<board>.key` file, which would have to be migrated.

## 9. Open questions

- Should a persona's `agent` be allowed to differ per board, for one person running the same persona on several boards? Not in this version: one persona, one agent id.
