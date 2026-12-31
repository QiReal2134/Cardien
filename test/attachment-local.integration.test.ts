import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { ipAccessLogs, sessions, users } from '@server/db/schema';
import { flushIpAccessLogs } from '@server/middleware/rate-limit';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { LocalDiskStorageService } from '@server/services/storage-local';
import { DEFAULT_USER_PERMISSIONS } from '@shared/permissions';

const origin = 'https://upload.example.test';
const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'EO-Connecting-IP': '203.0.113.51' };
const mime = 'application/pdf';
let handle: PgliteDbHandle;
let storage: LocalDiskStorageService;
let app: ReturnType<typeof createApp>;
let cookie: string;

beforeAll(async () => {
  handle = await createPgliteDb({ applySchema: true });
  storage = new LocalDiskStorageService({ rootDir: await mkdtemp(join(tmpdir(), 'cardien-local-upload-')) });
  app = createApp({
    db: handle.db, storage, kv: new MemoryKvStore(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 },
  });
  const id = randomId('u');
  await handle.db.insert(users).values({
    id, username: id, name: id, passwordHash: 'unused', role: 'user', level: 2,
    permissions: DEFAULT_USER_PERMISSIONS,
  });
  const token = randomToken();
  await handle.db.insert(sessions).values({
    id: randomId('s'), userId: id, tokenHash: sha256Hex(token), expiresAt: new Date(Date.now() + 3600_000),
  });
  cookie = `cardien_session=${token}`;
});

afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (storage) await rm(storage.rootDir, { recursive: true, force: true });
  await handle?.close();
});

async function post<T>(endpoint: 'presign' | 'complete', body: unknown) {
  const response = await app.request(`${origin}/api/upload/${endpoint}`, {
    method: 'POST', headers: { ...headers, Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return (await response.json() as { data: T }).data;
}

function presign(sizeBytes: number, sha256: string) {
  return post<{ uploadUrl: string; r2Key: string; mediaId: string }>('presign', {
    purpose: 'attachment', mimeType: mime, sizeBytes, sha256,
  });
}

function put(path: string, body: ReadableStream<Uint8Array>, length?: number) {
  const init: RequestInit & { duplex: 'half' } = {
    method: 'PUT', body, duplex: 'half',
    headers: { ...headers, 'Content-Type': mime, ...(length === undefined ? {} : { 'Content-Length': String(length) }) },
  };
  return app.request(origin + path, init);
}

it('streams a Lv2 attachment larger than 50 MiB through signed PUT, approval and public download', async () => {
  const header = Buffer.from('%PDF-1.4\n');
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const tail = Buffer.from('%%EOF\n');
  const parts = [header, ...Array<Buffer>(50).fill(chunk), tail];
  const size = parts.reduce((total, part) => total + part.length, 0);
  const digest = createHash('sha256');
  for (const part of parts) digest.update(part);
  const sha256 = digest.digest('hex');
  const { uploadUrl, mediaId } = await presign(size, sha256);

  const signedPut = vi.spyOn(storage, 'handleSignedPut');
  const readBytes = vi.spyOn(storage, 'getObjectBytes');
  let index = 0;
  let readBeforeSignedPut = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      // A raw-body middleware or route calling arrayBuffer() would drain the stream here.
      if (!signedPut.mock.calls.length) readBeforeSignedPut = true;
      if (readBeforeSignedPut || index === parts.length) controller.close();
      else controller.enqueue(parts[index++]);
    },
  }, { highWaterMark: 0 });
  const upload = await put(uploadUrl, body, size);
  expect(readBeforeSignedPut).toBe(false);
  expect(upload.status).toBe(200);
  const result = await post<{ status: string; url: string }>('complete', { mediaId });
  expect(result.status).toBe('approved');

  const download = await app.request(origin + result.url, { headers });
  expect(download.status).toBe(200);
  expect(download.headers.get('content-type')).toBe(mime);
  const reader = download.body!.getReader();
  const received = createHash('sha256');
  let bytes = 0;
  let largestChunk = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    largestChunk = Math.max(largestChunk, value.length);
    received.update(value);
  }
  expect(bytes).toBe(size);
  expect(received.digest('hex')).toBe(sha256);
  expect(largestChunk).toBeLessThan(size);
  // Only small header inspections may use the buffered storage API.
  for (const [, limit] of readBytes.mock.calls) expect(limit).toBeLessThanOrEqual(1024 * 1024);
});

it.each([7, 9])('rejects a %i-byte stream signed for 8 bytes without Content-Length', async (actual) => {
  const { uploadUrl, r2Key } = await presign(8, sha256Hex(Buffer.alloc(8)));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.alloc(4));
      controller.enqueue(Buffer.alloc(actual - 4));
      controller.close();
    },
  });
  expect((await put(uploadUrl, body)).status).toBe(400);
  expect(await storage.getObjectBytes(r2Key, 1)).toBeNull();
});

it('rejects invalid signatures and oversized Content-Length without reading the stream', async () => {
  const { uploadUrl } = await presign(8, sha256Hex(Buffer.alloc(8)));
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => controller.close());
  const stream = () => new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });
  expect((await put(uploadUrl + 'x', stream())).status).toBe(400);
  expect((await put(uploadUrl, stream(), 1024 ** 3 + 1)).status).toBe(413);
  expect(pull).not.toHaveBeenCalled();
});

it('keeps local upload and private download signatures out of access history', async () => {
  for (const route of ['local-put', 'local-private']) {
    const path = `/api/upload/${route}/invalid`;
    await app.request(origin + path, {
      method: route === 'local-put' ? 'PUT' : 'GET',
      headers: { ...headers, 'Content-Type': mime },
    });
    await flushIpAccessLogs(handle.db);
    const [log] = await handle.db.select({ path: ipAccessLogs.lastPath }).from(ipAccessLogs);
    expect(log.path).toBe(`/api/upload/${route}/[redacted]`);
  }
});
