import { abortable } from '../core/abortable';

// Optional artwork has procedural fallbacks. Unlike required map data we bound
// the *whole* wait, including browser decoders which don't support cancellation.
export const OPTIONAL_ASSET_MS = 20_000;

export async function optionalResponse(path: string, signal: AbortSignal): Promise<Response> {
  const response = await fetch(new URL(path, document.baseURI).href, { signal });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`${path}: HTTP ${response.status}`);
  }
  return response;
}

export async function withAssetDeadline<T>(
  path: string, work: (signal: AbortSignal) => Promise<T>, releaseLate?: (value: T) => void,
  timeoutMs = OPTIONAL_ASSET_MS,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`${path}: optional asset timed out`)), timeoutMs);
  try {
    return await abortable(work(controller.signal), controller.signal, releaseLate);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
