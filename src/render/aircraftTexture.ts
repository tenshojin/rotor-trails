import { TextureLoader } from 'three/webgpu';
import { withAssetDeadline } from './optionalAsset';
import { disposeTextures } from './disposeTextures';

/** These are cosmetic layers. If a browser image request stalls, the aircraft
 * can still start without it; release the GPU resource if decoding finishes late. */
export function loadAircraftTexture(file: string) {
  return withAssetDeadline(file, () => new TextureLoader().loadAsync(new URL(file, document.baseURI).href), t => disposeTextures([t]));
}
