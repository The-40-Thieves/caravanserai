// One POST to the board, and what its answer holds.
//
// node:http and not fetch: fetch sends a loopback request, token included, to
// the proxy that the environment names, and it has to be told not to follow a
// redirect. Each request gets a connection of its own. A board can close one
// that is kept open just as a call goes out on it, and then nobody knows
// whether the board has the call.

import { Agent as HttpAgent, type IncomingMessage, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isLoopback } from "./target.ts";

/** The most characters read of an answer, far more than any answer of a board. */
const MAX_ANSWER = 32 * 1024 * 1024;

/** With no proxy to use: newer versions of Node give the environment's to an agent that says nothing about it. */
const direct = { http: new HttpAgent({ keepAlive: false, proxyEnv: {} }), https: new HttpsAgent({ keepAlive: false, proxyEnv: {} }) };
/**
 * An https call to another machine may use a proxy, which sees only the host
 * name, as the daemon's may. Until the proxy has opened its tunnel, the
 * request does not know the connection, and would leave it open when `signal`
 * ends the call. So the agent closes it.
 */
function proxied(signal: AbortSignal): HttpsAgent {
  const agent = new HttpsAgent({ keepAlive: false, proxyEnv: process.env });
  const connect = agent.createConnection;
  agent.createConnection = function (...given) {
    const connection = connect.apply(this, given);
    signal.addEventListener("abort", () => connection?.destroy(), { once: true });
    return connection;
  };
  return agent;
}

/** Post `body`. Resolves with the answer as soon as its headers are there. `signal` ends the call at any time, also while the answer is read. */
export function post(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const bytes = Buffer.from(body);
    const options = { method: "POST", headers: { ...headers, "content-length": String(bytes.byteLength) }, signal };
    const call =
      url.protocol === "https:"
        ? httpsRequest(url, { ...options, agent: isLoopback(url) ? direct.https : proxied(signal) }, resolve)
        : httpRequest(url, { ...options, agent: direct.http }, resolve);
    call.on("error", reject);
    // Nor does the request say anything of the signal until then.
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    call.end(bytes);
  });
}

/** The text of an answer, piece by piece. `alive` is called for each. Throws when there is too much. */
async function* pieces(answer: IncomingMessage, alive: () => void): AsyncGenerator<string> {
  answer.setEncoding("utf8");
  let size = 0;
  for await (const piece of answer as AsyncIterable<string>) {
    alive();
    size += piece.length;
    if (size > MAX_ANSWER) throw new Error("the answer is too large");
    yield piece;
  }
}

/** The whole text of an answer. */
export async function textOf(answer: IncomingMessage, alive: () => void): Promise<string> {
  let text = "";
  for await (const piece of pieces(answer, alive)) text += piece;
  return text;
}

/** The data of each event in a text/event-stream answer. One that the stream ends in the middle of does not count. */
export async function* eventsOf(answer: IncomingMessage, alive: () => void): AsyncGenerator<string> {
  let text = "";
  let data: string[] = [];
  /** Whether the last piece ended with a CR. */
  let cr = false;
  for await (const piece of pieces(answer, alive)) {
    // A line ends with CRLF, LF or CR. A CR ends it at once, as the server may
    // send nothing more, so an LF that comes next belongs to that line end.
    text += cr && piece.startsWith("\n") ? piece.slice(1) : piece;
    cr = piece.endsWith("\r");
    if (!/[\r\n]/.test(piece)) continue;
    const found = text.split(/\r\n|\n|\r/);
    text = found.pop()!;
    for (const line of found) {
      if (line === "") {
        const event = data.join("\n");
        data = [];
        if (event !== "") yield event;
      } else if (/^data(:|$)/.test(line)) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }
  }
}
