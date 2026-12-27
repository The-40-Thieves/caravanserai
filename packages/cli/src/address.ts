// A board's public address, its home locator and its ticket (spec/v1.md
// sections 12.1 and 12.2). The first home record a board signs names its
// address for good, so an address is taken only as it is meant: nothing is
// guessed, and one that programs could read in two ways is refused.

import { CliError } from "./output";

/** A port from 1 to 65535. */
const PORT = /^\d{1,5}$/;

/** Whether `a` is a URL authority a home locator can have, as the core checks it (is_authority in crates/core/src/envelope.rs). */
function isAuthority(a: string): boolean {
  if (!/^[!-~]+$/.test(a) || /[/?#@]/.test(a)) return false;
  const m = /^(?:\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::(.*))?$/.exec(a);
  return m !== null && (m[1] === undefined || (PORT.test(m[1]) && Number(m[1]) >= 1 && Number(m[1]) <= 65535));
}

/**
 * The origin that `text` names, in the one form a URL has: a lower-case host,
 * no slash at the end and no port when it is 443. Throws with the reason for
 * anything a home locator cannot have, and for a host that a URL parser
 * changes in any other way (`https://1` is `https://0.0.0.1` to one).
 */
export function publicOrigin(text: string): string {
  if (!text.startsWith("https://")) throw new CliError("must start with https://");
  const authority = text.slice("https://".length).replace(/\/$/, "");
  if (!isAuthority(authority)) throw new CliError("must be https://<host> or https://<host>:<port>, with nothing after it");
  const meant = `https://${authority.toLowerCase().replace(/:443$/, "")}`;
  let origin: string | undefined;
  try {
    origin = new URL(text).origin;
  } catch {
    // Not a host any program can reach.
  }
  if (origin !== meant) throw new CliError("has a host that is not in its usual form");
  return origin;
}

/** The home locator of `board` at `origin`. */
export function locatorOf(origin: string, board: string): string {
  return `${origin}/boards/${board}`;
}

/** The origin of an https home locator of `board`, or undefined for any other. */
export function originOf(locator: string, board: string): string | undefined {
  const path = `/boards/${board}`;
  return locator.startsWith("https://") && locator.endsWith(path) ? locator.slice(0, -path.length) : undefined;
}

/** Whether `locator` is the home of `board` at `origin`, which is in the form of publicOrigin. A record made elsewhere can spell the same origin another way. */
export function isHomeAt(locator: string, board: string, origin: string): boolean {
  try {
    return publicOrigin(originOf(locator, board) ?? "") === origin;
  } catch {
    return false;
  }
}

/** The ticket of a board. `key` is its public key. */
export function ticketOf({ board, key, home }: { board: string; key: string; home: string }): string {
  return `caravanserai:1/${board}?key=${encodeURIComponent(key)}&home=${encodeURIComponent(home)}`;
}
