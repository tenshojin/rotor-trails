import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { GRAND_CANYON } from '../src/maps/grandcanyon';
import { selectRealVisuals } from '../src/maps/realVisuals';

function dimensions(buffer: Buffer) {
  expect(buffer.toString('ascii', 0, 4)).toBe('RIFF');
  expect(buffer.toString('ascii', 8, 12)).toBe('WEBP');
  if (buffer.toString('ascii', 12, 16) === 'VP8L') {
    const bits = buffer.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
  }
  expect(buffer.toString('ascii', 12, 16)).toBe('VP8 ');
  return [buffer.readUInt16LE(26) & 0x3fff, buffer.readUInt16LE(28) & 0x3fff];
}

it('ships compact visuals at a smaller decode size without replacing collision or elevation data', () => {
  const full = GRAND_CANYON.real!;
  const compact = selectRealVisuals(full, true);
  expect(selectRealVisuals(full, false)).toBe(full);
  expect(compact.levels.map(({ image: _, ...terrain }) => terrain)).toEqual(full.levels.map(({ image: _, ...terrain }) => terrain));
  expect([compact.trees, compact.strata, compact.bridges, compact.buildings]).toEqual([full.trees, full.strata, full.bridges, full.buildings]);
  const files = [...compact.levels.map(l => l.image), compact.aux!, compact.auxMid!, compact.scatter!];
  const root = resolve('public', full.base);
  for (const [i, name] of files.entries()) {
    const size = i < 2 ? 2048 : 1024;
    expect(dimensions(readFileSync(resolve(root, name)))).toEqual([size, size]);
  }
  const all = [...files, ...compact.levels.map(l => l.heights), compact.strata!.image, compact.trees!];
  const bytes = all.reduce((sum, p) => sum + statSync(resolve(root, p)).size, 0);
  expect(bytes).toBe(compact.bytes);
  expect(bytes).toBeLessThan(full.bytes! / 2);
});
