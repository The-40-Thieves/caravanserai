// How much of the store one stranger can use up. An account on the Workers Free
// plan has 1,000 writes and 1,000 deletes a day in KV, and 1 GB of room.

/** The most an app may say of itself when it registers, in bytes. */
export const REGISTRATION_BYTES = 8 * 1024;

/** Whether what an app says of itself is short enough to keep. */
export const fits = (metadata: unknown) => new TextEncoder().encode(JSON.stringify(metadata)).length <= REGISTRATION_BYTES;

/**
 * Whom the limit on requests counts as one: an IPv4 address, or the first 64
 * bits of an IPv6 address, as one home line or server has all the rest.
 */
export function networkOf(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const groups = head.split(":").filter(Boolean);
  if (tail !== undefined) {
    const last = tail.split(":").filter(Boolean);
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(":")}::/64`;
}
