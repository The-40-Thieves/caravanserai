# A board with fixed tokens

A Worker with one throwaway board and four agents, each with a token that ends after 24 hours. It is there to run the [conformance command](../../packages/conformance/README.md) against a hosted board. For people who connect an app, use [`examples/sign-in`](../sign-in).

Use it only with tokens on your own computer and invented data. Everything written to the board stays until you delete the Worker.

You need a Cloudflare account and what the [Durable Object host](https://docs.the40thieves.dev/caravanserai/hosts/durable-object#requirements) needs. On Windows use Git Bash. Run the commands from the root of the clone unless one says otherwise.

## Make the board ID and the tokens

```bash
bun install
cargo build --locked -p caravanserai-core-wasm --target wasm32-unknown-unknown --release
bun packages/cli/src/main.ts init ../trial
mkdir ../trial-tokens
bun packages/cli/src/main.ts agent add cv-lead ../trial --cards none --expires-in 24h --token-file ../trial-tokens/lead.token
bun packages/cli/src/main.ts agent add cv-worker ../trial --cards none --expires-in 24h --token-file ../trial-tokens/worker.token
bun packages/cli/src/main.ts agent add cv-reviewer ../trial --cards none --expires-in 24h --token-file ../trial-tokens/reviewer.token
bun packages/cli/src/main.ts agent add cv-outsider ../trial --cards none --expires-in 24h --token-file ../trial-tokens/outsider.token
```

`init` prints the board ID. Ignore what the commands say about `serve`, a local address and a client. The folder `../trial` only makes tokens: its board has another key than the one on the Worker, so never serve it.

## Deploy

1. Put your address in `ORIGIN`, in lower case and with no slash at the end, and the board ID in `BOARD_ID`, in `examples/fixed-tokens/wrangler.jsonc`. The Cloudflare dashboard shows your subdomain under Workers & Pages. Do not commit this change.
2. Deploy, then give the Worker the list of hashes:

   ```bash
   cd examples/fixed-tokens
   bunx wrangler deploy
   bunx wrangler secret put TOKENS < ../../../trial/tokens.json
   cd ../..
   ```

Until the second command is through, every token gets 503. Use `bunx` as shown: it runs the wrangler that this repository pins, where `npx` on Windows does not find it.

## Run the test

Print the board's ticket. This also makes the board, so do it from the computer that runs the test: Cloudflare keeps a board near the first request for it.

```bash
bun -e 'import { ticketOf } from "./packages/cli/src/address"; const answer = await fetch(process.argv[1]); if (!answer.ok) throw new Error(`HTTP ${answer.status}`); console.log(ticketOf(await answer.json()))' "https://caravanserai-fixed-tokens.<your subdomain>.workers.dev/boards/<board ID>/home"
```

A 404 means that `ORIGIN` or `BOARD_ID` is not what the address says. Nothing was signed for a wrong address.

```bash
bun packages/conformance/src/main.ts --url https://caravanserai-fixed-tokens.<your subdomain>.workers.dev/boards/<board ID>/mcp --test-board <board ID> --ticket "<ticket>" --tokens ../trial-tokens --json > ../trial-report.json
echo $?
```

It takes a few minutes, 5 to 6 when each request takes 300 ms. After 10 minutes it ends itself, before all checks are done. Do not deploy meanwhile. Expect exit code 0 and, in the report, 12 passed, 0 failed and 15 not checked. In item 16 only `16.before-commit` may be open: anything else there means that the wake stream did not work.

If an item failed with "the board is unavailable", look at the Worker's errors and CPU time in the Cloudflare dashboard before you call it a fault of the board. The Free plan allows 10 ms of CPU for each request.

For another run after the tokens have ended, remove the four files in `../trial-tokens`, run the four `agent add` commands again, and then `secret put`.

## Delete it

Keep `../trial-report.json`. This deletes the board and all its receipts, and cannot be undone:

```bash
cd examples/fixed-tokens
bunx wrangler delete
cd ../..
```

Look in the dashboard: the Worker and its Durable Object namespace must both be gone. Then delete `../trial` and `../trial-tokens`, and undo your change to `wrangler.jsonc`.
