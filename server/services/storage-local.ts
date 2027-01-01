/**
 * Local Disk Storage Adapter (`STORAGE_DRIVER=local`)
 * Implements the full `StorageService` contract using HMAC-SHA256 signed upload/read tokens
 * served via `/api/upload/local-put/:token`, `/api/upload/local-private/:token`, and `/api/upload/local-public/*`.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { copyFile, link, mkdir, open, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { MAX_ATTACHMENT_SIZE_BYTES } from '../../shared/constants';
import { safeTokenEqual } from './password';
import {
  ALLOWED_UPLOAD_MIMES,
  MAGIC_BYTES_INSPECT_BYTES,
  UploadPreconditionError,
  buildQuarantineKey,
  detectUploadMagicBytes,
  extForMime,
  type CreateMultipartUploadParams,
  type CreateMultipartUploadResult,
  type MagicBytesResult,
  type MediaVisibility,
  type MultipartUploadPart,
  type ObjectBytesWithMeta,
  type ObjectStreamWithMeta,
  type PresignedUploadParams,
  type PresignedUploadPartParams,
  type PresignedUploadPartResult,
  type PresignedUploadResult,
  type PromoteOptions,
  type PromoteResult,
  type StorageService,
} from './storage-r2';

export interface LocalStorageConfig {
  rootDir: string;
  secret?: string;
  publicBasePath?: string;
  maxUploadBytes?: number;
}

interface LocalSignedTokenPayload {
  op: 'put' | 'put-part' | 'get';
  key: string;
  contentType?: string;
  contentLength?: number;
  uploadId?: string;
  partNumber?: number;
  exp: number;
}

const SAFE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,511}$/;
const SAFE_MULTIPART_ID_RE = /^mpu_[0-9a-f]{32}$/;
const ORPHAN_TMP_SUFFIX_RE = /\.[0-9a-f]{24}\.tmp$/;
const MAX_CONSUMED_TOKENS_CACHE = 10_000;

function assertSafeKey(key: string): string {
  const clean = String(key || '').trim();
  if (!clean || !SAFE_KEY_RE.test(clean) || clean.includes('..') || clean.includes('//') || clean.endsWith('/')) {
    throw new Error('Invalid local storage key');
  }
  return clean;
}

function buildFileFingerprint(st: Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`;
}

async function writeAtomically(path: string, write: (temp: string) => Promise<void>) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await write(temp);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Write into a unique .tmp and publish exclusively via atomic hardlink (never overwrites existing dest). */
async function writeExclusively(path: string, write: (temp: string) => Promise<void>) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await write(temp);
    try {
      await link(temp, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error('UPLOAD_ALREADY_EXISTS');
      }
      throw err;
    }
    await rm(temp, { force: true }).catch(() => {});
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function copyFromHandleAndHash(srcFh: FileHandle, destTempPath: string): Promise<string> {
  const dstFh = await open(destTempPath, 'wx');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  try {
    while (true) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, position);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const res = await dstFh.write(slice, written, bytesRead - written);
        written += res.bytesWritten;
      }
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await dstFh.close();
  }
}

/** writeFile consumes one chunk at a time. Never trust a client-supplied Content-Length. */
async function* checkedChunks(
  body: ReadableStream<Uint8Array>,
  remaining: number,
  onChunk?: (chunk: Uint8Array) => void,
) {
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      if (remaining < 0) throw new Error('CONTENT_LENGTH_MISMATCH');
      onChunk?.(value);
      yield value;
    }
    if (remaining !== 0) throw new Error('CONTENT_LENGTH_MISMATCH');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function copyFileIntoHandleAndHash(srcPath: string, dstFh: FileHandle): Promise<string> {
  const srcFh = await open(srcPath, 'r');
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  try {
    while (true) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, position);
      if (bytesRead <= 0) break;
      const slice = buf.subarray(0, bytesRead);
      hash.update(slice);
      let written = 0;
      while (written < bytesRead) {
        const res = await dstFh.write(slice, written, bytesRead - written);
        written += res.bytesWritten;
      }
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await srcFh.close();
  }
}

export class LocalDiskStorageService implements StorageService {
  readonly rootDir: string;
  private readonly secret: string;
  private readonly publicBasePath: string;
  private readonly maxUploadBytes: number;
  private readonly inflightPutKeys = new Set<string>();
  private readonly consumedPutTokens = new Map<string, number>();

  constructor(config: LocalStorageConfig) {
    this.rootDir = resolve(config.rootDir || 'data/uploads');
    this.secret = config.secret && config.secret.length >= 16
      ? config.secret
      : randomBytes(32).toString('hex');
    this.publicBasePath = (config.publicBasePath ?? '/api/upload/local-public').replace(/\/+$/, '');
    this.maxUploadBytes = config.maxUploadBytes ?? MAX_ATTACHMENT_SIZE_BYTES;
    // Sweep orphaned *.tmp files left behind by prior process crashes without blocking startup.
    void this.cleanupOrphanTempFiles(0).catch(() => {});
  }

  private pruneConsumedPutTokens(nowMs: number): void {
    for (const [digest, exp] of this.consumedPutTokens) {
      if (exp <= nowMs) this.consumedPutTokens.delete(digest);
    }
    while (this.consumedPutTokens.size >= MAX_CONSUMED_TOKENS_CACHE) {
      const oldest = this.consumedPutTokens.keys().next().value;
      if (oldest === undefined) break;
      this.consumedPutTokens.delete(oldest);
    }
  }

  private markPutTokenConsumed(tokenDigest: string, expMs: number): void {
    const nowMs = Date.now();
    if (this.consumedPutTokens.size >= MAX_CONSUMED_TOKENS_CACHE / 2) {
      this.pruneConsumedPutTokens(nowMs);
    }
    this.consumedPutTokens.set(tokenDigest, expMs);
  }

  async cleanupOrphanTempFiles(maxAgeMs = 0): Promise<number> {
    let removed = 0;
    const nowMs = Date.now();
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.isFile() || !ORPHAN_TMP_SUFFIX_RE.test(entry.name)) continue;
        const relPath = relative(this.rootDir, full).split(sep).join('/');
        const targetKey = relPath.replace(ORPHAN_TMP_SUFFIX_RE, '');
        if (this.inflightPutKeys.has(targetKey)) continue;
        const st = await stat(full).catch(() => null);
        if (!st?.isFile()) continue;
        if (maxAgeMs <= 0 || nowMs - st.mtimeMs >= maxAgeMs) {
          await rm(full, { force: true }).catch(() => {});
          removed += 1;
        }
      }
    };
    await walk(join(this.rootDir, 'quarantine'));
    await walk(join(this.rootDir, 'approved'));
    return removed;
  }

  async cleanupOrphanMultipartDirs(maxAgeMs: number): Promise<number> {
    if (maxAgeMs <= 0) return 0;
    const base = join(this.rootDir, 'quarantine', '.multipart');
    let entries;
    try {
      entries = await readdir(base, { withFileTypes: true });
    } catch {
      return 0;
    }
    let removed = 0;
    const nowMs = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_MULTIPART_ID_RE.test(entry.name)) continue;
      if (this.inflightPutKeys.has(`multipart:${entry.name}`)) continue;
      const full = join(base, entry.name);
      const st = await stat(full).catch(() => null);
      if (st && nowMs - st.mtimeMs >= maxAgeMs) {
        await rm(full, { recursive: true, force: true }).catch(() => {});
        removed += 1;
      }
    }
    return removed;
  }

  private resolveMultipartDir(uploadId: string): string {
    const clean = String(uploadId || '').trim();
    if (!SAFE_MULTIPART_ID_RE.test(clean)) {
      throw new Error('Invalid local multipart uploadId');
    }
    return join(this.rootDir, 'quarantine', '.multipart', clean);
  }

  private resolveMultipartPartPath(uploadId: string, partNumber: number): string {
    const n = Math.floor(Number(partNumber));
    if (!Number.isSafeInteger(n) || n < 1 || n > 10_000) {
      throw new Error(`Invalid local multipart partNumber ${partNumber}`);
    }
    return join(this.resolveMultipartDir(uploadId), `part-${String(n).padStart(5, '0')}`);
  }

  private resolveDiskPath(key: string): string {
    const safeKey = assertSafeKey(key);
    const full = resolve(this.rootDir, ...safeKey.split('/'));
    const rel = relative(this.rootDir, full);
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(this.rootDir, rel) !== full) {
      throw new Error('Storage key escapes root directory');
    }
    return full;
  }

  signToken(payload: LocalSignedTokenPayload): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', this.secret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  verifyToken(token: string, expectedOp: 'put' | 'put-part' | 'get'): LocalSignedTokenPayload | null {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts as [string, string];
    const expectedSig = createHmac('sha256', this.secret).update(encoded).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as LocalSignedTokenPayload;
      if (!parsed || parsed.op !== expectedOp || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
        return null;
      }
      assertSafeKey(parsed.key);
      return parsed;
    } catch {
      return null;
    }
  }

  getPublicUrl(key: string): string | null {
    try {
      const clean = assertSafeKey(key);
      if (!clean.startsWith('approved/public/')) return null;
      return `${this.publicBasePath}/${clean.split('/').map(encodeURIComponent).join('/')}`;
    } catch {
      return null;
    }
  }

  async createPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult> {
    const mime = String(params.contentType || '').trim().toLowerCase();
    if (!ALLOWED_UPLOAD_MIMES.has(mime)) {
      throw new Error(`Unsupported or forbidden MIME type: ${params.contentType}`);
    }
    const contentLength = Math.floor(Number(params.contentLength));
    if (!Number.isFinite(contentLength) || contentLength < 1 || contentLength > this.maxUploadBytes) {
      throw new Error(`Invalid contentLength ${params.contentLength}`);
    }
    const ext = extForMime(mime);
    const key = params.key ? assertSafeKey(params.key) : buildQuarantineKey(ext);
    if (!key.startsWith('quarantine/')) {
      throw new Error('Presigned upload key must reside under quarantine/');
    }
    const expiresInSec = Math.max(10, Math.min(600, Math.floor(params.expiresInSec ?? 60)));
    const token = this.signToken({
      op: 'put',
      key,
      contentType: mime,
      contentLength,
      exp: Date.now() + expiresInSec * 1000,
    });
    return {
      key,
      uploadUrl: `/api/upload/local-put/${encodeURIComponent(token)}`,
      method: 'PUT',
      headers: { 'Content-Type': mime },
      expiresInSec,
    };
  }

  async createMultipartUpload(params: CreateMultipartUploadParams): Promise<CreateMultipartUploadResult> {
    const mime = String(params.contentType || '').trim().toLowerCase();
    if (!ALLOWED_UPLOAD_MIMES.has(mime)) {
      throw new Error(`Unsupported or forbidden MIME type: ${params.contentType}`);
    }
    const contentLength = Math.floor(Number(params.contentLength));
    if (!Number.isFinite(contentLength) || contentLength < 1 || contentLength > this.maxUploadBytes) {
      throw new Error(`Invalid contentLength ${params.contentLength}`);
    }
    const ext = extForMime(mime);
    const key = params.key ? assertSafeKey(params.key) : buildQuarantineKey(ext);
    if (!key.startsWith('quarantine/')) {
      throw new Error('Multipart upload key must reside under quarantine/');
    }
    const uploadId = `mpu_${randomBytes(16).toString('hex')}`;
    await mkdir(this.resolveMultipartDir(uploadId), { recursive: true });
    return { key, uploadId };
  }

  async createPresignedUploadPartUrl(params: PresignedUploadPartParams): Promise<PresignedUploadPartResult> {
    const key = assertSafeKey(params.key);
    if (!key.startsWith('quarantine/')) {
      throw new Error('Multipart part key must reside under quarantine/');
    }
    const uploadId = String(params.uploadId || '').trim();
    if (!SAFE_MULTIPART_ID_RE.test(uploadId)) {
      throw new Error('Invalid local multipart uploadId');
    }
    const partNumber = Math.floor(Number(params.partNumber));
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new Error(`Invalid multipart partNumber ${params.partNumber}`);
    }
    const contentLength = Math.floor(Number(params.contentLength));
    if (!Number.isFinite(contentLength) || contentLength < 1 || contentLength > this.maxUploadBytes) {
      throw new Error(`Invalid multipart part contentLength ${params.contentLength}`);
    }
    const expiresInSec = Math.max(10, Math.min(3600, Math.floor(params.expiresInSec ?? 300)));
    const token = this.signToken({
      op: 'put-part',
      key,
      uploadId,
      partNumber,
      contentLength,
      exp: Date.now() + expiresInSec * 1000,
    });
    return {
      uploadUrl: `/api/upload/local-put/${encodeURIComponent(token)}`,
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      expiresInSec,
    };
  }

  async handleSignedPutPart(
    token: string,
    body: Uint8Array | ReadableStream<Uint8Array> | null,
    contentLength?: string,
  ): Promise<{ key: string; partNumber: number; etag: string }> {
    const payload = this.verifyToken(token, 'put-part');
    const expected = payload?.contentLength;
    if (
      !payload ||
      !payload.key.startsWith('quarantine/') ||
      !payload.uploadId ||
      !SAFE_MULTIPART_ID_RE.test(payload.uploadId) ||
      typeof payload.partNumber !== 'number' ||
      !Number.isSafeInteger(payload.partNumber) ||
      payload.partNumber < 1 ||
      !expected ||
      !Number.isSafeInteger(expected) ||
      expected < 1 ||
      expected > this.maxUploadBytes
    ) {
      throw new Error('INVALID_OR_EXPIRED_UPLOAD_TOKEN');
    }
    if (
      !body ||
      (contentLength !== undefined && Number(contentLength) !== expected) ||
      (body instanceof Uint8Array && body.byteLength !== expected)
    ) {
      throw new Error('CONTENT_LENGTH_MISMATCH');
    }

    const dir = this.resolveMultipartDir(payload.uploadId);
    const dirStat = await stat(dir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      throw new Error('INVALID_OR_EXPIRED_UPLOAD_TOKEN');
    }

    const partPath = this.resolveMultipartPartPath(payload.uploadId, payload.partNumber);
    const inflightKey = `multipart:${payload.uploadId}:${payload.partNumber}`;
    if (this.inflightPutKeys.has(inflightKey)) {
      throw new Error('UPLOAD_IN_PROGRESS');
    }
    this.inflightPutKeys.add(inflightKey);
    const hash = createHash('sha256');
    try {
      const data =
        body instanceof Uint8Array
          ? (hash.update(body), body)
          : checkedChunks(body, expected, (chunk) => hash.update(chunk));
      await writeAtomically(partPath, (temp) => writeFile(temp, data, { flag: 'wx' }));
      return {
        key: payload.key,
        partNumber: payload.partNumber,
        etag: `"${hash.digest('hex')}"`,
      };
    } finally {
      this.inflightPutKeys.delete(inflightKey);
    }
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: MultipartUploadPart[]): Promise<void> {
    const cleanKey = assertSafeKey(key);
    if (!cleanKey.startsWith('quarantine/')) throw new Error('Invalid quarantine key');
    const dir = this.resolveMultipartDir(uploadId);
    const dirStat = await stat(dir).catch(() => null);
    if (!dirStat?.isDirectory()) {
      const err = new Error(`NoSuchUpload: ${uploadId}`);
      err.name = 'NoSuchUpload';
      throw err;
    }
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    if (!sorted.length) {
      const err = new Error('InvalidPart: empty parts list');
      err.name = 'InvalidPart';
      throw err;
    }

    const diskPath = this.resolveDiskPath(cleanKey);
    const inflightDirKey = `multipart:${uploadId}`;
    this.inflightPutKeys.add(inflightDirKey);
    try {
      await writeExclusively(diskPath, async (temp) => {
        const dstFh = await open(temp, 'wx');
        try {
          for (const part of sorted) {
            const partPath = this.resolveMultipartPartPath(uploadId, part.partNumber);
            let actualHash: string;
            try {
              actualHash = await copyFileIntoHandleAndHash(partPath, dstFh);
            } catch (readErr) {
              if ((readErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
                const err = new Error(`InvalidPart: part ${part.partNumber} missing`);
                err.name = 'InvalidPart';
                throw err;
              }
              throw readErr;
            }
            const expectedHash = part.etag.replace(/^"+|"+$/g, '').toLowerCase();
            if (!expectedHash || !safeTokenEqual(actualHash, expectedHash)) {
              const err = new Error(`InvalidPart: part ${part.partNumber} ETag mismatch`);
              err.name = 'InvalidPart';
              throw err;
            }
          }
        } finally {
          await dstFh.close();
        }
      });
    } finally {
      this.inflightPutKeys.delete(inflightDirKey);
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  async abortMultipartUpload(_key: string, uploadId: string): Promise<void> {
    if (!SAFE_MULTIPART_ID_RE.test(String(uploadId || '').trim())) return;
    await rm(this.resolveMultipartDir(uploadId), { recursive: true, force: true }).catch(() => {});
  }

  async handleSignedPut(
    token: string,
    body: Uint8Array | ReadableStream<Uint8Array> | null,
    contentType?: string,
    contentLength?: string,
  ): Promise<string> {
    const payload = this.verifyToken(token, 'put');
    const expected = payload?.contentLength;
    if (!payload || !payload.key.startsWith('quarantine/') || !expected ||
        !Number.isSafeInteger(expected) || expected < 1 || expected > this.maxUploadBytes) {
      throw new Error('INVALID_OR_EXPIRED_UPLOAD_TOKEN');
    }
    if (payload.contentType && contentType && !safeTokenEqual(contentType.split(';')[0]!.trim().toLowerCase(), payload.contentType)) {
      throw new Error('CONTENT_TYPE_MISMATCH');
    }
    if (!body || (contentLength !== undefined && Number(contentLength) !== expected)
        || (body instanceof Uint8Array && body.byteLength !== expected)) {
      throw new Error('CONTENT_LENGTH_MISMATCH');
    }

    const tokenDigest = createHash('sha256').update(token).digest('hex');
    const consumedExp = this.consumedPutTokens.get(tokenDigest);
    if (consumedExp !== undefined) {
      if (consumedExp > Date.now()) {
        throw new Error('UPLOAD_TOKEN_ALREADY_USED');
      }
      this.consumedPutTokens.delete(tokenDigest);
    }
    if (this.inflightPutKeys.has(payload.key)) {
      throw new Error('UPLOAD_IN_PROGRESS');
    }

    const diskPath = this.resolveDiskPath(payload.key);
    try {
      await stat(diskPath);
      throw new Error('UPLOAD_ALREADY_EXISTS');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    this.inflightPutKeys.add(payload.key);
    try {
      const data = body instanceof Uint8Array ? body : checkedChunks(body, expected);
      await writeExclusively(diskPath, temp => writeFile(temp, data, { flag: 'wx' }));
      this.markPutTokenConsumed(tokenDigest, payload.exp);
      return payload.key;
    } finally {
      this.inflightPutKeys.delete(payload.key);
    }
  }

  async inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult> {
    const inspectLimit =
      expectedMime === 'text/plain' || expectedMime === 'text/markdown'
        ? MAGIC_BYTES_INSPECT_BYTES
        : 64;
    const bytes = await this.getObjectBytes(key, inspectLimit);
    if (!bytes) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'storage',
        reason: 'NoSuchKey: local file not found',
        headerHex: '',
      };
    }
    return detectUploadMagicBytes(bytes, expectedMime);
  }

  async promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    _contentType?: string,
    options?: PromoteOptions,
  ): Promise<PromoteResult> {
    const safeSrc = assertSafeKey(quarantineKey);
    if (!safeSrc.startsWith('quarantine/')) throw new Error('Invalid quarantine key');
    const rel = safeSrc.slice('quarantine/'.length);
    const destKey = `approved/${visibility}/${rel}`;
    const srcPath = this.resolveDiskPath(safeSrc);
    const destPath = this.resolveDiskPath(destKey);

    const srcFh = await open(srcPath, 'r');
    try {
      const st = await srcFh.stat();
      if (!st.isFile()) {
        throw new Error(`Quarantine object not found: ${safeSrc}`);
      }
      if (options?.expectedFingerprint && buildFileFingerprint(st) !== options.expectedFingerprint) {
        throw new UploadPreconditionError('Quarantine file modified during verification');
      }

      if (options?.verifiedBytes && options.verifiedBytes.byteLength > 0) {
        await writeAtomically(destPath, temp => writeFile(temp, options.verifiedBytes!, { flag: 'wx' }));
      } else if (options?.expectedSha256) {
        await writeAtomically(destPath, async (temp) => {
          const actualSha256 = await copyFromHandleAndHash(srcFh, temp);
          if (actualSha256 !== options.expectedSha256) {
            throw new UploadPreconditionError('Quarantine file hash mismatch during promotion');
          }
        });
      } else if (options?.deferDelete) {
        await writeAtomically(destPath, temp => copyFile(srcPath, temp));
      } else {
        await srcFh.close();
        await mkdir(dirname(destPath), { recursive: true });
        await rename(srcPath, destPath);
        return {
          key: destKey,
          visibility,
          publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
        };
      }
    } finally {
      await srcFh.close().catch(() => {});
    }

    if (!options?.deferDelete) {
      await rm(srcPath, { force: true }).catch(() => {});
    }

    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async moveApprovedObject(
    key: string,
    visibility: MediaVisibility,
    _contentType?: string,
  ): Promise<PromoteResult> {
    const safeSrc = assertSafeKey(key);
    if (!safeSrc.startsWith('approved/')) throw new Error('Invalid approved key');
    const rest = safeSrc.slice('approved/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) throw new Error('Invalid approved key');
    const destKey = `approved/${visibility}/${rest.slice(slash + 1)}`;
    if (destKey !== safeSrc) {
      const srcPath = this.resolveDiskPath(safeSrc);
      const destPath = this.resolveDiskPath(destKey);
      await mkdir(dirname(destPath), { recursive: true });
      await rename(srcPath, destPath);
    }
    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    try {
      const diskPath = this.resolveDiskPath(key);
      await rm(diskPath, { force: true });
    } catch {
      /* ignore invalid or missing key */
    }
  }

  async createPresignedReadUrl(key: string, expiresInSec = 300): Promise<string> {
    const clean = assertSafeKey(key);
    const safeExpires = Math.max(10, Math.min(3600, Math.floor(expiresInSec)));
    const token = this.signToken({
      op: 'get',
      key: clean,
      exp: Date.now() + safeExpires * 1000,
    });
    return `/api/upload/local-private/${encodeURIComponent(token)}`;
  }

  async putObjectBytes(key: string, bytes: Uint8Array): Promise<void> {
    const clean = assertSafeKey(key);
    if (!clean.startsWith('quarantine/')) throw new Error('Invalid import key');
    const diskPath = this.resolveDiskPath(clean);
    await mkdir(dirname(diskPath), { recursive: true });
    await writeFile(diskPath, bytes);
  }

  async statObject(key: string): Promise<{ sizeBytes: number; mtimeMs: number; fingerprint: string } | null> {
    try {
      const diskPath = this.resolveDiskPath(key);
      const st = await stat(diskPath);
      if (!st.isFile()) return null;
      return {
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        fingerprint: buildFileFingerprint(st),
      };
    } catch {
      return null;
    }
  }

  async openObjectStreamWithMeta(key: string): Promise<ObjectStreamWithMeta | null> {
    try {
      const diskPath = this.resolveDiskPath(key);
      const file = await open(diskPath, 'r');
      let st: Stats;
      try {
        st = await file.stat();
        if (!st.isFile()) {
          await file.close();
          return null;
        }
      } catch (err) {
        await file.close().catch(() => {});
        throw err;
      }
      // The Web stream counts chunks by default, while the file stream's watermark counts bytes.
      const stream = Readable.toWeb(file.createReadStream(), { strategy: { highWaterMark: 1 } }) as ReadableStream<Uint8Array>;
      return {
        stream,
        sizeBytes: st.size,
        fingerprint: buildFileFingerprint(st),
      };
    } catch {
      return null;
    }
  }

  async openObjectStream(
    key: string,
    range?: { start: number; end: number },
  ): Promise<ReadableStream<Uint8Array> | null> {
    if (!range) {
      return (await this.openObjectStreamWithMeta(key))?.stream ?? null;
    }
    try {
      const diskPath = this.resolveDiskPath(key);
      const file = await open(diskPath, 'r');
      try {
        const st = await file.stat();
        if (!st.isFile()) {
          await file.close();
          return null;
        }
      } catch (err) {
        await file.close().catch(() => {});
        throw err;
      }
      return Readable.toWeb(
        file.createReadStream({ start: range.start, end: range.end }),
        { strategy: { highWaterMark: 1 } },
      ) as ReadableStream<Uint8Array>;
    } catch {
      return null;
    }
  }

  async getObjectBytesWithMeta(key: string, maxBytes?: number): Promise<ObjectBytesWithMeta | null> {
    try {
      const diskPath = this.resolveDiskPath(key);
      const fh = await open(diskPath, 'r');
      try {
        const st = await fh.stat();
        if (!st.isFile()) return null;
        const limit = typeof maxBytes === 'number' && maxBytes > 0 ? Math.min(st.size, Math.floor(maxBytes)) : st.size;
        const buf = Buffer.alloc(limit);
        const { bytesRead } = await fh.read(buf, 0, limit, 0);
        return {
          bytes: buf.subarray(0, bytesRead),
          sizeBytes: st.size,
          fingerprint: buildFileFingerprint(st),
        };
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }

  async getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null> {
    return (await this.getObjectBytesWithMeta(key, maxBytes))?.bytes ?? null;
  }
}
