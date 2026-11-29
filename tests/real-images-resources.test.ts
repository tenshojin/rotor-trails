import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import { RealAssetLoad } from '../src/world/realAssets';
import { loadRealImages } from '../src/render/realImages';
import type { RealTerrainDef } from '../src/maps/types';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const def = { base: 'real/', levels: [{ image: 'one.webp' }, { image: 'two.webp' }] } as RealTerrainDef;

describe('aerial imagery batch ownership', () => {
  it('releases successful textures even when they arrive after a failed sibling', async () => {
    vi.stubGlobal('document', { baseURI: 'https://example.test/' });
    const texture = new THREE.Texture<HTMLImageElement>();
    const dispose = vi.spyOn(texture, 'dispose');
    let resolve!: (t: THREE.Texture<HTMLImageElement>) => void;
    vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync')
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const assets = new RealAssetLoad(def);
    vi.spyOn(assets, 'read').mockResolvedValue(new Blob(['x']));
    const pending = loadRealImages(def, 4, assets);
    const check = expect(pending).rejects.toThrow('offline');
    await Promise.resolve();
    resolve(texture);
    await check;
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });

  it('preserves ordered successful images and transfers ownership to the map', async () => {
    vi.stubGlobal('document', { baseURI: 'https://example.test/' });
    const images = [new THREE.Texture<HTMLImageElement>(), new THREE.Texture<HTMLImageElement>()];
    const disposes = images.map((t) => vi.spyOn(t, 'dispose'));
    vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockResolvedValueOnce(images[0]).mockResolvedValueOnce(images[1]);
    const assets = new RealAssetLoad(def);
    vi.spyOn(assets, 'read').mockResolvedValue(new Blob(['x']));
    expect(await loadRealImages(def, 4, assets)).toEqual(images);
    for (const t of images) { expect(t.flipY).toBe(false); expect(t.anisotropy).toBe(4); }
    for (const dispose of disposes) expect(dispose).not.toHaveBeenCalled();
    images.forEach((t) => t.dispose());
  });
  it('releases object URLs and late textures when a decoder ignores cancellation', async () => {
    vi.stubGlobal('document', { baseURI: 'https://example.test/' });
    const c = new AbortController();
    const assets = new RealAssetLoad(def, c.signal);
    vi.spyOn(assets, 'read').mockResolvedValue(new Blob(['img']));
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const t = new THREE.Texture<HTMLImageElement>();
    const dispose = vi.spyOn(t, 'dispose');
    let resolve!: (tex: THREE.Texture<HTMLImageElement>) => void;
    vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(() => new Promise((r) => { resolve = r; }));
    const result = loadRealImages({ ...def, levels: [def.levels[0]] }, 2, assets);
    await Promise.resolve();
    c.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(revoke).toHaveBeenCalledOnce();
    resolve(t);
    await vi.waitFor(() => expect(dispose).toHaveBeenCalledOnce());
  });
});
