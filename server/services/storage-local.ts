/**
 * Local Disk Storage Adapter (`STORAGE_DRIVER=local`)
 * Implements the full `StorageService` contract using HMAC-SHA256 signed upload/read tokens
 * served via `/api/upload/local-put/:token`, `/api/upload/local-private/:token`, and `/api/upload/local-public/*`.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { MAX_ATTACHMENT_SIZE_BYTES } from '../../shared/constants';
import { safeTokenEqual } from './password';
import {
  ALLOWED_UPLOAD_MIMES,
  buildQuarantineKey,
  detectUploadMagicBytes,
  extForMime,
  type AllowedImageMime,
  type MagicBytesResult,
  type MediaVisibility,
  type PresignedUploadParams,
  type PresignedUploadResult,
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
  op: 'put' | 'get';
  key: string;
  contentType?: string;
  contentLength?: number;
  exp: number;
}

const SAFE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,511}$/;

function assertSafeKey(key: string): string {
  const clean = String(key || '').trim();
  if (!clean || !SAFE_KEY_RE.test(clean) || clean.includes('..') || clean.includes('//') || clean.endsWith('/')) {
    throw new Error('Invalid local storage key');
  }
  return clean;
}

export class LocalDiskStorageService implements StorageService {
  readonly rootDir: string;
  private readonly secret: string;
  private readonly publicBasePath: string;
  private readonly maxUploadBytes: number;

  constructor(config: LocalStorageConfig) {
    this.rootDir = resolve(config.rootDir || 'data/uploads');
    this.secret = config.secret && config.secret.length >= 16
      ? config.secret
      : randomBytes(32).toString('hex');
    this.publicBasePath = (config.publicBasePath ?? '/api/upload/local-public').replace(/\/+$/, '');
    this.maxUploadBytes = config.maxUploadBytes ?? MAX_ATTACHMENT_SIZE_BYTES;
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

  verifyToken(token: string, expectedOp: 'put' | 'get'): LocalSignedTokenPayload | null {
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

  async handleSignedPut(token: string, bytes: Uint8Array, contentType?: string): Promise<string> {
    const payload = this.verifyToken(token, 'put');
    if (!payload) throw new Error('INVALID_OR_EXPIRED_UPLOAD_TOKEN');
    if (payload.contentLength && bytes.byteLength !== payload.contentLength) {
      throw new Error('CONTENT_LENGTH_MISMATCH');
    }
    if (payload.contentType && contentType && !safeTokenEqual(contentType.split(';')[0]!.trim().toLowerCase(), payload.contentType)) {
      throw new Error('CONTENT_TYPE_MISMATCH');
    }
    const diskPath = this.resolveDiskPath(payload.key);
    await mkdir(dirname(diskPath), { recursive: true });
    await writeFile(diskPath, bytes);
    return payload.key;
  }

  async inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult> {
    const bytes = await this.getObjectBytes(key, 64);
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
    _contentType?: AllowedImageMime,
    options?: { deferDelete?: boolean },
  ): Promise<PromoteResult> {
    const safeSrc = assertSafeKey(quarantineKey);
    if (!safeSrc.startsWith('quarantine/')) throw new Error('Invalid quarantine key');
    const rel = safeSrc.slice('quarantine/'.length);
    const destKey = `approved/${visibility}/${rel}`;
    const srcPath = this.resolveDiskPath(safeSrc);
    const destPath = this.resolveDiskPath(destKey);
    await mkdir(dirname(destPath), { recursive: true });
    if (options?.deferDelete) {
      const bytes = await this.getObjectBytes(safeSrc);
      if (!bytes) throw new Error('Quarantine object missing');
      await writeFile(destPath, bytes);
    } else {
      await rename(srcPath, destPath);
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

  async getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null> {
    try {
      const diskPath = this.resolveDiskPath(key);
      const st = await stat(diskPath);
      if (!st.isFile()) return null;
      const limit = typeof maxBytes === 'number' && maxBytes > 0 ? Math.min(st.size, Math.floor(maxBytes)) : st.size;
      const fh = await open(diskPath, 'r');
      try {
        const buf = Buffer.alloc(limit);
        const { bytesRead } = await fh.read(buf, 0, limit, 0);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }
}
