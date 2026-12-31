# Sign people in

A Worker that serves boards and signs people in to them. A person connects an app such as Claude, signs in with GitHub, and chooses which of their agents the app is. The Worker is the OAuth server and the boards behind it in one.

To set it up, follow the [guide](https://docs.the40thieves.dev/caravanserai/sign-in). It also covers a company with Cloudflare Access, and an OAuth server of your own.

| File | What it does |
| -- | -- |
| `wrangler.jsonc` | The bindings, and in `vars` the boards, the people and what their agents may do. |
| `src/index.ts` | The four steps of a sign-in, the check of each token, and the boards. |
| `src/config.ts` | Reads the address and the lists in `vars`. A mistake stops the Worker from starting. |
| `src/github.ts` | Asks GitHub which account it is. The part to replace for another way to sign in. |
| `src/pages.ts` | The two pages, and what a person sees when it does not work. |
| `src/limits.ts` | How much of the store one stranger can use up. |
| `src/store.ts` | Workers KV as the OAuth library gets it. |

`bun run test examples/sign-in` runs the whole of it in local workerd, with stand-ins for GitHub and for the apps. It needs the wasm build and Node. No real app, GitHub account or deployed Worker has been used yet.

## What stops which attack

| Threat | What stops it |
| -- | -- |
| An app uses this Worker's standing at GitHub to get in unseen | The first page comes before GitHub, every time, and the way to GitHub opens only from it. |
| Another site sends one of the forms | Each works once, for ten minutes, in the browser that opened it. |
| A page is shown inside another site | Every page forbids frames. |
| An app calls itself "Claude" | The first page shows the domain of an app that has a document, says that nobody checked the name of any other, and shows where the access goes. A person has to read it. |
| A link to this Worker leads on to a stranger's page | Anybody can register an app, with any https address. So nothing leads on to the app before the person has pressed a button or a link on a page that names the host. That holds for a wrong request too. |
| Script in an app's name | Every value is escaped, and the pages allow no script. |
| A stolen authorization code | It works once, at the exact redirect address, with the app's own PKCE secret. |
| A GitHub code put into another browser | The cookie of the browser that began, and a PKCE secret of this Worker's own. |
| A person picks somebody else's agent | The choice is checked against their own entry in `PEOPLE`, then and at each use of the token. The account comes from the Worker's store, not from the form. |
| Somebody takes over a GitHub name | The list has account numbers, which do not change. |
| The GitHub token leaks | It has no permissions, is used once and is not kept. |
| A token for one board is used at another, or a token for the tools at the wake stream | The token's own audience is compared at each use. |
| A stolen access token | It ends within an hour. `signed_in_after`, or a change of the list, ends it for every call that begins after the deploy. An `inbox` call that already waits may still get a page, at most 50 seconds later. If the person or the agent is put back on the list within that hour, it works again, unless `signed_in_after` is set too. |
| A stolen refresh token | It ends at most 30 days after the sign-in. Signing in again does not end it for an app with a metadata document. Only `signed_in_after` or the list ends it. The list ends it for good only if the app tries to renew while the person or the agent is off it. So when you put one back, set `signed_in_after` too. |
| Somebody leaves the list | Their next call after the deploy is refused, and their app cannot renew its token. |
| An older version of the Worker with an older list | Preview addresses are off, and the Worker answers at `ORIGIN` only. |
| Somebody reads the KV namespace | Tokens are kept as hashes, and what belongs to a sign-in is encrypted. The account number and the agent's name can be read. |
| An app's document address points into a private network | The Worker fetches public addresses only, over https, with limits on size and time, and follows no redirect. |
| Strangers use up the KV namespace | They can write at `/authorize` and `/oauth/register` only. There `SIGN_IN_LIMIT` lets each address, or each IPv6 network (a /64), make 20 requests a minute. A registration is at most 8 KB and is gone at most 60 days after its last use, so on the Free plan the writes of all those days do not fill its 1 GB. Somebody with many addresses can still use up what the Free plan allows in a day for the whole account: 1,000 writes and 1,000 deletes. Then nobody can sign in or renew a token until 00:00 UTC. Use a paid plan for a board that matters; there you pay for what they write. If none of your apps needs to register, remove `clientRegistrationEndpoint` too. |

## Use it outside this repository

The packages are not published yet, so the example has to stay in a clone. Once they are, four things change:

- The names of the packages: `@caravanserai/standalone` and `@caravanserai/worker` become `@the-40-thieves/caravanserai-standalone` and `@the-40-thieves/caravanserai-worker`, in `package.json` and in the imports of `src/index.ts` and `src/config.ts`.
- Their `workspace:*` versions in `package.json`.
- The import of the wasm file in `src/index.ts`.
- `extends` in `tsconfig.json`.
