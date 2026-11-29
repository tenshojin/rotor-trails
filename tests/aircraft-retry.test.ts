import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { Cockpit } from '../src/render/cockpit';
import { HeliModel } from '../src/render/heliModel';
import { loadGltf } from '../src/render/gltf';

vi.mock('../src/render/gltf', () => ({ loadGltf: vi.fn() }));
vi.mock('../src/render/aircraftTexture', () => ({ loadAircraftTexture: vi.fn().mockRejectedValue(new Error('optional texture unavailable')) }));
vi.mock('../src/render/propsView', async () => {
  const { Texture } = await import('three/webgpu');
  return { getGlowTexture: () => new Texture() };
});
vi.mock('../src/render/textures', async () => {
  const { Texture } = await import('three/webgpu');
  return { getNoiseTexture: () => new Texture() };
});

function model(): GLTF {
  const scene = new THREE.Group();
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshStandardMaterial();
  for (const name of ['ext_body', 'main_rotor', 'tail_rotor']) {
    const part = new THREE.Group();
    part.name = name;
    part.add(new THREE.Mesh(geometry, material));
    scene.add(part);
  }
  return { scene } as GLTF;
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.mocked(loadGltf).mockReset(); });

it('retries the cockpit on the same instance after a failed model request', async () => {
  const error = new Error('cockpit.glb: HTTP 404');
  vi.mocked(loadGltf).mockRejectedValueOnce(error).mockResolvedValueOnce(model());
  const cockpit = new Cockpit({ deferAssets: true });
  try {
    await cockpit.startLoading();
    expect(cockpit.loadError).toBe(error);
    expect(cockpit.loaded).toBe(false);
    expect(cockpit.root.children).toHaveLength(0);
    await cockpit.startLoading();
    expect(cockpit.loaded).toBe(true);
    expect(cockpit.root.getObjectByName('ext_body')).toBeDefined();
    expect(cockpit.loadError).toBeUndefined();
    expect(loadGltf).toHaveBeenCalledTimes(2);
    expect(loadGltf).toHaveBeenLastCalledWith('models/cockpit.glb', { required: true, reload: true });
  } finally { cockpit.dispose(); }
});

it('retries the helicopter exterior without keeping an incomplete preview', async () => {
  const error = new Error('heli_ext.glb: HTTP 404');
  vi.mocked(loadGltf).mockRejectedValueOnce(error).mockResolvedValueOnce(model());
  const heli = new HeliModel({ deferAssets: true });
  try {
    await heli.startLoading();
    expect(heli.loadError).toBe(error);
    expect(heli.extLoaded).toBe(false);
    await heli.startLoading();
    expect(heli.extLoaded).toBe(true);
    expect(heli.root.getObjectByName('ext_body')).toBeDefined();
    expect(loadGltf).toHaveBeenCalledTimes(2);
    expect(loadGltf).toHaveBeenLastCalledWith('models/heli_ext.glb', { required: true, reload: true });
  } finally { heli.dispose(); }
});
