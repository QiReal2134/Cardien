import { createHash } from 'node:crypto';
import { MAX_IMAGE_SIZE_BYTES } from '../../shared/constants';
import { MAGIC_BYTES_INSPECT_BYTES, type StorageService } from './storage-r2';

export interface InspectUploadContentOptions {
  /** Receives up to the first MAGIC_BYTES_INSPECT_BYTES bytes captured from the same read snapshot. */
  onHeadBytes?: (head: Uint8Array) => void;
}

export interface InspectUploadContentResult {
  sizeBytes: number;
  sha256: string;
  imageBytes?: Uint8Array;
  etag?: string;
  fingerprint?: string;
}

/** Only image moderation needs the full (at most 5 MiB) payload. */
export async function inspectUploadContent(
  storage: StorageService,
  key: string,
  expectedBytes: number,
  isImage: boolean,
  options?: InspectUploadContentOptions,
): Promise<InspectUploadContentResult | null> {
  const hash = createHash('sha256');
  if (isImage) {
    let imageBytes: Uint8Array | null;
    let etag: string | undefined;
    let fingerprint: string | undefined;
    if (typeof storage.getObjectBytesWithMeta === 'function') {
      const withMeta = await storage.getObjectBytesWithMeta(key, MAX_IMAGE_SIZE_BYTES + 1);
      imageBytes = withMeta?.bytes ?? null;
      etag = withMeta?.etag;
      fingerprint = withMeta?.fingerprint;
    } else {
      imageBytes = await storage.getObjectBytes(key, MAX_IMAGE_SIZE_BYTES + 1);
    }
    if (!imageBytes) return null;
    if (options?.onHeadBytes) {
      options.onHeadBytes(imageBytes.subarray(0, MAGIC_BYTES_INSPECT_BYTES));
    }
    return {
      sizeBytes: imageBytes.byteLength,
      sha256: hash.update(imageBytes).digest('hex'),
      imageBytes,
      ...(etag ? { etag } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  }

  let stream: ReadableStream<Uint8Array> | null;
  let etag: string | undefined;
  let fingerprint: string | undefined;
  if (typeof storage.openObjectStreamWithMeta === 'function') {
    const withMeta = await storage.openObjectStreamWithMeta(key);
    stream = withMeta?.stream ?? null;
    etag = withMeta?.etag;
    fingerprint = withMeta?.fingerprint;
  } else {
    stream = await storage.openObjectStream(key);
  }
  if (!stream) return null;
  const reader = stream.getReader();
  let sizeBytes = 0;
  const headChunks: Uint8Array[] = [];
  let headCollected = 0;
  const collectHead = Boolean(options?.onHeadBytes);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value.byteLength;
      if (sizeBytes > expectedBytes) {
        await reader.cancel().catch(() => {});
        return { sizeBytes, sha256: '' };
      }
      if (collectHead && headCollected < MAGIC_BYTES_INSPECT_BYTES) {
        const take = Math.min(value.byteLength, MAGIC_BYTES_INSPECT_BYTES - headCollected);
        headChunks.push(value.subarray(0, take));
        headCollected += take;
      }
      hash.update(value);
    }
    if (options?.onHeadBytes) {
      const merged =
        headChunks.length === 1
          ? headChunks[0]!
          : Buffer.concat(headChunks, headCollected);
      options.onHeadBytes(merged);
    }
    return {
      sizeBytes,
      sha256: hash.digest('hex'),
      ...(etag ? { etag } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
