import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { acquireLivery, releaseLivery } from '../src/render/heliLivery';
import { Cockpit } from '../src/render/cockpit';
import { HeliModel } from '../src/render/heliModel';
import { loadGltf } from '../src/render/gltf';
import { OPTIONAL_ASSET_MS } from '../src/render/optionalAsset';

vi.mock('../src/render/gltf', () => ({ loadGltf: vi.fn(async () => { throw new Error('model unavailable'); }) }));
vi.mock('../src/render/propsView', async () => {
  const { Texture } = await import('three/webgpu');
  return { getGlowTexture: () => new Texture() };
});
beforeEach(() => {
  vi.stubGlobal('document', { baseURI: 'https://example.test/' });
  vi.mocked(loadGltf).mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('defers aircraft assets on a static menu and starts each model only once', async () => {
  const texture = vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockRejectedValue(new Error('not available'));
  const cockpit = new Cockpit({ deferAssets: true });
  const heli = new HeliModel({ deferAssets: true });
  expect(loadGltf).not.toHaveBeenCalled();
  expect(texture).not.toHaveBeenCalled();
  const cockpitJob = cockpit.startLoading(), exteriorJob = heli.startLoading();
  expect(cockpit.ready).toBe(cockpitJob);
  expect(heli.ready).toBe(exteriorJob);
  await Promise.all([cockpitJob, exteriorJob]);
  expect(loadGltf).toHaveBeenCalledTimes(2);
  expect(texture).toHaveBeenCalledTimes(4); // AO, GI and the shared paint pair
  cockpit.dispose();
  heli.dispose();
});

it('closing a static menu before first flight never starts a download', async () => {
  const texture = vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync');
  const cockpit = new Cockpit({ deferAssets: true });
  const heli = new HeliModel({ deferAssets: true });
  cockpit.dispose();
  heli.dispose();
  await Promise.all([cockpit.ready, heli.ready]);
  expect(loadGltf).not.toHaveBeenCalled();
  expect(texture).not.toHaveBeenCalled();
});

it('releases both baked cockpit maps after the model fails', async () => {
  const ao = new THREE.Texture<HTMLImageElement>();
  const gi = new THREE.Texture<HTMLImageElement>();
  const freed = [ao, gi].map(t => vi.spyOn(t, 'dispose'));
  vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(async url => {
    if (url.endsWith('cockpit_ao.jpg')) return ao;
    if (url.endsWith('cockpit_gi.jpg')) return gi;
    throw new Error('livery unavailable');
  });
  const cockpit = new Cockpit();
  await cockpit.ready;
  cockpit.dispose();
  freed.forEach(fn => expect(fn).toHaveBeenCalledOnce());
});

it('uses plain paint when an optional layer stalls and reclaims its late result', async () => {
  vi.useFakeTimers();
  const color = new THREE.Texture<HTMLImageElement>();
  const detail = new THREE.Texture<HTMLImageElement>();
  const freed = [color, detail].map(t => vi.spyOn(t, 'dispose'));
  let resolve!: (value: typeof detail) => void;
  const stalled = new Promise<typeof detail>(r => { resolve = r; });
  vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(async url =>
    url.includes('livery_h') ? stalled : color);
  const job = acquireLivery();
  try {
    await vi.advanceTimersByTimeAsync(OPTIONAL_ASSET_MS + 1);
    expect(await job).toBeNull();
    expect(freed[0]).toHaveBeenCalledOnce();
    expect(freed[1]).not.toHaveBeenCalled();
    resolve(detail);
    await vi.advanceTimersByTimeAsync(1);
    expect(freed[1]).toHaveBeenCalledOnce();
  } finally { releaseLivery(); }
});
