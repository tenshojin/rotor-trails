// 加载 public/models/ 下的 glTF 模型（Blender 导出的 .glb）。
// claude.ai Artifact 试玩页不托管 .glb 文件：发布时把模型转成 base64 文本（<名字>.glb.txt，见 tools/artifact-page.mjs），
// 页面里设置 window.__modelExt = '.txt'，这里取回文本后在浏览器里解码再解析。普通网站不受影响。

import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { LoadingManager } from 'three';
import { modelResources } from './modelResources';
import { withAssetDeadline } from './optionalAsset';
import { RealAssetLoad } from '../world/realAssets';

// 模型用 Draco 压缩几何（Blender 导出时开启），解码器是 three.js 自带的 WebAssembly 文件（public/draco/）
function newDecoder() {
  const manager = new LoadingManager();
  const draco = new DRACOLoader(manager).setDecoderPath(new URL('draco/', document.baseURI).href);
  return { manager, draco, users: 0 };
}
let decoder: ReturnType<typeof newDecoder> | null = null;

/** path：相对网站根目录的模型路径，例如 'models/trees.glb' */
export async function loadGltf(path: string, { required = false, reload = false } = {}): Promise<GLTF> {
  const ext = (window as { __modelExt?: string }).__modelExt ?? '';
  const read = async (signal?: AbortSignal): Promise<ArrayBuffer> => {
    const blob = await new RealAssetLoad({ base: '' }, signal).read(path + ext, reload);
    if (!ext) return blob.arrayBuffer();
    const s = atob((await blob.text()).trim());
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes.buffer;
  };
  // Essential geometry can take longer on a slow but progressing connection.
  // RealAssetLoad already times out stalled transfers and retries the file.
  const buffer = required ? await read() : await withAssetDeadline(path, read, undefined, 45_000);
  const active = decoder ??= newDecoder();
  active.users++;
  const parseManager = new LoadingManager();
  try {
    const reader = new GLTFLoader(parseManager).setDRACOLoader(active.draco);
    const base = new URL('.', new URL(path, document.baseURI)).href;
    return await withAssetDeadline(path, () => reader.parseAsync(buffer, base),
      (late) => modelResources(late.scene).dispose(), 30_000);
  } catch (error) {
    // A failed library fetch is memoized by DRACOLoader. Future requests need
    // a fresh decoder, but other models using this one must be allowed to finish.
    if (decoder === active) decoder = null;
    parseManager.abort();
    throw error;
  } finally {
    if (--active.users === 0 && decoder !== active) {
      active.manager.abort();
      active.draco.dispose();
    }
  }
}
