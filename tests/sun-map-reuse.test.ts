import { afterEach, expect, it } from 'vitest';
import { Vector3 } from 'three/webgpu';
import { clearSunMap, setSunMap } from '../src/render/sunMap';
import { Heightfield } from '../src/sim/terrain';

afterEach(() => clearSunMap());

function ridge(size: number, n: number): Heightfield {
  const data = new Float32Array(n * n);
  for (let z = 0; z < n; z++) for (let x = 0; x < n; x++) data[z * n + x] = x === n >> 1 ? 300 : 0;
  return new Heightfield(size, n, data);
}

function watchDispose(tex: { addEventListener(type: 'dispose', cb: () => void): void }): () => boolean {
  let disposed = false;
  tex.addEventListener('dispose', () => (disposed = true));
  return () => disposed;
}

// Static objects whose material never changes do not re-check their bindings every frame (three.js r187,
// no shadows or velocity pass on Low). They only reach the sun map through the sun's colour node, so a
// replaced texture is never noticed and they keep drawing the destroyed one.
it('rebakes the same map in place instead of destroying a texture that is still bound', () => {
  const t = ridge(1000, 17);
  const first = setSunMap(t, new Vector3(1, 0.2, 0).normalize())!;
  const disposed = watchDispose(first);
  const before = Uint16Array.from(first.image.data as Uint16Array);
  const version = first.version;

  const second = setSunMap(t, new Vector3(-1, 0.2, 0).normalize())!;

  expect(second).toBe(first);
  expect(disposed()).toBe(false);
  expect(second.version).toBeGreaterThan(version);
  expect(Array.from(second.image.data as Uint16Array)).not.toEqual(Array.from(before));
});

it('still replaces and releases the texture when the size changes or the map is cleared', () => {
  const first = setSunMap(ridge(1000, 17), new Vector3(1, 0.2, 0).normalize())!;
  const firstDisposed = watchDispose(first);

  const second = setSunMap(ridge(1000, 9), new Vector3(1, 0.2, 0).normalize())!;
  expect(second).not.toBe(first);
  expect(second.image.width).toBe(9);
  expect(firstDisposed()).toBe(true);

  const secondDisposed = watchDispose(second);
  clearSunMap();
  expect(secondDisposed()).toBe(true);
});
