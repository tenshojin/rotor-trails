import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { gridTexel, heightTexture, heightUploadLayout } from '../src/render/realHeightTexture';
import type { RealGrid } from '../src/world/realData';
import { int } from 'three/tsl';

describe('limited-size GPU height upload', () => {
  it('fits the actual 4097-sample map on both 2K and 4K devices with less than one row per layer of padding', () => {
    for (const limit of [2048,4096]) {
      const {width,height,depth} = heightUploadLayout(4097, limit);
      expect(Math.max(width,height)).toBeLessThanOrEqual(limit);
      expect(depth).toBeLessThanOrEqual(256);
      expect(width*height*depth).toBeGreaterThanOrEqual(4097**2);
      expect(width*height*depth - 4097**2).toBeLessThan(width*depth);
    }
  });

  it('preserves every texel, including both grid edges, split layers, and four corners', () => {
    const n=17, limit=16;
    const array = new Float32Array(n*n+32);
    const data = array.subarray(0,n*n);
    for (let z=0;z<n;z++) for (let x=0;x<n;x++) data[z*n+x]=z*100+x+0.25;
    const grid:RealGrid = {res:n,size:16,cell:1,half:8,data};
    const packed = heightTexture(grid, limit) as THREE.DataArrayTexture;
    expect(packed.isDataArrayTexture).toBe(true);
    const {width,height,data:storage}=packed.image;
    expect((storage as Float32Array).buffer).toBe(data.buffer);
    for (let z=0;z<n;z++) for (let x=0;x<n;x++) {
      const index=z*n+x, row=Math.floor(index/width), layer=Math.floor(row/height);
      const uv=[index%width,row%height];
      expect((storage as Float32Array)[(layer*height+uv[1])*width+uv[0]]).toBe(data[index]);
    }
    const native = heightTexture(grid, n) as THREE.DataTexture;
    expect(native.image.data).toBe(data);
    expect(gridTexel(native,n,int(0),int(0))).toBeTruthy();
    packed.dispose();native.dispose();
  });
});