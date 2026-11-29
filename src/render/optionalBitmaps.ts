import { abortable, assertLive } from '../core/abortable';
import { optionalResponse, withAssetDeadline } from './optionalAsset';

/** Best-effort texture sets. Six workers bound transfers and decoded images in
 * flight. Preserve slot order and release abandoned late browser decodes. */
export function loadOptionalBitmaps(paths: readonly string[]): Promise<ImageBitmap[]> {
  return withAssetDeadline(paths[0] ?? 'textures', async (signal) => {
    let next = 0, failed = false;
    const images: ImageBitmap[] = [];
    const worker = async () => {
      while (!failed && next < paths.length) {
        const i = next++;
        const blob = await abortable(optionalResponse(paths[i], signal).then((response) => response.blob()), signal);
        assertLive(signal);
        if (failed) break;
        const bitmap = await abortable(createImageBitmap(blob, {
          premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: 'none',
        }), signal, (b) => b.close());
        if (failed || signal.aborted) { bitmap.close(); break; }
        images[i] = bitmap;
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(6, paths.length) }, worker));
      return images;
    } catch (error) {
      failed = true;
      for (const image of images) image?.close();
      throw error;
    }
  }, (late) => { for (const b of late) b?.close(); });
}
