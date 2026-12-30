# What goes into version 1

Status: **accepted** 2026-12-27.

[`spec/v1.md`](../spec/v1.md) is a draft that is merged but not frozen. This note places the open work on the protocol, the tools, the hosts, the daemon and the releases in one of four groups, so it is clear what the freeze waits for and what it does not. Section 5 lists what has no decision yet, and what is not placed.

| Group | Meaning |
| -- | -- |
| Before the freeze | It changes the wire, a tool or a rule of the spec, or it is needed to show that version 1 works as written. |
| Additive later | Version 1 allows it without a new `v` ([section 15.2](../spec/v1.md#152-open)), or it is a feature of one host or of the daemon. It can ship before or after the freeze, and the freeze does not wait for it. |
| Version 2 | It changes something version 1 closes ([section 15.1](../spec/v1.md#151-closed)). |
| Not planned | Decided against. A new reason can reopen it. |

## 1. Before the freeze

| Work | Issue | Why |
| -- | -- | -- |
| The rule for what may change within version 1, and co-signatures moved to a [draft of their own](../spec/drafts/co-signatures.md) | [#65](https://github.com/The-40-Thieves/caravanserai/issues/65) | A reader has to know what it may meet. Nothing makes or checks a co-signature, so freezing the format would freeze a guess. Done in the spec. |
| A clear refusal when a home reached over iroh does not have a read tool | [#65](https://github.com/The-40-Thieves/caravanserai/issues/65) | New read tools are the main way version 1 grows, and a caller has to hear that the home lacks one, not that it should try again. Done. |
| Smaller tool schemas, and a `send` schema with only what agents may send | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | Every session pays for the schemas, and clients see them as part of the contract. Done. |
| `details.retry` on every refusal: repeat the same call, change it, or give up | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | Members of `details` stay open, but clients will build on these three classes, so they have to be right first. Done. |
| `whoami`: the caller's own agent ID, board and policy edges | [#63](https://github.com/The-40-Thieves/caravanserai/issues/63) | An agent now learns what it may do only by trying. It shows the caller's own edges and no one else's. Done. |
| A tool that lists cards by role and state, in pages | [#63](https://github.com/The-40-Thieves/caravanserai/issues/63), [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | `ready` shows at most 200 cards and only ready ones. Done. |
| A server name for each board on one Worker | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | Two boards on one Worker can announce two names. In most clients the key in the user's own config goes in front of the tool names, so the guide also tells users to give two boards two keys. Done. |
| A sentence in the spec on when a revoked token stops working | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | Hosts must agree on it before they offer revocation. Done in the spec (section 14). |
| OAuth discovery that hosted clients can follow, and an example Worker that signs people in | [#61](https://github.com/The-40-Thieves/caravanserai/issues/61) | The trial with hosted clients needs it. The example, [`examples/sign-in`](../examples/sign-in), uses GitHub, asks for no permissions and admits only the user IDs on a fixed list; an empty list admits nobody. For companies the [guide](../docs/sign-in.mdx) names Cloudflare Access. Done. |
| A trial with hosted clients on a public test board | [#61](https://github.com/The-40-Thieves/caravanserai/issues/61), [#65](https://github.com/The-40-Thieves/caravanserai/issues/65) | It can still change a tool or how a token names its board. |
| The first 0.x releases | [#57](https://github.com/The-40-Thieves/caravanserai/issues/57), [#66](https://github.com/The-40-Thieves/caravanserai/issues/66) | Version 1 should be used before it is frozen. The Worker package follows the first release. |
| Checks on Windows and macOS that can block a merge | [#67](https://github.com/The-40-Thieves/caravanserai/issues/67) | The first releases include builds for both systems. Today a failure there is only reported. |
| Signed test vectors that the Rust and TypeScript code both check | [#65](https://github.com/The-40-Thieves/caravanserai/issues/65) | Another implementation needs more to test against than canonical bytes. Done. |
| A conformance command that runs against someone else's server | [#65](https://github.com/The-40-Thieves/caravanserai/issues/65) | The suite needs hooks inside the host, so it cannot test another implementation. The command needs only an address, a board and tokens, and says what it could not check. Done. The run against a hosted board is still to do; one that this project hosts itself counts. |

The last step is a review of the exact commit to be frozen. No outside audit is planned ([threat model](0002-threat-model.md), F-01).

## 2. Additive later

| Work | Issue | Why |
| -- | -- | -- |
| `inbox` that waits for a delivery | [#62](https://github.com/The-40-Thieves/caravanserai/issues/62) | New optional arguments. The page keeps its shape. Done in the spec (section 11). A home may still answer at once. Both hosts hold the call. |
| MCP notifications or MCP Events to a running session | [#62](https://github.com/The-40-Thieves/caravanserai/issues/62) | A matter of the MCP transport, not of the protocol. |
| Replacing tokens and policy on a running host, tokens with an expiry in the static list, and a revocation list for JWTs | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | Host features. Only the rule above belongs in the spec. Both hosts have all of them. The Durable Object host reads the lists at each request and the policy again while it runs. |
| A command line to set up and serve a board, and a stdio bridge | [#58](https://github.com/The-40-Thieves/caravanserai/issues/58) | It uses the hosts as they are. |
| Inbound A2A, where an A2A client sends work to a board | [#66](https://github.com/The-40-Thieves/caravanserai/issues/66) | A host feature that ends in ordinary envelopes. It waits for a named client that needs it. |
| `command` wake for agents whose board has an `iroh:` home | [#66](https://github.com/The-40-Thieves/caravanserai/issues/66) | A daemon feature. It can use the local proxy that ACP sessions already have. |
| The 2026-07-28 revision of MCP on the Bun host and the daemon | | It changes how a client talks to a host, not what the tools do. Both answer with an older revision today. |
| More hosts: Rivet, PocketBase and Convex | [backends](../docs/backends.mdx) | Each would run the same core. None is designed. |
| Boards hosted inside Reliquary-TC | [design 0004](0004-reliquary-adapters.md) | A host in another repository, built on the published packages. |
| An MCP Registry entry, a Claude Code plugin, a Glama listing and an `.mcpb` bundle | [#59](https://github.com/The-40-Thieves/caravanserai/issues/59) | They help people find and set up what is already released. |
| A Homebrew formula, signed binaries and a Linux arm64 build of the daemon | [#57](https://github.com/The-40-Thieves/caravanserai/issues/57) | They change how the daemon is installed, not what it does. |
| Co-signatures | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | Kept outside the receipt chain, so they need no new `v` of the envelope. The format is an open draft. Until it is built, a home can leave out its newest receipts and nothing detects that. |

## 3. Version 2

| Work | Issue | Why |
| -- | -- | -- |
| Changing a board key | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | It needs a new kind of envelope and changes how a chain is verified. In version 1 a lost or exposed key means a new board. |
| Envelopes signed by agents | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | A new envelope member. Binding tokens to a key waits for the same work. |
| Free-form metadata on a card (`card.annotate`) | [design 0005](0005-agent-graph-metadata.md) | A new kind and a new card member. |

## 4. Not planned

| Idea | Issue | Why |
| -- | -- | -- |
| Renaming the tools with a prefix | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | The clients we checked put a prefix for the server in front themselves, in most of them the key from the user's own config. |
| Making `board` optional | [#63](https://github.com/The-40-Thieves/caravanserai/issues/63) | Naming the board in every call catches a call sent to the wrong one. |
| A mark on payloads that says they are untrusted | [#68](https://github.com/The-40-Thieves/caravanserai/issues/68) | Every payload is. The server instructions and the tool descriptions say so, and a mark would not make a model obey. |
| Presence: who is online or was last seen | [#63](https://github.com/The-40-Thieves/caravanserai/issues/63) | A board sees calls, not agents. An agent that is quiet may be working. |
| A Node host | [#66](https://github.com/The-40-Thieves/caravanserai/issues/66) | The Bun and Durable Object hosts cover running a board. Any MCP client can use one, Node programs included. |
| `a2a` and `webhook` wakes for agents whose board has an `iroh:` home | [#66](https://github.com/The-40-Thieves/caravanserai/issues/66) | The woken program runs elsewhere and has no way to reach the board. |
| Leaving receipts out of `inbox` | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | The receipt is what lets a reader check a delivery. |
| Naming the holder in a `not_holder` refusal | [#64](https://github.com/The-40-Thieves/caravanserai/issues/64) | `get_card` shows the holder to those who may see the card. |
| Invites | | An invite would be the first route that gives out a credential without a token. |
| A container image of the daemon | [#57](https://github.com/The-40-Thieves/caravanserai/issues/57) | The daemon starts programs on the machine it runs on, and a stock image has none of them. |

## 5. Not decided or not placed

Federation on the Durable Object host and the A2A binding over federation ([#66](https://github.com/The-40-Thieves/caravanserai/issues/66)) have no decision yet. The first is a host feature. Whether the second needs new frames, and so a new `v`, is open. The freeze waits for neither.

Three issues are not placed. [#69](https://github.com/The-40-Thieves/caravanserai/issues/69) is about examples in the docs. [#70](https://github.com/The-40-Thieves/caravanserai/issues/70) and [#71](https://github.com/The-40-Thieves/caravanserai/issues/71) collect ideas; one that becomes work on version 1 gets a row here.
