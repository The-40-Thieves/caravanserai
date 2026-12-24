// The limits the Workers platform sets on a moved board's export; exportSize
// in @caravanserai/core/export-size measures it. No Workers imports, so it
// runs (and is tested) anywhere.

/** The most one Workers RPC answer may hold, serialized: a Cloudflare platform limit. */
export const RPC_MAX_BYTES = 32 * 1024 * 1024;

/** Kept free in the answer for the home record, the sealed seed and RPC's own framing. */
const RPC_MARGIN_BYTES = 1024 * 1024;

/**
 * The default limit. Memory is what bounds it: an isolate has 128 MB, shared
 * by every object in it. Measured with the release core on exports of about
 * 8 MiB, making one took up to 6 times its size in wasm memory and loading it
 * up to 9 times, most for payloads of many small values or of long text that
 * is not ASCII; other payloads may take more. JavaScript holds two or three
 * copies more on either side.
 */
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;

/** The `maxExportBytes` option, checked, or its default. */
export function checkMaxExport(max: number | undefined): number {
  if (max === undefined) return MAX_EXPORT_BYTES;
  if (!Number.isSafeInteger(max) || max < 1 || max > RPC_MAX_BYTES - RPC_MARGIN_BYTES) {
    throw new RangeError(`maxExportBytes must be a whole number from 1 to ${RPC_MAX_BYTES - RPC_MARGIN_BYTES}: one RPC answer carries at most ${RPC_MAX_BYTES}`);
  }
  return max;
}
