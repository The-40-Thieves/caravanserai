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
