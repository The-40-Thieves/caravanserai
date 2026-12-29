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

process.exitCode = await main(process.argv.slice(2), process.env, {
  out: (text) => void process.stdout.write(text),
  err: (text) => void process.stderr.write(text),
  signal: interrupted.signal,
});
