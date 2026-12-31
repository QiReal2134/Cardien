import { Sha256Js } from '@smithy/core/checksum';

const CHUNK_BYTES = 1024 * 1024;

/** Read one slice at a time so a large attachment never needs a matching JS buffer. */
export async function computeAttachmentSha256(
  file: Blob,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
): Promise<string> {
  const hash = new Sha256Js();
  for (let start = 0; start < file.size; start += CHUNK_BYTES) {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const end = Math.min(file.size, start + CHUNK_BYTES);
    const bytes = await file.slice(start, end).arrayBuffer();
    hash.update(new Uint8Array(bytes));
    onProgress(end / file.size);
  }
  return Array.from(await hash.digest(), b => b.toString(16).padStart(2, '0')).join('');
}
