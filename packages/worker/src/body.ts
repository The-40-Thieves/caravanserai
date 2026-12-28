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
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size <= MAX_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
  } catch (e) {
    const broken = new ReadableStream({ start: (controller) => controller.error(e) });
    return new Request(request, { body: broken, duplex: "half" } as RequestInit);
  }
  // Not awaited: the refusal of a large body does not wait for the sender.
  if (size > MAX_BODY_BYTES) reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new Request(request, { body: bytes });
}
