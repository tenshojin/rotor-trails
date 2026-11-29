import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface TextureSlot { path: string; channel: number }
interface Primitive {
  attributes: Record<string, number>;
  material?: number;
  extensions?: { KHR_draco_mesh_compression?: { bufferView: number; attributes: Record<string, number> } };
}
interface Asset {
  images?: Array<{ bufferView: number }>;
  meshes: Array<{ name?: string; primitives: Primitive[] }>;
  materials?: Record<string, unknown>[];
  accessors: Array<{ count: number; type: string; componentType: number; bufferView?: number; byteOffset?: number }>;
  bufferViews: Array<{ byteOffset?: number; byteLength: number }>;
}

function readAsset(file: string): { asset: Asset; binary: Buffer } {
  const bytes = fs.readFileSync(path.join(process.cwd(), 'public/models', file));
  const jsonLength = bytes.readUInt32LE(12);
  const asset: Asset = JSON.parse(bytes.subarray(20, 20 + jsonLength).toString('utf8'));
  const binary = bytes.subarray(20 + jsonLength + 8);
  return { asset, binary };
}

/** 解压 Draco 里的 UV（完整导出的模型 UV 都压在里面，单独修过的才是明文） */
async function dracoUv(asset: Asset, binary: Buffer, primitive: Primitive): Promise<Float32Array> {
  const wrapper = path.join(process.cwd(), 'public/draco/draco_wasm_wrapper.js');
  const factory = new Function('module', 'exports', 'require', '__dirname', `${fs.readFileSync(wrapper, 'utf8')}\nreturn DracoDecoderModule;`);
  const module = { exports: {} };
  const draco = await factory(module, module.exports, createRequire(import.meta.url), path.dirname(wrapper))({ wasmBinary: fs.readFileSync(path.join(process.cwd(), 'public/draco/draco_decoder.wasm')) });
  const c = primitive.extensions!.KHR_draco_mesh_compression!;
  const view = asset.bufferViews[c.bufferView];
  const bytes = binary.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
  const decoder = new draco.Decoder();
  const buffer = new draco.DecoderBuffer();
  const mesh = new draco.Mesh();
  buffer.Init(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), bytes.byteLength);
  const status = decoder.DecodeBufferToMesh(buffer, mesh);
  if (!status.ok()) throw new Error(status.error_msg());
  const values = new draco.DracoFloat32Array();
  decoder.GetAttributeFloatForAllPoints(mesh, decoder.GetAttributeByUniqueId(mesh, c.attributes.TEXCOORD_0), values);
  const uv = Float32Array.from({ length: mesh.num_points() * 2 }, (_, i) => values.GetValue(i));
  for (const o of [values, mesh, buffer, decoder]) draco.destroy(o);
  return uv;
}

function textureSlots(value: Record<string, unknown>, prefix = ''): TextureSlot[] {
  const slots: TextureSlot[] = [];
  for (const [key, item] of Object.entries(value)) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { texCoord?: number; extensions?: { KHR_texture_transform?: { texCoord?: number } } };
    if (key.endsWith('Texture')) slots.push({ path: prefix + key, channel: record.extensions?.KHR_texture_transform?.texCoord ?? record.texCoord ?? 0 });
    else slots.push(...textureSlots(item as Record<string, unknown>, `${prefix}${key}.`));
  }
  return slots;
}

const files = fs.readdirSync(path.join(process.cwd(), 'public/models')).filter((name) => name.endsWith('.glb'));
describe('compact scenery packs', () => {
  for (const file of files.filter(name => name.startsWith('props_'))) it(`${file}: changes only texture payloads`, () => {
    const original = readAsset(file);
    const compact = readAsset('compact/' + file);
    expect(compact.asset.meshes).toEqual(original.asset.meshes);
    expect(compact.asset.materials).toEqual(original.asset.materials);
    expect(compact.asset.accessors).toEqual(original.asset.accessors);
    expect(compact.asset.images).toEqual(original.asset.images);
    const imageViews = new Set(original.asset.images!.map(image => image.bufferView));
    const view = (pack: typeof original, i: number) => {
      const { byteOffset = 0, byteLength } = pack.asset.bufferViews[i];
      expect(byteOffset + byteLength).toBeLessThanOrEqual(pack.binary.length);
      return pack.binary.subarray(byteOffset, byteOffset + byteLength);
    };
    for (let i = 0; i < original.asset.bufferViews.length; i++) {
      if (imageViews.has(i)) expect(view(compact, i).toString('ascii', 8, 12)).toBe('WEBP');
      else expect(view(compact, i).equals(view(original, i))).toBe(true);
    }
    expect(compact.binary.length).toBeLessThan(original.binary.length * 0.75);
  });
});
describe('shipped model texture coordinates', () => {
  for (const file of files) it(`${file}: every textured primitive has valid matching UV coordinates`, () => {
    const { asset } = readAsset(file);
    for (const mesh of asset.meshes) for (const primitive of mesh.primitives) {
      const material = asset.materials?.[primitive.material ?? -1];
      if (!material) continue;
      for (const slot of textureSlots(material)) {
        const label = `${file} / ${mesh.name} / ${slot.path}`;
        expect(Number.isInteger(slot.channel) && slot.channel >= 0, label).toBe(true);
        const accessorId = primitive.attributes[`TEXCOORD_${slot.channel}`];
        expect(accessorId, label).toBeDefined();
        const accessor = asset.accessors[accessorId];
        expect(accessor.type, label).toBe('VEC2');
        expect(accessor.count, label).toBe(asset.accessors[primitive.attributes.POSITION].count);
      }
    }
  });

  it('all three pagoda plaster detail levels have finite, nonconstant surface UVs', async () => {
    const { asset, binary } = readAsset('props_japan.glb');
    const meshes = asset.meshes.filter((mesh) => /^pagoda(?:@[12])?__b_plaster$/.test(mesh.name ?? ''));
    expect(meshes).toHaveLength(3);
    for (const mesh of meshes) for (const primitive of mesh.primitives) {
      const accessor = asset.accessors[primitive.attributes.TEXCOORD_0];
      const packed = accessor.bufferView === undefined ? await dracoUv(asset, binary, primitive) : null;
      const view = packed ? null : asset.bufferViews[accessor.bufferView!];
      expect(accessor.componentType).toBe(5126);
      const offset = (view?.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      for (let i = 0; i < accessor.count; i++) {
        const u = packed ? packed[i * 2] : binary.readFloatLE(offset + i * 8);
        const v = packed ? packed[i * 2 + 1] : binary.readFloatLE(offset + i * 8 + 4);
        expect(Number.isFinite(u) && Number.isFinite(v)).toBe(true);
        minU = Math.min(minU, u); maxU = Math.max(maxU, u);
        minV = Math.min(minV, v); maxV = Math.max(maxV, v);
      }
      expect(maxU - minU).toBeGreaterThan(1);
      expect(maxV - minV).toBeGreaterThan(1);
    }
  });
});
