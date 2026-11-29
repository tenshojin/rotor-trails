import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSET_STALL_MS, RealAssetLoad } from '../src/world/realAssets';
import type { RealTerrainDef } from '../src/maps/types';

const def = { base: 'real/', bytes: 120 } as RealTerrainDef;
const setup = () => vi.stubGlobal('document', { baseURI: 'https://example.test/' });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('地图下载断流与恢复', () => {
  it('同一文件的并行消费者共用传输，不预先下载与该阶段无关的文件', async () => {
    setup();
    const f = vi.fn(async () => new Response(Uint8Array.of(1, 2)));
    vi.stubGlobal('fetch', f);
    const progress = vi.fn();
    const scope = new RealAssetLoad(def, undefined, progress);
    const [a, b] = await Promise.all([scope.read('core.webp'), scope.read('core.webp')]);
    expect(a).toBe(b);
    expect(f).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenLastCalledWith(2, 120, { file: 'core.webp', attempt: 1 });
  });

  it('只重试断流文件，慢但持续有字节的文件可以超过超时时间，并且重复字节不计两次', async () => {
    setup(); vi.useFakeTimers();
    let canceled = false;
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const stalled = new ReadableStream<Uint8Array>({
      start(s) { s.enqueue(Uint8Array.of(1,2)); },
      cancel() { canceled = true; },
    });
    const slow = new ReadableStream<Uint8Array>({ start(s) { c = s; } });
    const f = vi.fn().mockResolvedValueOnce(new Response(stalled)).mockResolvedValueOnce(new Response(slow));
    vi.stubGlobal('fetch', f);
    const progress = vi.fn();
    const pending = new RealAssetLoad(def, undefined, progress).read('mid.webp');
    await vi.advanceTimersByTimeAsync(ASSET_STALL_MS + 1000);
    expect(canceled).toBe(true); expect(f).toHaveBeenCalledTimes(2);
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(ASSET_STALL_MS - 2000);
      c.enqueue(Uint8Array.of(i));
      await vi.advanceTimersByTimeAsync(0);
    }
    c.close();
    expect(Array.from(new Uint8Array(await (await pending).arrayBuffer()))).toEqual([1,2,3]);
    expect(progress).toHaveBeenLastCalledWith(3, 120, { file: 'mid.webp', attempt: 2 });
  });

  it('首包不回来，两次等待都有上限，即使加载器不理会 AbortSignal', async () => {
    setup(); vi.useFakeTimers();
    const f = vi.fn(() => new Promise(() => {})); vi.stubGlobal('fetch', f);
    const check = expect(new RealAssetLoad(def).read('core.dem')).rejects.toThrow('core.dem: no download progress');
    await vi.advanceTimersByTimeAsync(ASSET_STALL_MS * 2 + 1000);
    await check; expect(f).toHaveBeenCalledTimes(2);
  });

  it('取消后立即退出、不再重试、不上报迟到正文', async () => {
    setup(); vi.useFakeTimers();
    const ctrl = new AbortController();
    let finish!: (r: Response) => void;
    const f = vi.fn(() => new Promise<Response>((r) => { finish = r; })); vi.stubGlobal('fetch', f);
    const progress = vi.fn();
    const check = expect(new RealAssetLoad(def, ctrl.signal, progress).read('trees.dat')).rejects.toMatchObject({ name: 'AbortError' });
    ctrl.abort(); await check;
    finish(new Response('late')); await vi.advanceTimersByTimeAsync(ASSET_STALL_MS * 3);
    expect(f).toHaveBeenCalledTimes(1); expect(progress).not.toHaveBeenCalled();
  });

  it('404 不重复下载错误页；响应早退时不交付缺字节的地形', async () => {
    setup(); vi.useFakeTimers();
    const f = vi.fn().mockResolvedValueOnce(new Response('absent', { status: 404 }));
    vi.stubGlobal('fetch', f);
    const scope = new RealAssetLoad(def);
    await expect(scope.read('absent')).rejects.toThrow('HTTP 404');
    f.mockImplementation(() => Promise.resolve(new Response('bad', { headers: { 'content-length': '8' } })));
    const check = expect(scope.read('short.dem')).rejects.toThrow('incomplete');
    await vi.advanceTimersByTimeAsync(1000); await check;
    expect(f).toHaveBeenCalledTimes(3);
  });

  it.each(['resume', 'changed', 'bad-etag', 'wrong-offset', 'encoded', 'weak', 'foreign'])(
    '安全断点续传：%s', async (mode) => {
      setup(); vi.useFakeTimers();
      const hdr = { 'accept-ranges': 'bytes', etag: mode === 'weak' ? 'W/"rev"' : '"rev"', 'content-length': '4',
        ...(mode === 'encoded' ? { 'content-encoding': 'gzip' } : {}) };
      const start = new Response(new ReadableStream({ start(c) { c.enqueue(Uint8Array.of(1, 2)); } }), { headers: hdr });
      const partial = ['resume','bad-etag','wrong-offset'].includes(mode);
      const end = partial ? new Response(Uint8Array.of(3, 4), { status: 206, headers: {
        etag: mode === 'bad-etag' ? '"other"' : '"rev"', 'content-length': '2',
        'content-range': mode === 'wrong-offset' ? 'bytes 1-2/4' : 'bytes 2-3/4',
      } }) : new Response(Uint8Array.of(5,6,7,8), { headers: { etag: '"updated"', 'content-length': '4' } });
      const fetcher = vi.fn().mockResolvedValueOnce(start).mockResolvedValueOnce(end);
      vi.stubGlobal('fetch', fetcher);
      const scope = new RealAssetLoad({ base: mode === 'foreign' ? 'https://mirror.test/' : 'real/' });
      const result = scope.read('map');
      const invalid = mode === 'bad-etag' || mode === 'wrong-offset';
      const outcome = invalid ? expect(result).rejects.toThrow('invalid partial response') :
        expect(result.then(async b => Array.from(new Uint8Array(await b.arrayBuffer())))).resolves.toEqual(
          mode === 'resume' ? [1,2,3,4] : [5,6,7,8]);
      await vi.advanceTimersByTimeAsync(ASSET_STALL_MS + 1000);
      await outcome;
      const sent = new Headers(fetcher.mock.calls[1][1].headers);
      const resumable = partial || mode === 'changed';
      expect(sent.get('range')).toBe(resumable ? 'bytes=2-' : null);
      expect(sent.get('if-range')).toBe(resumable ? '"rev"' : null);
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
});
