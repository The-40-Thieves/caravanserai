// A request whose body has come whole, for the check of its token that must
// not be older than the call it lets in. No Workers imports, so it runs (and
// is tested) anywhere.

/** The most bytes the MCP and A2A routes read of a body: the limit of the handlers behind them. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * `request` with its body in memory, once the body has ended. The handler
 * still answers for what is wrong with it: a body over the limit is held as
 * far as it was read, which is over the limit too, and one that broke off
 * breaks again when it is read. One declared over the limit is not read, here
 * or there.
 */
export async function withBody(request: Request): Promise<Request> {
  if (request.method !== "POST" || !request.body || Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return request;
  const reader = request.body.getReader();
  // Copied out of each chunk: workerd gives a chunk of one byte 4 KiB of
  // memory, so the chunks of a body sent in small pieces are not kept.
  let bytes = new Uint8Array(64 * 1024);
  let size = 0;
  try {
    while (size <= MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      // One byte over the limit is enough to tell.
      const taken = value.subarray(0, MAX_BODY_BYTES + 1 - size);
      if (size + taken.byteLength > bytes.byteLength) {
        const larger = new Uint8Array(Math.min(Math.max(2 * bytes.byteLength, size + taken.byteLength), MAX_BODY_BYTES + 1));
        larger.set(bytes.subarray(0, size));
        bytes = larger;
      }
      bytes.set(taken, size);
      size += taken.byteLength;
    }
  } catch (e) {
    const broken = new ReadableStream({ start: (controller) => controller.error(e) });
    return new Request(request, { method: "POST", body: broken, duplex: "half" } as RequestInit);
  }
  // Not awaited: the refusal of a large body does not wait for the sender.
  if (size > MAX_BODY_BYTES) reader.cancel().catch(() => {});
  return new Request(request, { method: "POST", body: bytes.subarray(0, size) });
}
