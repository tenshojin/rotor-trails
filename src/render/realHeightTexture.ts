import * as THREE from 'three/webgpu';
import { int, ivec2, textureLoad } from 'three/tsl';
import type { RealGrid } from '../world/realData';

/** Keep every Float32 sample, including the last row/column. A 4097² DEM
 * on a 4096-limited GPU is laid out linearly in two 4096 × 2050 array
 * layers. This avoids both seam approximation and per-tile sampler slots. */
export function heightUploadLayout(res: number, limit: number) {
  if (res <= limit) return { width: res, height: res, depth: 1 };
  const width = Math.floor(limit);
  if (width < 1) throw new Error('Invalid texture dimension');
  const depth = Math.ceil(res * res / (width * width));
  return { width, depth, height: Math.ceil(res * res / (width * depth)) };
}

export function heightTexture(grid: RealGrid, limit: number): THREE.DataTexture | THREE.DataArrayTexture {
  const { width, height, depth } = heightUploadLayout(grid.res, limit);
  let t: THREE.DataTexture | THREE.DataArrayTexture;
  if (depth === 1) {
    t = new THREE.DataTexture(grid.data, width, height, THREE.RedFormat, THREE.FloatType);
  } else {
    const count = width * height * depth;
    let upload: Float32Array;
    if (grid.data.buffer.byteLength - grid.data.byteOffset >= count * 4) {
      upload = new Float32Array(grid.data.buffer, grid.data.byteOffset, count);
    } else {
      upload = new Float32Array(count);
      upload.set(grid.data);
    }
    t = new THREE.DataArrayTexture(upload, width, height, depth);
    t.format = THREE.RedFormat;
    t.type = THREE.FloatType;
  }
  t.name = 'RealHeight';
  t.magFilter = THREE.NearestFilter;
  t.minFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

export function gridTexel(tex: THREE.Texture, res: number, x: THREE.Node<'int'>, z: THREE.Node<'int'>): THREE.Node<'float'> {
  if (!(tex as THREE.DataArrayTexture).isDataArrayTexture) return textureLoad(tex, ivec2(x, z)).r;
  const { width, height } = (tex as THREE.DataArrayTexture).image;
  // 4097² exceeds the range where a float can distinguish adjacent integers.
  const index = z.mul(int(res)).add(x).toVar();
  const row = index.div(int(width)).toVar();
  const layer = row.div(int(height)).toVar();
  return textureLoad(tex, ivec2(index.sub(row.mul(int(width))), row.sub(layer.mul(int(height))))).depth(layer).r;
}
