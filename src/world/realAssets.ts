import { abortable, assertLive } from '../core/abortable';
import type { RealTerrainDef } from '../maps/types';

export const ASSET_STALL_MS = 20_000;
const RETRY_DELAY_MS = 650;
export type AssetProgress = (done: number, total: number, detail: { file: string; attempt: number }) => void;

interface Prefix { parts: BlobPart[]; bytes: number; length: number; etag: string }
function identity(response: Response): boolean {
  const encoding = response.headers.get('content-encoding');
  return !encoding || encoding.toLowerCase() === 'identity';
}

class HttpError extends Error {
  constructor(file: string, readonly status: number) { super(`${file}: HTTP ${status}`); }
}

/** A map load has one accounting scope. Stream the actual requested files once;
 * don't prefetch a second copy (or keep 90 MB of compressed data in a global cache).
 * The number of requests is bounded by the consumers: at most three DEMs or three images at once. */
export class RealAssetLoad {
  private readonly received = new Map<string, number>();
  private estimate: number;
  private lastReport = -Infinity;
  private readonly pending = new Map<string, Promise<Blob>>();

  constructor(private readonly def: Pick<RealTerrainDef, 'base' | 'bytes'>, readonly signal?: AbortSignal, private readonly progress?: AssetProgress) {
    this.estimate = def.bytes ?? 0;
  }

  setEstimate(bytes?: number): void { if (bytes !== undefined) this.estimate = bytes; }

  read(file: string, reload = false): Promise<Blob> {
    if (this.signal?.aborted) return Promise.reject(this.signal.reason);
    const existing = this.pending.get(file);
    if (existing) return existing;
    const work = this.load(file, reload).finally(() => this.pending.delete(file));
    this.pending.set(file, work);
    return work;
  }

  private report(file: string, attempt: number, size: number, force = false): void {
    assertLive(this.signal);
    if (!this.progress) return;
    this.received.set(file, Math.max(this.received.get(file) ?? 0, size)); // retried bytes do not count twice
    const now = performance.now();
    if (!force && now - this.lastReport < 150) return;
    this.lastReport = now;
    const done = Array.from(this.received.values()).reduce((a, b) => a + b, 0);
    this.progress(done, Math.max(this.estimate, done), { file, attempt });
  }

  private async load(file: string, reload: boolean): Promise<Blob> {
    const url = new URL(this.def.base + file, document.baseURI).href;
    const retained: { prefix?: Prefix } = {};
    for (let attempt = 1; ; attempt++) {
      assertLive(this.signal);
      try {
        return await this.attempt(url, file, attempt, retained, reload);
      } catch (error) {
        assertLive(this.signal);
        const permanent = error instanceof HttpError && error.status < 500 && ![408, 429].includes(error.status);
        if (permanent || attempt >= 2) throw error;
        this.report(file, 2, 0, true);
        await abortable(new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS)), this.signal);
      }
    }
  }

  private async attempt(url: string, file: string, attempt: number, retained: { prefix?: Prefix }, reload: boolean): Promise<Blob> {
    const request = new AbortController();
    const stop = (): void => request.abort(this.signal?.reason);
    this.signal?.addEventListener('abort', stop, { once: true });
    let timer: ReturnType<typeof setTimeout>;
    const arm = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => request.abort(new Error(`${file}: no download progress for ${ASSET_STALL_MS / 1000}s`)), ASSET_STALL_MS);
    };
    arm();
    let reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>> | undefined;
    const work = async (): Promise<Blob> => {
      let prefix = retained.prefix;
      retained.prefix = undefined;
      if (!prefix?.bytes || prefix.bytes >= prefix.length) prefix = undefined;
      const response = await fetch(url, {
        signal: request.signal,
        ...(reload || attempt > 1 ? { cache: 'reload' as const } : {}),
        ...(prefix ? { headers: { Range: 'bytes=' + prefix.bytes + '-', 'If-Range': prefix.etag } } : {}),
      });
      assertLive(request.signal);
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new HttpError(file, response.status);
      }
      if (!response.body) throw new Error(`${file}: empty response`);
      const etag = response.headers.get('etag') ?? '';
      const declared = Number(response.headers.get('content-length'));
      const origin = new URL(document.baseURI).origin;
      const sameOrigin = new URL(url).origin === origin && (!response.url || new URL(response.url).origin === origin);
      if (response.status === 206) {
        // Never mix two representations. A stale If-Range normally receives a full 200.
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('content-range') ?? '');
        if (!prefix || !sameOrigin || !identity(response) || !range || etag !== prefix.etag ||
            Number(range[1]) !== prefix.bytes || Number(range[2]) !== prefix.length - 1 ||
            Number(range[3]) !== prefix.length || (declared > 0 && declared !== prefix.length - prefix.bytes)) {
          void response.body.cancel().catch(() => {});
          throw new Error(`${file}: invalid partial response`);
        }
      } else {
        prefix = undefined; // Changed or Range ignored: discard the prefix and read the full response.
        if (response.status === 200 && sameOrigin && identity(response) && Number.isSafeInteger(declared) && declared > 0 &&
            /^bytes$/i.test(response.headers.get('accept-ranges') ?? '') && /^"[^"]*"$/.test(etag)) {
          prefix = { parts: [], bytes: 0, length: declared, etag };
        }
      }
      if (prefix) retained.prefix = prefix;
      arm();
      reader = response.body.getReader();
      const parts: BlobPart[] = prefix?.parts ?? [];
      let size = prefix?.bytes ?? 0;
      for (;;) {
        const chunk = await reader.read();
        assertLive(request.signal);
        if (chunk.done) break;
        if (!chunk.value.byteLength) continue;
        arm();
        parts.push(chunk.value);
        size += chunk.value.byteLength;
        if (prefix) prefix.bytes = size;
        this.report(file, attempt, size);
      }
      // Content-Length refers to the wire, while fetch yields decoded bytes when HTTP encoding is used.
      const expected = prefix?.length ?? declared;
      if (!size || (identity(response) && expected > 0 && size !== expected)) {
        throw new Error(`${file}: incomplete response (${size} bytes)`);
      }
      this.report(file, attempt, size, true);
      return new Blob(parts, { type: response.headers.get('content-type') ?? '' });
    };
    try {
      return await abortable(work(), request.signal);
    } finally {
      clearTimeout(timer!);
      this.signal?.removeEventListener('abort', stop);
      if (request.signal.aborted) void reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}
