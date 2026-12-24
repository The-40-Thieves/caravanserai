# Reliquary-TC adapters: hosting boards in Reliquary

Status: **proposed** 2026-12-17 (THE-1925). Written against caravanserai `main` at 85338ec and reliquary-tc `main` at b05427661.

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

Board tokens are audience-bound to their own resource, `<auth.resource>/boards`, added to `allowedResources`. A token minted for the vault endpoint is not a board token, and a board token cannot call vault tools.

Config (in Reliquary's server schema):

```yaml
boards:
  dir: <cacheDir>/boards        # the BoardHost directory
  hosted:
    - id: 01JF3Q2Z8X5V7W9Y0A1B2C3D4E
      vault: work               # the vault whose personas and ACL decide edges
      folder: boards/build      # the folder in that vault this board stands for
      approval: [card.cancel]   # kinds held for a human (section 6)
```

Boards are hosted on the cave, the machine Reliquary already runs on. A Reliquary host is an ordinary home: `move` in and out works as for the Bun and DO hosts.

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

1. Verify the token with Reliquary's verifier. Refuse one whose `aud` is not the boards resource.
2. Resolve its `persona` claim with `resolvePersona`. A token with no persona, or a persona with no `agent`, is not a board token.
3. Return the persona's `agent`. A board token for a board whose vault is not one of the persona's vaults is refused (the token is board-restricted in the sense of `boardRestricted`).

The persona claim is chosen at consent by the user and stored on the grant, so it is issuer-set: a client cannot pick another agent id.

## 4. Edge policy: personas and folder ACLs

Edges are generated, not hand-written. For each hosted board, Reliquary builds `EdgeRule` rows from the personas bound to the board's vault and from that vault's folder ACL, then hands them to `configEvaluator` and `edgePolicy` from the standalone package. Rows are rebuilt when the config reloads.

| ACL on the board's `folder`, for the persona's scopes | Rows for `subject = persona.agent` |
| -- | -- |
| `write` allowed (`evaluatePathAcl(acl, "write", folder, scopes)`) | `send:*` towards `@board` (every card kind), and `send:message` towards every other agent of the board. |
| `read` only | None. The agent can read its own inbox and wake stream (not edge-checked), but cannot write. |
| Denied | None, and the token check refuses it for this board. |

A persona can narrow this with `board.to: [agent ids]`, the only agents it may message. Anything no row allows is denied, as in the standalone policy. Peer policy (federation) is not generated: it stays a hand-written `peers` list in the board's config entry.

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

- `approve(stored)` hashes the stored envelope (the receipt's `envelope` hash). If a decision for that hash exists and has not expired, it returns it. Otherwise, for a kind the board's `approval` list names, it records a pending hold and returns `{ approval: "hold", ref }`, with `ref` the hash. Every other kind is allowed.
- Pending holds show on Reliquary's review pages and through `reliquary-tc board approve|deny <ref>` (scope `admin:board`, an `execute`-family confirmation like other admin actions).
- A decision is single-use: the retry it answers consumes it. It expires after 24 hours, after which the retry is held again.
- Holds and decisions live in `auth.db`, next to elicit tokens, and are audited like them.

## 7. Anchoring chain heads in git

Reliquary has no git ledger: provenance seq ranges can go into commit trailers, but no chain head is ever written to git. Decided (2026-12-17): **a ledger file in the vault, committed through the companion plugin.**

- `.reliquary/ledger.jsonl` in each vault that hosts a board. One line per anchor: `{ts, chain, head_seq, head_hash, sig}`, where `chain` is `board:<id>` (the board's latest receipt seq and hash, signed by the board key) or `provenance:<vault>` (the provenance head, signed by the provenance key).
- Anchored every `ledger.interval` (default 15 minutes) when a head moved, and on shutdown. The file is staged and committed with the git bridge (`/git/stage`, `/git/commit`), with the message `reliquary-tc: anchor <chain>@<seq>`.
- A verifier with the repo and a board's receipts checks that each anchored head is a receipt in the chain, and that the chain never forks from an earlier anchor. That turns a quiet rewrite of board history into a visible change in git history.
- With no companion plugin, or a vault that is not a git repo, anchoring is off and the server logs it once.

## 8. Work and order

| Ticket | Repo | What |
| -- | -- | -- |
| THE-2023 | caravanserai | Build and publish the three packages (section 1). Everything else waits on it. |
| THE-2024 | reliquary-tc | Mount the board host, the boards resource, the token check and the edge policy (sections 2 to 4). Runs the conformance suite against the Reliquary host. |
| THE-2025 | reliquary-tc | The board key store (section 5). |
| THE-2026 | reliquary-tc | Holds, decisions, the CLI and review pages (section 6). |
| THE-2027 | reliquary-tc | The vault ledger and anchoring (section 7). Also waits on THE-2025. |

THE-2024 to THE-2026 each depend only on THE-2023. THE-2025 lands before THE-2024 ships to users, so THE-2024 mounts the host with the board key store from the start and no hosted board ever keeps its seed in the host's default `<board>.key` file, which would have to be migrated.

## 9. Open questions

- Should a persona's `agent` be allowed to differ per board, for one person running the same persona on several boards? Not in this version: one persona, one agent id.
- Ledger anchoring writes to the vault the user works in. A user who does not want commits from the server can turn it off per vault; whether it should be off by default is left to THE-2027.
