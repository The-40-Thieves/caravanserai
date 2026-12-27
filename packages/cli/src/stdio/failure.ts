// What the bridge tells the client, and the log, when a call has no answer
// that can be passed on. Each message says what to do next.

type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** For every call that the board may have. An ack is the one write without a message_id, and is refused once another ack has gone further. */
const REPEAT =
  "If the call was a write, the board may have made it all the same. Repeat it just as it is, with the same message_id if it has one, and it is never made twice. If a repeated ack is refused, read the inbox again";

export class Failure extends Error {
  /** What went wrong, in words of the bridge's own: the log gets it and not the message, so nothing a server sent may be in it. */
  readonly summary: string;
  /** The `data` of the JSON-RPC error. */
  readonly data: Json;

  constructor(summary: string, advice: string, data: Json) {
    super(`${summary}. ${advice}`);
    this.summary = summary;
    this.data = data;
  }
}

/** No answer, or one that breaks off. */
export const noAnswer = (summary: string) => new Failure(summary, REPEAT, { error: "no_answer" });

/** A call that the bridge kept to itself. */
export const notSent = (why: string) => new Failure(`the call was not sent: ${why}`, "The board does not have it, so it can be made again later", { error: "not_sent" });

/** An answer that is not an MCP answer to the call. */
export const notAnAnswer = (status: number) =>
  new Failure("the server's answer is not an MCP answer to the call", `Check that the URL is a board's MCP URL. ${REPEAT}`, { error: "no_answer", status });

/** An answer with an HTTP status other than 2xx. `body` is its parsed body, and `remedy` says how to give the bridge another token. */
export function httpFailure(status: number, body: unknown, remedy: string): Failure {
  const error = isObject(body) ? body.error : undefined;
  if (status >= 300 && status < 400) {
    return new Failure(
      `the server answered with a redirect (HTTP ${status}), which is never followed, as that would give the token to another address`,
      "Ask whoever runs the board for its own MCP URL",
      { error: "redirect", status },
    );
  }
  if (status === 401) {
    return new Failure("the board refused the token (HTTP 401)", `It is wrong, expired or for another board. ${remedy}`, { error: "unauthenticated", status });
  }
  if (status === 409 && error === "moved" && isObject(body)) {
    const home = isObject(body.details) && typeof body.details.home === "string" ? body.details.home.slice(0, 1000) : undefined;
    return new Failure(
      "the board has moved (HTTP 409)",
      `The server names its new home, unsigned: ${home ?? "no address"}. The bridge does not follow it. Ask whoever runs the board for the new MCP URL, put it in the client's config and restart the client`,
      { error: "moved", status, home },
    );
  }
  if (status === 413) return new Failure("the message is too large for the server (HTTP 413)", "Send less in one call", { error: "too_large", status });
  if (status >= 500) return new Failure(`the board is unavailable (HTTP ${status})`, `Try again later. ${REPEAT}`, { error: "unavailable", status });
  const said = isObject(error) && typeof error.message === "string" ? `. The server said: ${error.message.slice(0, 500)}` : "";
  return new Failure(`the server refused the call (HTTP ${status})`, `Check that the URL is the board's MCP URL${said}`, { error: "refused", status });
}

/** The errors of a connection that was never made, so the board cannot have the call. */
const NOT_SENT = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ERR_PROXY_TUNNEL|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_\w+|CERT_\w+)$/;

/** What `e`, thrown while calling the server at `origin`, comes to. */
export function connectionFailure(e: unknown, origin: string): Failure {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  const reason = typeof code === "string" ? ` (${code})` : "";
  if (typeof code === "string" && NOT_SENT.test(code)) {
    return new Failure(`cannot connect to ${origin}${reason}`, "Nothing was sent. Check the URL, and that the board's server is running", { error: "unreachable" });
  }
  return noAnswer(`the connection to the board broke${reason}`);
}
