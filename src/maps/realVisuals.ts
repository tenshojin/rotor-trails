import type { RealTerrainDef } from './types';

/** Pick filenames before downloading or decoding. Keep the simulation definition untouched. */
export function selectRealVisuals(def: RealTerrainDef, compact: boolean): RealTerrainDef {
  if (!compact || !def.compactImages) return def;
  const { images, bytes } = def.compactImages;
  const pick = (file?: string) => file === undefined ? undefined : images[file] ?? file;
  return {
    ...def,
    bytes,
    levels: def.levels.map(level => ({ ...level, image: images[level.image] ?? level.image })),
    aux: pick(def.aux),
    auxMid: pick(def.auxMid),
    scatter: pick(def.scatter),
  };
}
