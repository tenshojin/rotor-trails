// 真实地形的航拍影像：每层一张 WebP，第一行是北边。
import * as THREE from 'three/webgpu';
import type { RealTerrainDef } from '../maps/types';
import type { RealData } from '../world/realData';
import { RealAssetLoad } from '../world/realAssets';
import { abortable, assertLive } from '../core/abortable';
import type { FarGrid } from './sunMap';

const DECODE_MS = 60_000;

async function texture(assets: RealAssetLoad, file: string): Promise<THREE.Texture> {
  const blob = await assets.read(file);
  assertLive(assets.signal);
  const url = URL.createObjectURL(blob);
  const decode = new AbortController();
  const stop = (): void => decode.abort(assets.signal?.reason);
  assets.signal?.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(() => decode.abort(new Error(`${file}: image decode timeout`)), DECODE_MS);
  try {
    // TextureLoader ultimately uses HTMLImageElement, including on Safari. It
    // only sees a local blob here; network cancellation/retry stays in the session.
    return await abortable(new THREE.TextureLoader().loadAsync(url), decode.signal, (t) => t.dispose());
  } finally {
    clearTimeout(timeout);
    assets.signal?.removeEventListener('abort', stop);
    URL.revokeObjectURL(url);
  }
}

function configure(t: THREE.Texture, color: boolean): THREE.Texture {
  t.flipY = false;
  t.colorSpace = color ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

export async function loadRealImages(def: RealTerrainDef, anisotropy: number, assets = new RealAssetLoad(def)): Promise<THREE.Texture[]> {
  // Fail immediately on a missing required image, even if a sibling is still decoding.
  // Every successful result has an owner before, during and after cancellation.
  const owned: THREE.Texture[] = [];
  let failed = false;
  try {
    return await Promise.all(def.levels.map(async (l) => {
      const t = await texture(assets, l.image);
      if (failed) { t.dispose(); throw new Error('Aerial imagery batch canceled'); }
      owned.push(t);
      t.anisotropy = anisotropy;
      return configure(t, true);
    }));
  } catch (error) {
    failed = true;
    owned.forEach((t) => t.dispose());
    throw error;
  }
}

export async function loadStrata(def: RealTerrainDef, assets = new RealAssetLoad(def)): Promise<THREE.Texture | null> {
  return def.strata ? configure(await texture(assets, def.strata.image), true) : null;
}

export async function loadAux(def: RealTerrainDef, file = def.aux, assets = new RealAssetLoad(def)): Promise<THREE.Texture | null> {
  return file ? configure(await texture(assets, file), false) : null;
}

/** 最外一层的高程给阳光算山影：太阳低的时候光是从几十公里外的山背后过来的 */
export function realFarGrid(real: RealData): FarGrid {
  const g = real.levels[real.levels.length - 1];
  return { h: g.data, res: g.res, size: g.size };
}
