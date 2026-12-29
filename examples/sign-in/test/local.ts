// What the tests in local workerd share: one call to a board, and the end of
// a `wrangler dev` that ran in a folder of its own.

import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";

/** Stop wrangler, if it ever started, and remove the folder. */
export async function stop(child: ChildProcess | undefined, folder: string | undefined): Promise<void> {
  if (child && child.exitCode === null) {
    const gone = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await gone;
  }
  // workerd holds its files a moment longer than wrangler lives.
  for (let tries = 40; folder; tries--) {
    try {
      return rmSync(folder, { recursive: true, force: true });
    } catch (e) {
      if (tries === 0) throw e;
      await Bun.sleep(250);
    }
  }
}

/** What the board at `origin` answers to a call with `headers`: the status, and the agent the caller is on the board. */
export async function whoami(origin: string, board: string, headers: Record<string, string>): Promise<[number, string?]> {
  const response = await fetch(`${origin}/boards/${board}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: { board } } }),
  });
  if (response.status !== 200) return [response.status];
  // One JSON answer, as an event of its own.
  const { result } = JSON.parse(/^data: (.*)$/m.exec(await response.text())![1]!) as { result: { structuredContent: { agent: string } } };
  return [200, result.structuredContent.agent];
}
