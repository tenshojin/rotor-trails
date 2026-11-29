import { afterEach, expect, it, vi } from 'vitest';
import { loadOptionalBitmaps } from '../src/render/optionalBitmaps';
import { OPTIONAL_ASSET_MS } from '../src/render/optionalAsset';
import { loadGltf } from '../src/render/gltf';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { BufferGeometry, Group, Mesh, MeshBasicMaterial } from 'three';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function browser() {
  vi.useFakeTimers();
  vi.stubGlobal('window', {});
  vi.stubGlobal('document', { baseURI: 'https://game.test/rotor/' });
}

it('a stuck optional download and decoder do not retain their siblings, and late bitmaps are closed', async () => {
  browser();
  const done = { close: vi.fn() }, late = { close: vi.fn() };
  let finish!: (b: typeof late) => void;
  const observed: AbortSignal[] = [];
  vi.stubGlobal('fetch', vi.fn((url: string, { signal }: RequestInit) => {
    observed.push(signal!);
    return url.endsWith('/stalled') ? new Promise(() => {}) : Promise.resolve(new Response(url));
  }));
  vi.stubGlobal('createImageBitmap', vi.fn()
    .mockResolvedValueOnce(done)
    .mockImplementationOnce(() => new Promise((r) => { finish = r; })));
  const result = expect(loadOptionalBitmaps(['ok', 'late', 'stalled'])).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(OPTIONAL_ASSET_MS);
  await result;
  expect(observed.every((signal) => signal.aborted)).toBe(true);
  expect(done.close).toHaveBeenCalledOnce();
  finish(late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.close).toHaveBeenCalledOnce();
});

it('a stalled model decoder can be retried; geometry returned by the old parse is disposed', async () => {
  browser();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('binary')));
  const mesh = new Mesh(new BufferGeometry(), new MeshBasicMaterial());
  const scene = new Group().add(mesh);
  const freed = vi.spyOn(mesh.geometry, 'dispose');
  const stub = { scene } as GLTF;
  let finish!: (g: GLTF) => void;
  const parse = vi.spyOn(GLTFLoader.prototype, 'parseAsync')
    .mockImplementationOnce(() => new Promise((r) => { finish = r; }))
    .mockResolvedValueOnce({ scene: new Group() } as GLTF);
  const failed = expect(loadGltf('models/model.glb')).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(30_001);
  await failed;
  finish(stub);
  await vi.advanceTimersByTimeAsync(0);
  expect(freed).toHaveBeenCalledOnce();
  await expect(loadGltf('models/model.glb')).resolves.toHaveProperty('scene');
  expect(parse).toHaveBeenCalledTimes(2);
  expect(parse.mock.calls[0][1]).toBe('https://game.test/rotor/models/');
});
