// How much of the store one stranger can use up. An account on the Workers Free
// plan has 1,000 writes and 1,000 deletes a day in KV, and 1 GB of room.

/** The most an app may say of itself when it registers, in bytes. */
export const REGISTRATION_BYTES = 8 * 1024;

/** Whether what an app says of itself is short enough to keep. */
export const fits = (metadata: unknown) => new TextEncoder().encode(JSON.stringify(metadata)).length <= REGISTRATION_BYTES;

/**
 * Whom the limit on requests counts as one: an IPv4 address, or the first 64
 * bits of an IPv6 address, as one home line or server has all the rest. An IPv4
 * address written as an IPv6 one (`::ffff:192.0.2.7`) counts as itself.
 */
export function networkOf(address: string): string {
  if (!address.includes(":")) return address;
  const end = address.lastIndexOf(":") + 1;
  const [a = 0, b = 0, c = 0, d] = address.slice(end).split(".").map(Number);
  const hex = d === undefined ? address : `${address.slice(0, end)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  const [head = "", tail] = hex.split("::");
  const groups = head.split(":").filter(Boolean);
  if (tail !== undefined) {
    const last = tail.split(":").filter(Boolean);
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  const parts = groups.map((group) => Number.parseInt(group, 16));
  if (parts.length === 8 && parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
    return parts.slice(6).flatMap((part) => [part >> 8, part & 0xff]).join(".");
  }
  return `${parts.slice(0, 4).map((part) => part.toString(16)).join(":")}::/64`;
}
