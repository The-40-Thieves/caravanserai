# @caravanserai/core

The TypeScript side of the board core: the wasm loader, the board shell, the Bun host and the transports both hosts share.

| Import | What it is |
| --- | --- |
| `@caravanserai/core` | The wasm loader and its JSON ABI. |
| `@caravanserai/core/board` | The board shell over any synchronous SQLite store. |
| `@caravanserai/core/host` | `BoardHost`, the Bun host: many boards, one SQLite file each. |
| `@caravanserai/core/mcp` | The MCP endpoint (the eight tools) for the Bun host. |
| `@caravanserai/core/home` | `GET /boards/{board}/home`, the tokenless home record route. |
| `@caravanserai/core/wake` | The partyline wake stream for the Bun host. |
| `@caravanserai/core/hub` | The partyline v1 hub, shared by the Bun and Durable Object hosts. |

## Wake events

Spec section 9.3. An agent subscribes to its own wake events at:

```
GET /boards/{board}/partyline/wake/{agent}?v=1[&cursor={epoch}.{seq}]
```

This is a [partyline](https://github.com/sagikazarmark/partyline) v1 WebSocket in log mode, with one channel per recipient agent. The per-machine daemon reads it with `partyline-client`, the same way on both hosts.

- **Token.** The token is the one the board's tools take. It goes in the `Authorization` header, or in `?token=` for clients that cannot set headers. The handler never logs it, but proxies and access logs may record query strings, so prefer the header where the client can set one.
- **Storage.** Each event is stored in the board's own SQLite, in the same transaction as the write that produced it. It is sent once that write has committed. A refused write sends nothing.
- **Retention.** Each append trims the channel to its last 1,000 events and drops events older than 24 hours; whichever limit is reached first wins. Trimming happens only on append, so an idle channel can hold older events until its next one. A reconnect replays the missed events still kept, or gets `reset` when some are gone.
- **Heartbeat.** The text `ping` is answered with `pong`.
- **Refusals.** A refused stream is accepted, then closed: 4400 for a malformed request, 4401 for a missing or refused token, 4403 for another agent's channel, an unknown board or a moved board, 4426 for another protocol version, and 1011 when the token check or the board fails. The checks run in the Durable Object host's order.
- **Moves.** Moving a board closes its open wake sockets with 4403.

One `Bun.serve` serves MCP, the home route and the wake stream:

```ts
const wake = wakeHandler({ host, authenticate });
const home = homeHandler(host);
const mcp = mcpHandler({ host, authenticate });
Bun.serve({
  websocket: wake.websocket,
  async fetch(req, server) {
    const r = await wake.fetch(req, server);
    if (r !== undefined) return r ?? undefined; // null: upgraded
    return (await home(req)) ?? mcp(req);
  },
});
```

`wakeHandler`'s `authenticate` is also given the board, so a deployment can check a token against that board's resource.

## Tests

`test/wake.test.ts` drives the wake stream on a real `Bun.serve` and needs the release wasm build. `test/hub.test.ts` checks the hub's protocol rules on `bun:sqlite`.
