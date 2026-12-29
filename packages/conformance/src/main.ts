#!/usr/bin/env node
// The command caravanserai-conformance: see src/live/command.ts.

import { main } from "./live/command";

const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // The first one lets the run cancel its cards. A second one does not wait for that.
    if (interrupted.signal.aborted) process.exit(2);
    interrupted.abort();
  });
}

// The reader of a pipe may go. The run cancels its cards then, as nobody sees its report.
let isRead = true;
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", () => {
    isRead = false;
    interrupted.abort();
  });
}

const code = await main(process.argv.slice(2), process.env, {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  signal: interrupted.signal,
});

// Once all is written. A server may never answer the close of a wake stream,
// and Node would wait for that without end.
await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve) => stream.write("", resolve))));
process.exit(isRead ? code : 2);
