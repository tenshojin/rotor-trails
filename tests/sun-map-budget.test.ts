import { expect, it } from 'vitest';
import { DataUtils, Vector3 } from 'three/webgpu';
import { createSunHeightTexture } from '../src/render/sunMap';
import { Heightfield } from '../src/sim/terrain';

it('fits both shadow layers on smaller GPUs without resampling collision heightfields', () => {
  const n = 9;
  const innerData = new Float32Array(n * n).fill(50);
  const outerData = new Float32Array(n * n).fill(120);
  const inner = new Heightfield(100, n, innerData);
  const outer = new Heightfield(500, n, outerData);
  // At 8 pixels, each of the two layers gets 4 texels per side.
  const reduced = createSunHeightTexture(inner, new Vector3(1, 0, 0), null, outer, 8)!;
  expect(reduced.image.width).toBe(8);
  expect(reduced.image.height).toBe(4);
  // At their centers the inner layer still accounts for the surrounding mountains.
  expect(DataUtils.fromHalfFloat(reduced.image.data![2 * 8 + 1])).toBe(120);
  expect(DataUtils.fromHalfFloat(reduced.image.data![2 * 8 + 5])).toBe(120);
  expect(inner.res).toBe(n);
  expect(inner.data).toBe(innerData);
  expect(inner.heightAt(0, 0)).toBe(50);
  expect(outer.data).toBe(outerData);
  reduced.dispose();
});
