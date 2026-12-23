// The stored-file view lives in @endpaper/edi; this turns its paging errors into API errors.
import type { InspectorView } from "@endpaper/admin";
import { inspectX12 as inspect, type InspectorPageOptions } from "@endpaper/edi";
import { AppError } from "../errors.ts";

export function inspectX12(bytes: Uint8Array, options: InspectorPageOptions = {}): InspectorView {
  try {
    return inspect(bytes, options);
  } catch (error) {
    if (error instanceof RangeError && error.message.startsWith("offset ")) throw new AppError(400, "bad_offset", error.message);
    if (error instanceof RangeError && error.message.startsWith("limit ")) throw new AppError(400, "bad_limit", error.message);
    throw error;
  }
}
