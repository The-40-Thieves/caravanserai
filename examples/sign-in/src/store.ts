// Workers KV, where the OAuth library keeps the sign-ins.

/** The longest key KV takes, in bytes. */
const KEY_BYTES = 512;

/**
 * The store as the OAuth library gets it. Strangers choose some of the keys the
 * library asks for: one too long for KV is one that nobody wrote, not a failure.
 * And it deletes its copy of an app's document when that has moved. No copy is
 * kept here, so that would only use up the day's deletes.
 */
export const storeOf = (kv: KVNamespace): KVNamespace =>
  new Proxy(kv, {
    get(target, name) {
      if (name === "get") return async (key: string, options: KVNamespaceGetOptions<"json">) => (new TextEncoder().encode(key).length > KEY_BYTES ? null : target.get(key, options));
      if (name === "delete") return async (key: string) => (key.startsWith("cimd:") ? undefined : target.delete(key));
      const member = Reflect.get(target, name) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });

/** KV takes one write per second for each key. How long to wait before each new try, in milliseconds. */
const PAUSES = [1000, 2000];

/** The code was used, or the sign-in ended, while a token was made from it. The same request again can only be refused. */
export class SignInOver extends Error {}

/**
 * The store for one request for a token. The library marks the app's code as
 * used in the grant, and only then writes the token. Were KV to fail in
 * between, the code would be gone and the app would have nothing. So the grant
 * waits here until the token is written: after a failure the app can try again
 * with what it has. The token is taken out again, as nobody was told of it.
 *
 * An app that is quick to use its code has its grant written twice in a second,
 * so KV may refuse the second write, and it is tried again after a pause. Before
 * each try the grant must still be as this request read it. Otherwise the code
 * was used or the sign-in ended meanwhile, and writing would undo that. Only an
 * app that renews may try again then: its older refresh token still counts.
 */
export function tokenStoreOf(kv: KVNamespace): { store: KVNamespace; finish: () => Promise<void> } {
  /** Each grant as it is in the store, as far as this request knows. */
  const known = new Map<string, string>();
  const waiting = new Map<string, { value: string; options?: KVNamespacePutOptions }>();
  const read = async (key: string) => JSON.stringify(await kv.get(key, { type: "json" }));

  async function write(key: string, value: string, options?: KVNamespacePutOptions): Promise<void> {
    for (let tries = 0; ; tries++) {
      const before = known.get(key);
      const now = await read(key);
      if (now !== before) {
        const withCode = before !== undefined && (JSON.parse(before) as { authCodeWrappedKey?: string } | null)?.authCodeWrappedKey !== undefined;
        throw new (now === "null" || withCode ? SignInOver : Error)("the grant changed while a token was made from it");
      }
      try {
        await kv.put(key, value, options);
        return void known.set(key, value);
      } catch (error) {
        const pause = PAUSES[tries];
        if (pause === undefined || !String(error).includes("429 Too Many Requests")) throw error;
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }
  const finish = async () => {
    for (const [key, { value, options }] of waiting) {
      waiting.delete(key);
      await write(key, value, options);
    }
  };
  const store = new Proxy(kv, {
    get(target, name) {
      if (name === "get") {
        return async (key: string, options: KVNamespaceGetOptions<"json">) => {
          const value = await target.get(key, options);
          if (key.startsWith("grant:")) known.set(key, JSON.stringify(value));
          return value;
        };
      }
      if (name === "put") {
        return async (key: string, value: string, options?: KVNamespacePutOptions) => {
          if (key.startsWith("grant:")) return void waiting.set(key, { value, ...(options && { options }) });
          await target.put(key, value, options);
          if (!key.startsWith("token:")) return;
          try {
            await finish();
          } catch (error) {
            // If this fails too, the token ends within the hour by itself.
            await target.delete(key).catch(() => {});
            throw error;
          }
        };
      }
      const member = Reflect.get(target, name) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { store, finish };
}
