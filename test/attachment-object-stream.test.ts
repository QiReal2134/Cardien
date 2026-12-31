import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { expect, it, vi } from 'vitest';
import { R2StorageService } from '@server/services/storage-r2';
import { inspectUploadContent } from '@server/services/upload-content';

const key = 'quarantine/example.pdf';

function objectStorage(body: unknown) {
  const send = vi.fn().mockResolvedValue({ Body: body });
  return new R2StorageService({
    endpoint: 'https://storage.example.test', bucket: 'test', accessKeyId: '', secretAccessKey: '',
    s3Client: { send } as unknown as S3Client,
  });
}

it('checks the full S3 response incrementally even when the SDK offers a buffered reader', async () => {
  const chunk = Buffer.alloc(1024 * 1024, 32);
  const parts = [Buffer.from('%PDF-1.4\n'), ...Array<Buffer>(51).fill(chunk), Buffer.from('%%EOF\n')];
  const digest = createHash('sha256');
  let sizeBytes = 0;
  for (const part of parts) {
    digest.update(part);
    sizeBytes += part.byteLength;
  }
  const body = Object.assign(Readable.from(parts), { transformToByteArray: vi.fn() });
  expect(await inspectUploadContent(objectStorage(body), key, sizeBytes, false)).toEqual({
    sizeBytes, sha256: digest.digest('hex'),
  });
  expect(body.transformToByteArray).not.toHaveBeenCalled();
});

it('closes the object reader as soon as a response exceeds the reservation', async () => {
  const closed = vi.fn();
  async function* oversized() {
    try {
      while (true) yield Buffer.alloc(16);
    } finally {
      closed();
    }
  }
  expect(await inspectUploadContent(objectStorage(oversized()), key, 20, false)).toEqual({
    sizeBytes: 32, sha256: '',
  });
  expect(closed).toHaveBeenCalledOnce();
});

it('does not use a partial digest when the object stream is interrupted', async () => {
  async function* interrupted() {
    yield Buffer.from('%PDF-1.4\n');
    throw new Error('connection interrupted');
  }
  expect(await inspectUploadContent(objectStorage(interrupted()), key, 1024, false)).toBeNull();
});
