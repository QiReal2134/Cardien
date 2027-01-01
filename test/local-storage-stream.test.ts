import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalDiskStorageService } from '@server/services/storage-local';

describe('Local disk attachment streams', () => {
  const key = 'quarantine/example.txt';
  const mime = 'text/plain';
  let storage: LocalDiskStorageService;

  beforeEach(async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'cardien-stream-'));
    storage = new LocalDiskStorageService({ rootDir });
    return () => rm(rootDir, { recursive: true, force: true });
  });

  async function sign(contentLength: number, expiresInSec?: number) {
    const result = await storage.createPresignedUploadUrl({ key, contentType: mime, contentLength, expiresInSec });
    return result.uploadUrl.split('/').at(-1)!;
  }

  it('rejects invalid signatures and wrong MIME types before reading the body', async () => {
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
    await expect(storage.handleSignedPut('', body, mime)).rejects.toThrow('INVALID_OR_EXPIRED_UPLOAD_TOKEN');
    await expect(storage.handleSignedPut(await sign(2), body, 'application/pdf')).rejects.toThrow('CONTENT_TYPE_MISMATCH');
    expect(pull).not.toHaveBeenCalled();
    expect(await readdir(storage.rootDir)).toEqual([]);
  });

  it('only publishes complete streams, promotes on disk and reads back in bounded chunks', async () => {
    const chunk = Buffer.alloc(256 * 1024, 65);
    const count = 8;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === count) {
          expect(await storage.openObjectStream(key)).toBeNull();
          controller.close();
          return;
        }
        controller.enqueue(chunk);
        sent++;
      },
    }, { highWaterMark: 0 });
    const length = count * chunk.byteLength;
    await expect(storage.handleSignedPut(await sign(length), body, 'text/plain; charset=utf-8')).resolves.toBe(key);
    const readBytes = vi.spyOn(storage, 'getObjectBytes');
    const approved = await storage.promoteFromQuarantine(key, 'public', undefined, { deferDelete: true });
    expect(readBytes).not.toHaveBeenCalled();
    expect(await storage.getObjectBytes(key, 2)).toEqual(Buffer.from('AA'));
    const stream = await storage.openObjectStream(approved.key);
    const reader = stream!.getReader();
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      expect(value.byteLength).toBeLessThan(length);
      expect(value[0]).toBe(65);
      total += value.byteLength;
    }
    expect(total).toBe(length);
  });

  it('cancels an oversized stream without leaving partial or temp files behind', async () => {
    const token = await sign(3);
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(Buffer.from('xx')); },
      cancel,
    });
    await expect(storage.handleSignedPut(token, body, mime)).rejects.toThrow('CONTENT_LENGTH_MISMATCH');
    expect(cancel).toHaveBeenCalledOnce();
    expect(await readdir(join(storage.rootDir, 'quarantine'))).toEqual([]);
  });

  it('enforces single-use put tokens and refuses to overwrite an existing quarantine file', async () => {
    const token = await sign(3);
    await storage.handleSignedPut(token, Buffer.from('old'), mime);
    await expect(storage.handleSignedPut(token, Buffer.from('new'), mime)).rejects.toThrow('UPLOAD_TOKEN_ALREADY_USED');
    // Two requests can land in the same millisecond. Give the second grant a distinct expiry.
    const freshToken = await sign(3, 61);
    expect(freshToken).not.toBe(token);
    await expect(storage.handleSignedPut(freshToken, Buffer.from('new'), mime)).rejects.toThrow('UPLOAD_ALREADY_EXISTS');
    expect(await storage.getObjectBytes(key)).toEqual(Buffer.from('old'));
    expect(await readdir(join(storage.rootDir, 'quarantine'))).toEqual(['example.txt']);
  });

  it('cleans up truncated or interrupted uploads', async () => {
    const token = await sign(3);
    await expect(storage.handleSignedPut(token, null, mime)).rejects.toThrow('CONTENT_LENGTH_MISMATCH');
    const short = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('x'));
        controller.close();
      },
    });
    await expect(storage.handleSignedPut(token, short, mime)).rejects.toThrow('CONTENT_LENGTH_MISMATCH');
    const interrupted = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(Buffer.from('x')); },
      pull(controller) { controller.error(new Error('disconnect')); },
    });
    await expect(storage.handleSignedPut(token, interrupted, mime)).rejects.toThrow('disconnect');
    expect(await readdir(join(storage.rootDir, 'quarantine'))).toEqual([]);
  });
});
