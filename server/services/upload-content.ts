import { createHash } from 'node:crypto';
import { MAX_IMAGE_SIZE_BYTES } from '../../shared/constants';
import type { StorageService } from './storage-r2';

/** Only image moderation needs the full (at most 5 MiB) payload. */
export async function inspectUploadContent(
  storage: StorageService,
  key: string,
  expectedBytes: number,
  isImage: boolean,
): Promise<{ sizeBytes: number; sha256: string; imageBytes?: Uint8Array } | null> {
  const hash = createHash('sha256');
  if (isImage) {
    const imageBytes = await storage.getObjectBytes(key, MAX_IMAGE_SIZE_BYTES + 1);
    if (!imageBytes) return null;
    return { sizeBytes: imageBytes.byteLength, sha256: hash.update(imageBytes).digest('hex'), imageBytes };
  }

  const stream = await storage.openObjectStream(key);
  if (!stream) return null;
  const reader = stream.getReader();
  let sizeBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value.byteLength;
      if (sizeBytes > expectedBytes) {
        await reader.cancel().catch(() => {});
        return { sizeBytes, sha256: '' };
      }
      hash.update(value);
    }
    return { sizeBytes, sha256: hash.digest('hex') };
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
