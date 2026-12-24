// The deployment's public origin. A board's home locator (section 12.2) and
// its token audience (RFC 8707) are built from it, so it is configured, not
// read from a request: whoever sends a request chooses its hostname. No
// Workers imports, so it runs (and is tested) anywhere.

/** The deployment's origin, or how to read it from the environment. */
export type OriginOption<Env> = string | ((env: Env) => string | undefined);

/** Where a request is served. `local`: no origin is configured, and this is the request's own. */
export interface ServedAt {
  origin: string;
  local: boolean;
}

/** Hostnames only this machine can be asked for. */
const LOCAL = new Set(["localhost", "127.0.0.1", "[::1]"]);

const HELP = "set boardWorker's `origin` option to this deployment's public origin, such as \"https://boards.example.com\"";

/** `value` as a bare origin, or a TypeError saying what is wrong with it. */
function bareOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`origin ${JSON.stringify(value)} is not a URL: ${HELP}`);
  }
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOCAL.has(url.hostname));
  if (!secure || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new TypeError(`origin ${JSON.stringify(value)} is not a bare https origin: ${HELP}`);
  }
  return url.origin;
}

/**
 * The origin to serve each request at. Throws at once when the option is
 * missing or malformed. A function may find nothing set, for local
 * development: then a request to this machine is served at its own origin,
 * and any other throws.
 */
export function originOf<Env>(option: OriginOption<Env>): (env: Env, url: URL) => ServedAt {
  if (!option) throw new TypeError(`boardWorker has no origin: ${HELP}`);
  if (typeof option === "string") {
    const origin = bareOrigin(option);
    return () => ({ origin, local: false });
  }
  return (env, url) => {
    const origin = option(env);
    if (origin) return { origin: bareOrigin(origin), local: false };
    if (LOCAL.has(url.hostname)) return { origin: url.origin, local: true };
    throw new Error(`no origin is configured, and ${url.hostname} is not this machine: ${HELP}`);
  };
}
