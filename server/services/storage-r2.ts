/**
 * S3-Compatible Cloudflare R2 Object Storage Service (Cardien v2.0)
 *
 * Implements the quarantine-first upload lifecycle:
 * 1. `createPresignedUploadUrl()` -> short-lived (60s) PUT URL into `quarantine/{yyyy}/{mm}/{uuid}.{ext}`
 * 2. `inspectObjectMagicBytes()` -> Range fetch (`bytes=0-15`) validating true JPEG/PNG/WebP/GIF headers,
 *    strictly rejecting SVG, HTML, JS, XML, and unknown files
 * 3. `promoteFromQuarantine()` -> copies verified image to `approved/public/...` or `approved/private/...`
 *    and deletes the quarantine copy
 * 4. `createPresignedReadUrl()` -> 5-minute private read URL for private posts & admin review preview
 * 5. `deleteObject()` -> removes rejected/expired media objects
 *
 * Provides `MemoryStorageService` implementing `StorageService` for hermetic testing without live R2 creds.
 */

import { randomUUID } from 'node:crypto';
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import {
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_UPLOAD_MIME_TYPES,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
  UPLOAD_MIME_TO_EXT,
} from '../../shared/constants';

export type AllowedImageMime = 'image/webp' | 'image/jpeg' | 'image/png' | 'image/gif';
export type AllowedUploadMime = (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];
export type MediaVisibility = 'public' | 'private';

export const ALLOWED_IMAGE_MIMES: ReadonlySet<string> = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);
export const ALLOWED_UPLOAD_MIMES: ReadonlySet<string> = new Set<string>(ALLOWED_UPLOAD_MIME_TYPES);

const MIME_TO_EXT: Record<string, string> = UPLOAD_MIME_TO_EXT;

export function extForMime(mime: string): string {
  return MIME_TO_EXT[mime.toLowerCase()] ?? 'bin';
}

const ALLOWED_EXTS = new Set([
  'webp', 'jpg', 'jpeg', 'png', 'gif',
  'mp3', 'ogg', 'wav', 'weba', 'm4a',
  'mp4', 'webm',
  'pdf', 'zip', 'txt', 'md',
]);

export const MIN_UPLOAD_BYTES = 1;
export const DEFAULT_MAX_UPLOAD_BYTES = MAX_ATTACHMENT_SIZE_BYTES; // 1 GiB storage ceiling
export const DEFAULT_UPLOAD_EXPIRES_SEC = 60;
export const DEFAULT_READ_EXPIRES_SEC = 300;

export interface R2StorageConfig {
  endpoint: string;
  /** 可选：后端内部直连 S3 的内网端点（如 http://127.0.0.1:9000），预签名 URL 仍使用公网 `endpoint`。 */
  internalEndpoint?: string;
  region?: string;
  forcePathStyle?: boolean;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** 可选的公开 CDN 源（如 `https://img.yourdomain.com`） serving `approved/public/*`. */
  publicCdnOrigin?: string;
  /** Maximum permitted single-object size in bytes (default 1 GiB). */
  maxUploadBytes?: number;
  /** Optional custom S3Client instance (useful for advanced mocking). */
  s3Client?: S3Client;
}

export interface PresignedUploadParams {
  /** Optional quarantine key; if omitted, auto-generated under `quarantine/{yyyy}/{mm}/{uuid}.{ext}`. */
  key?: string;
  contentType: string;
  contentLength: number;
  /** Expiration in seconds (default 60). */
  expiresInSec?: number;
}

export interface PresignedUploadResult {
  key: string;
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresInSec: number;
}

export interface MagicBytesResult {
  valid: boolean;
  detectedMime: string | null;
  /**
   * 失败归因（仅 valid=false 时有意义）：
   * - `content`  已成功读到字节，但文件头不是真图片/允许媒体（SVG/HTML/JS/伪装扩展名等）——属于内容问题，可硬拦截；
   * - `storage`  存储层读取失败（网络抖动 / 鉴权 / Range 不支持 / 对象尚未可见 / 对象缺失）——属于基础设施问题，
   *              绝不能当成"这不是图片"，否则真实图片会被误判并被误删。
   * 未提供时按 `content` 保守处理（fail-closed）。
   */
  failureKind?: 'content' | 'storage';
  reason?: string;
  headerHex: string;
}

export interface PromoteResult {
  key: string;
  visibility: MediaVisibility;
  /** Public CDN URL when `visibility === 'public'` and CDN origin is configured; always `null` for `private`. */
  publicUrl: string | null;
}

export interface StorageService {
  createPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult>;
  inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult>;
  /** Stream attachment data without allocating a buffer the size of the object. */
  openObjectStream(key: string): Promise<ReadableStream<Uint8Array> | null>;
  promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    contentType?: string,
    options?: { deferDelete?: boolean },
  ): Promise<PromoteResult>;
  deleteObject(key: string): Promise<void>;
  createPresignedReadUrl(key: string, expiresInSec?: number): Promise<string>;
  getPublicUrl(key: string): string | null;
  getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null>;
  /** Server-side import path used by migrations; keys must be quarantine keys. */
  putObjectBytes?(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /**
   * 在 `approved/public/` 与 `approved/private/` 之间迁移已转正对象。
   * 帖子改为「仅自己 / 指定可见」时必须把附带图片移出公开 CDN 目录，否则旧公开链接仍可访问。
   */
  moveApprovedObject?(
    key: string,
    visibility: MediaVisibility,
    contentType?: string,
  ): Promise<PromoteResult>;
}

const SAFE_STORAGE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,511}$/;

/** Magic Bytes 头部读取的重试次数与退避（仅在存储层异常时触发，避免瞬时抖动造成误判） */
const MAGIC_READ_ATTEMPTS = 3;
const MAGIC_READ_BACKOFF_MS = [120, 300];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 对象不存在属于确定性结果：既不是"图片有问题"，也不值得重试（可传错误对象或错误文案） */
export function isObjectNotFoundError(err: unknown): boolean {
  const e =
    typeof err === 'string'
      ? { name: '', message: err, $metadata: undefined as { httpStatusCode?: number } | undefined }
      : (err as { name?: string; message?: string; $metadata?: { httpStatusCode?: number } });
  const name = String(e?.name ?? '');
  const message = String(e?.message ?? '');
  return (
    name === 'NoSuchKey' ||
    name === 'NotFound' ||
    e?.$metadata?.httpStatusCode === 404 ||
    /no such key|not found|nosuchkey|does not exist/i.test(message)
  );
}

function isSafeStorageKey(key: string): boolean {
  if (!key || key.length > 512) return false;
  if (!SAFE_STORAGE_KEY_RE.test(key)) return false;
  if (key.includes('..') || key.includes('//') || key.includes('/./')) return false;
  if (key.endsWith('/') || key.endsWith('/.')) return false;
  return true;
}

function encodeStorageKeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function encodeCopySource(bucket: string, key: string): string {
  return `${bucket}/${encodeStorageKeyPath(key)}`;
}

/**
 * Builds a canonical quarantine storage key: `quarantine/{yyyy}/{mm}/{uuid}.{ext}`.
 */
export function buildQuarantineKey(
  ext = 'webp',
  now: Date = new Date(),
  id: string = randomUUID(),
): string {
  const cleanExt = ext.toLowerCase().replace(/^\.+/, '');
  const safeExt = ALLOWED_EXTS.has(cleanExt) ? (cleanExt === 'jpeg' ? 'jpg' : cleanExt) : 'webp';
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');
  return `quarantine/${yyyy}/${mm}/${safeId || randomUUID()}.${safeExt}`;
}

/**
 * Validates raw file leading bytes (first 16 bytes) against true binary image signatures.
 * Strictly accepts ONLY JPEG, PNG, WebP, and GIF; rejects SVG, XML, HTML, JS, and unknown payloads.
 */
export function detectImageMagicBytes(bytes: Uint8Array): MagicBytesResult {
  const slice = bytes.subarray(0, 16);
  const headerHex = Buffer.from(slice).toString('hex');

  if (slice.length < 4) {
    return {
      valid: false,
      detectedMime: null,
      failureKind: 'content',
      reason: 'File too small to contain a valid image signature',
      headerHex,
    };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    slice.length >= 8 &&
    slice[0] === 0x89 &&
    slice[1] === 0x50 &&
    slice[2] === 0x4e &&
    slice[3] === 0x47 &&
    slice[4] === 0x0d &&
    slice[5] === 0x0a &&
    slice[6] === 0x1a &&
    slice[7] === 0x0a
  ) {
    return { valid: true, detectedMime: 'image/png', headerHex };
  }

  // JPEG: FF D8 FF
  if (slice[0] === 0xff && slice[1] === 0xd8 && slice[2] === 0xff) {
    return { valid: true, detectedMime: 'image/jpeg', headerHex };
  }

  // GIF: GIF87a or GIF89a
  if (
    slice.length >= 6 &&
    slice[0] === 0x47 && // G
    slice[1] === 0x49 && // I
    slice[2] === 0x46 && // F
    slice[3] === 0x38 && // 8
    (slice[4] === 0x37 || slice[4] === 0x39) && // 7 or 9
    slice[5] === 0x61 // a
  ) {
    return { valid: true, detectedMime: 'image/gif', headerHex };
  }

  // WebP: RIFF....WEBP
  if (
    slice.length >= 12 &&
    slice[0] === 0x52 && // R
    slice[1] === 0x49 && // I
    slice[2] === 0x46 && // F
    slice[3] === 0x46 && // F
    slice[8] === 0x57 && // W
    slice[9] === 0x45 && // E
    slice[10] === 0x42 && // B
    slice[11] === 0x50 // P
  ) {
    return { valid: true, detectedMime: 'image/webp', headerHex };
  }

  // Explicitly diagnose dangerous text-based disguises (SVG/XML/HTML/JS)
  // Strip optional UTF-8 BOM (EF BB BF) and leading whitespace
  let offset = 0;
  if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) {
    offset = 3;
  }
  const asciiPrefix = Buffer.from(slice.subarray(offset)).toString('utf8').trimStart().toLowerCase();

  if (asciiPrefix.startsWith('<svg') || asciiPrefix.startsWith('<?xml')) {
    return {
      valid: false,
      detectedMime: null,
      failureKind: 'content',
      reason: 'SVG/XML files are strictly prohibited',
      headerHex,
    };
  }
  if (
    asciiPrefix.startsWith('<!doc') ||
    asciiPrefix.startsWith('<html') ||
    asciiPrefix.startsWith('<scr') ||
    asciiPrefix.startsWith('<body') ||
    asciiPrefix.startsWith('<head') ||
    asciiPrefix.startsWith('<ifr')
  ) {
    return {
      valid: false,
      detectedMime: null,
      failureKind: 'content',
      reason: 'HTML/script content is strictly prohibited',
      headerHex,
    };
  }
  if (
    asciiPrefix.startsWith('function') ||
    asciiPrefix.startsWith('import ') ||
    asciiPrefix.startsWith('export ') ||
    asciiPrefix.startsWith('const ') ||
    asciiPrefix.startsWith('let ') ||
    asciiPrefix.startsWith('var ') ||
    asciiPrefix.startsWith('#!')
  ) {
    return {
      valid: false,
      detectedMime: null,
      failureKind: 'content',
      reason: 'Executable or script content is strictly prohibited',
      headerHex,
    };
  }

  return {
    valid: false,
    detectedMime: null,
    failureKind: 'content',
    reason: 'Unsupported or unrecognized image signature',
    headerHex,
  };
}

/**
 * Validates raw file leading bytes for all allowed upload types (images, audio, video, pdf/zip/text).
 * Always blocks SVG, HTML, XML, JS, and executable PE/ELF binaries.
 */
export function detectUploadMagicBytes(bytes: Uint8Array, expectedMime?: string): MagicBytesResult {
  const mime = String(expectedMime ?? '').trim().toLowerCase();
  if (!mime || ALLOWED_IMAGE_MIMES.has(mime)) {
    return detectImageMagicBytes(bytes);
  }
  const slice = bytes.subarray(0, 32);
  const headerHex = Buffer.from(slice.subarray(0, 16)).toString('hex');
  if (slice.length === 0) {
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Empty file', headerHex };
  }

  // Always block executable binaries (MZ / ELF / Mach-O) and dangerous markup
  if ((slice[0] === 0x4d && slice[1] === 0x5a) || (slice[0] === 0x7f && slice[1] === 0x45 && slice[2] === 0x4c && slice[3] === 0x46)) {
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Executable binaries are prohibited', headerHex };
  }
  const imgCheck = detectImageMagicBytes(slice);
  if (imgCheck.reason && /prohibited/i.test(imgCheck.reason)) {
    return imgCheck;
  }

  if (mime === 'application/pdf') {
    if (slice.length >= 5 && Buffer.from(slice.subarray(0, 5)).toString('ascii') === '%PDF-') {
      return { valid: true, detectedMime: 'application/pdf', headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid PDF header', headerHex };
  }
  if (mime === 'application/zip') {
    if (slice.length >= 4 && slice[0] === 0x50 && slice[1] === 0x4b && (slice[2] === 0x03 || slice[2] === 0x05 || slice[2] === 0x07)) {
      return { valid: true, detectedMime: 'application/zip', headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid ZIP signature', headerHex };
  }
  if (mime === 'audio/mpeg') {
    const isId3 = slice.length >= 3 && slice[0] === 0x49 && slice[1] === 0x44 && slice[2] === 0x33;
    const isFrameSync = slice.length >= 2 && slice[0] === 0xff && (slice[1]! & 0xe0) === 0xe0;
    if (isId3 || isFrameSync) return { valid: true, detectedMime: 'audio/mpeg', headerHex };
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid MP3 signature', headerHex };
  }
  if (mime === 'audio/ogg') {
    if (slice.length >= 4 && Buffer.from(slice.subarray(0, 4)).toString('ascii') === 'OggS') {
      return { valid: true, detectedMime: 'audio/ogg', headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid OGG signature', headerHex };
  }
  if (mime === 'audio/wav') {
    if (slice.length >= 12 && Buffer.from(slice.subarray(0, 4)).toString('ascii') === 'RIFF' && Buffer.from(slice.subarray(8, 12)).toString('ascii') === 'WAVE') {
      return { valid: true, detectedMime: 'audio/wav', headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid WAV signature', headerHex };
  }
  if (mime === 'video/mp4' || mime === 'audio/mp4') {
    if (slice.length >= 8 && Buffer.from(slice.subarray(4, 8)).toString('ascii') === 'ftyp') {
      return { valid: true, detectedMime: mime, headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid MP4/M4A signature', headerHex };
  }
  if (mime === 'video/webm' || mime === 'audio/webm') {
    if (slice.length >= 4 && slice[0] === 0x1a && slice[1] === 0x45 && slice[2] === 0xdf && slice[3] === 0xa3) {
      return { valid: true, detectedMime: mime, headerHex };
    }
    return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Invalid WebM signature', headerHex };
  }
  if (mime === 'text/plain' || mime === 'text/markdown') {
    for (let i = 0; i < Math.min(slice.length, 32); i++) {
      if (slice[i] === 0x00) {
        return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Binary NUL bytes not allowed in text attachment', headerHex };
      }
    }
    return { valid: true, detectedMime: mime, headerHex };
  }
  return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Unsupported attachment signature', headerHex };
}

async function readBoundedAsyncIterable(
  iterable: AsyncIterable<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of iterable) {
    const buf = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
    chunks.push(buf);
    total += buf.length;
    if (maxBytes !== undefined && total >= maxBytes) break;
  }
  const merged = Buffer.concat(chunks);
  return maxBytes !== undefined && merged.length > maxBytes
    ? merged.subarray(0, maxBytes)
    : merged;
}

async function readBoundedWebStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let cancelledEarly = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        chunks.push(buf);
        total += buf.length;
        if (maxBytes !== undefined && total >= maxBytes) {
          cancelledEarly = true;
          break;
        }
      }
    }
  } finally {
    if (cancelledEarly) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
  const merged = Buffer.concat(chunks);
  return maxBytes !== undefined && merged.length > maxBytes
    ? merged.subarray(0, maxBytes)
    : merged;
}

async function bodyToUint8Array(body: unknown, maxBytes?: number): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) {
    return maxBytes !== undefined && body.length > maxBytes ? body.subarray(0, maxBytes) : body;
  }

  const obj = body as {
    transformToByteArray?: () => Promise<Uint8Array>;
    transformToWebStream?: () => ReadableStream<Uint8Array>;
    [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
  };

  if (maxBytes !== undefined) {
    if (typeof obj[Symbol.asyncIterator] === 'function') {
      return readBoundedAsyncIterable(obj as AsyncIterable<Uint8Array>, maxBytes);
    }
    if (typeof obj.transformToWebStream === 'function') {
      return readBoundedWebStream(obj.transformToWebStream(), maxBytes);
    }
  }

  if (typeof obj.transformToByteArray === 'function') {
    const arr = await obj.transformToByteArray();
    return maxBytes !== undefined && arr.length > maxBytes ? arr.subarray(0, maxBytes) : arr;
  }

  if (typeof obj[Symbol.asyncIterator] === 'function') {
    return readBoundedAsyncIterable(obj as AsyncIterable<Uint8Array>, maxBytes);
  }

  if (typeof obj.transformToWebStream === 'function') {
    return readBoundedWebStream(obj.transformToWebStream(), maxBytes);
  }

  return new Uint8Array(0);
}

function validateUploadParams(
  params: PresignedUploadParams,
  maxUploadBytes: number,
): { key: string; contentType: string; contentLength: number; expiresInSec: number } {
  const mime = String(params.contentType || '').trim().toLowerCase();
  if (!ALLOWED_UPLOAD_MIMES.has(mime)) {
    throw new Error(`Unsupported or forbidden MIME type: ${params.contentType}`);
  }
  const minBytes = ALLOWED_IMAGE_MIMES.has(mime) ? 12 : MIN_UPLOAD_BYTES;
  const maxBytes = ALLOWED_IMAGE_MIMES.has(mime)
    ? Math.min(maxUploadBytes, MAX_IMAGE_SIZE_BYTES)
    : maxUploadBytes;
  const contentLength = Math.floor(Number(params.contentLength));
  if (
    !Number.isFinite(contentLength) ||
    contentLength < minBytes ||
    contentLength > maxBytes
  ) {
    throw new Error(
      `Invalid contentLength ${params.contentLength}: must be between ${minBytes} and ${maxBytes} bytes`,
    );
  }

  const key = params.key ? params.key.trim() : buildQuarantineKey(extForMime(mime));
  if (!isSafeStorageKey(key) || !key.startsWith('quarantine/')) {
    throw new Error('Presigned upload key must reside safely under quarantine/');
  }
  const lastSlash = key.lastIndexOf('/');
  const lastDot = key.lastIndexOf('.');
  const ext = lastDot > lastSlash ? key.slice(lastDot + 1).toLowerCase() : '';
  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error(`Unsupported or forbidden file extension: ${ext || '(none)'}`);
  }

  const expiresInSec = Math.max(
    10,
    Math.min(600, Math.floor(params.expiresInSec ?? DEFAULT_UPLOAD_EXPIRES_SEC)),
  );

  return { key, contentType: mime, contentLength, expiresInSec };
}

function buildApprovedKey(quarantineKey: string, visibility: MediaVisibility): string {
  if (!isSafeStorageKey(quarantineKey) || !quarantineKey.startsWith('quarantine/')) {
    throw new Error('promoteFromQuarantine requires a valid quarantine/ key');
  }
  const relative = quarantineKey.slice('quarantine/'.length);
  if (!relative || relative.startsWith('/')) {
    throw new Error('Invalid quarantine object key');
  }
  return `approved/${visibility}/${relative}`;
}

/** `approved/{visibility}/{relative}` → 目标可见性下的新 key（源 key 非法时抛错） */
function buildMovedApprovedKey(approvedKey: string, visibility: MediaVisibility): string {
  if (!isSafeStorageKey(approvedKey) || !approvedKey.startsWith('approved/')) {
    throw new Error('moveApprovedObject requires a valid approved/ key');
  }
  const rest = approvedKey.slice('approved/'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) {
    throw new Error('Invalid approved object key');
  }
  const relative = rest.slice(slash + 1);
  if (!relative || relative.startsWith('/')) {
    throw new Error('Invalid approved object key');
  }
  return `approved/${visibility}/${relative}`;
}

/**
 * Production S3-compatible Cloudflare R2 storage service.
 */
export class R2StorageService implements StorageService {
  private readonly client: S3Client;
  private readonly presignClient: S3Client;
  private readonly bucket: string;
  private readonly publicCdnOrigin: string | null;
  private readonly maxUploadBytes: number;

  constructor(config: R2StorageConfig) {
    this.bucket = config.bucket;
    this.publicCdnOrigin = config.publicCdnOrigin
      ? config.publicCdnOrigin.trim().replace(/\/+$/, '')
      : null;
    this.maxUploadBytes = config.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    const internalEp = config.internalEndpoint?.trim();
    const region = config.region?.trim() || 'auto';
    const forcePathStyle = config.forcePathStyle ?? true;
    this.presignClient =
      config.s3Client ??
      new S3Client({
        region,
        endpoint: config.endpoint,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        },
        forcePathStyle,
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
      });
    this.client =
      config.s3Client ??
      (internalEp && internalEp !== config.endpoint.trim()
        ? new S3Client({
            region,
            endpoint: internalEp,
            credentials: {
              accessKeyId: config.accessKeyId,
              secretAccessKey: config.secretAccessKey,
            },
            forcePathStyle,
            requestChecksumCalculation: 'WHEN_REQUIRED',
            responseChecksumValidation: 'WHEN_REQUIRED',
          })
        : this.presignClient);
  }

  getPublicUrl(key: string): string | null {
    if (!this.publicCdnOrigin) return null;
    if (!isSafeStorageKey(key) || !key.startsWith('approved/public/')) return null;
    return `${this.publicCdnOrigin}/${encodeStorageKeyPath(key)}`;
  }

  async createPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult> {
    const validated = validateUploadParams(params, this.maxUploadBytes);

    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: validated.key,
      ContentType: validated.contentType,
      ContentLength: validated.contentLength,
    });

    const uploadUrl = await getSignedUrl(this.presignClient, cmd, {
      expiresIn: validated.expiresInSec,
      signableHeaders: new Set(['content-type', 'content-length', 'host']),
    });

    return {
      key: validated.key,
      uploadUrl,
      method: 'PUT',
      headers: {
        'Content-Type': validated.contentType,
      },
      expiresInSec: validated.expiresInSec,
    };
  }

  async inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult> {
    if (!isSafeStorageKey(key)) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'storage',
        reason: 'Invalid storage key',
        headerHex: '',
      };
    }

    let lastError = 'Failed to read object header';
    for (let attempt = 0; attempt < MAGIC_READ_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(MAGIC_READ_BACKOFF_MS[attempt - 1] ?? 300);
      try {
        const res = await this.client.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Range: 'bytes=0-31',
          }),
        );
        const bytes = await bodyToUint8Array(res.Body, 32);
        if (bytes.byteLength >= 4) return detectUploadMagicBytes(bytes, expectedMime);
        if (bytes.byteLength > 0) {
          /* 非空但不足 4 字节：用兜底整对象限长读取确认真实长度，避免 1-3 字节伪造文件绕过 Magic Bytes 拦截 */
          const fullHead = await this.getObjectBytes(key, 32);
          if (fullHead && fullHead.byteLength > 0) {
            return detectUploadMagicBytes(fullHead, expectedMime);
          }
        }
        /* 读到 0 字节或兜底读取失败：属于存储层问题 */
        lastError = `Object header read returned only ${bytes.byteLength} byte(s)`;
        break;
      } catch (err) {
        const e = err as { name?: string; message?: string };
        const message = e instanceof Error || e?.message ? String(e.message) : 'Failed to read object header';
        const name = e?.name && e.name !== 'Error' ? `${e.name}: ` : '';
        lastError = `${name}${message}`;
        /* 对象不存在属于确定性结果，重试无意义 */
        if (isObjectNotFoundError(err)) break;
      }
    }

    /* 兜底：部分 S3 兼容存储不支持 Range 或代理层吞掉 Range，退回限长整对象读取 */
    const fallback = await this.getObjectBytes(key, 32);
    if (fallback && fallback.byteLength > 0) return detectUploadMagicBytes(fallback, expectedMime);

    return {
      valid: false,
      detectedMime: null,
      failureKind: 'storage',
      reason: lastError,
      headerHex: '',
    };
  }

  async promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    contentType?: string,
    options?: { deferDelete?: boolean },
  ): Promise<PromoteResult> {
    const destKey = buildApprovedKey(quarantineKey, visibility);
    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';

    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: encodeCopySource(this.bucket, quarantineKey),
        Key: destKey,
        MetadataDirective: 'REPLACE',
        ContentType: verifiedMime,
        CacheControl:
          visibility === 'public'
            ? 'public, max-age=31536000, immutable'
            : 'private, no-store',
      }),
    );

    if (!options?.deferDelete) {
      try {
        await this.client.send(
          new DeleteObjectCommand({
            Bucket: this.bucket,
            Key: quarantineKey,
          }),
        );
      } catch (err) {
        console.warn(
          `[storage-r2] Failed to delete quarantine object "${quarantineKey}" after promoting to "${destKey}":`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    if (!isSafeStorageKey(key)) return;
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
  }

  async moveApprovedObject(
    key: string,
    visibility: MediaVisibility,
    contentType?: string,
  ): Promise<PromoteResult> {
    const destKey = buildMovedApprovedKey(key, visibility);
    if (destKey === key) {
      return {
        key,
        visibility,
        publicUrl: visibility === 'public' ? this.getPublicUrl(key) : null,
      };
    }

    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';

    await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: encodeCopySource(this.bucket, key),
        Key: destKey,
        MetadataDirective: 'REPLACE',
        ContentType: verifiedMime,
        CacheControl:
          visibility === 'public'
            ? 'public, max-age=31536000, immutable'
            : 'private, no-store',
      }),
    );

    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: key,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[storage-r2] Failed to delete source object "${key}" after moving to "${destKey}":`,
        msg,
      );
      if (key.startsWith('approved/public/') && visibility !== 'public') {
        throw new Error(`Failed to remove public object "${key}" after moving to private: ${msg}`);
      }
    }

    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async createPresignedReadUrl(
    key: string,
    expiresInSec: number = DEFAULT_READ_EXPIRES_SEC,
  ): Promise<string> {
    if (!isSafeStorageKey(key)) {
      throw new Error('Invalid storage key');
    }
    const safeExpires = Math.max(10, Math.min(3600, Math.floor(expiresInSec)));
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });
    return getSignedUrl(this.presignClient, cmd, { expiresIn: safeExpires });
  }

  async openObjectStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    if (!isSafeStorageKey(key)) return null;
    try {
      const res = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }));
      const body = res.Body as {
        transformToWebStream?: () => ReadableStream<Uint8Array>;
        [Symbol.asyncIterator]?: () => AsyncIterator<Uint8Array>;
      } | undefined;
      if (typeof body?.[Symbol.asyncIterator] === 'function') {
        const iterable = body as AsyncIterable<Uint8Array>;
        const iterator = iterable[Symbol.asyncIterator]();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel() {
            await iterator.return?.();
          },
        });
      }
      return body?.transformToWebStream?.() ?? null;
    } catch {
      return null;
    }
  }

  async putObjectBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    if (!isSafeStorageKey(key) || !key.startsWith('quarantine/')) throw new Error('Invalid import key');
    if (bytes.byteLength <= 0 || bytes.byteLength > this.maxUploadBytes) {
      throw new Error(
        `Invalid object size ${bytes.byteLength}: must be between 1 and ${this.maxUploadBytes} bytes`,
      );
    }
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }));
  }

  async getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null> {
    if (!isSafeStorageKey(key)) return null;
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range:
            typeof maxBytes === 'number' && maxBytes > 0
              ? `bytes=0-${Math.floor(maxBytes) - 1}`
              : undefined,
        }),
      );
      return await bodyToUint8Array(res.Body, maxBytes);
    } catch {
      return null;
    }
  }
}

interface StoredMemoryObject {
  bytes: Uint8Array;
  contentType: string;
}

/**
 * In-memory `StorageService` for local development and hermetic unit/integration testing
 * without requiring live Cloudflare R2 credentials.
 */
export class MemoryStorageService implements StorageService {
  private readonly objects = new Map<string, StoredMemoryObject>();
  private readonly publicCdnOrigin: string;
  private readonly maxUploadBytes: number;

  constructor(options: { publicCdnOrigin?: string; maxUploadBytes?: number } = {}) {
    this.publicCdnOrigin = (options.publicCdnOrigin ?? 'https://img.local.test').replace(/\/+$/, '');
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  /** Test helper: simulate a client completing a PUT upload directly into the mock bucket. */
  putTestObject(key: string, bytes: Uint8Array | Buffer | string, contentType = 'image/webp'): void {
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : new Uint8Array(bytes);
    this.objects.set(key, { bytes: data, contentType });
  }

  /** Test helper: check whether a key currently exists in the mock bucket. */
  hasObject(key: string): boolean {
    return this.objects.has(key);
  }

  /** Test helper: list all stored keys. */
  listKeys(): string[] {
    return [...this.objects.keys()];
  }

  clear(): void {
    this.objects.clear();
  }

  getPublicUrl(key: string): string | null {
    if (!isSafeStorageKey(key) || !key.startsWith('approved/public/')) return null;
    return `${this.publicCdnOrigin}/${encodeStorageKeyPath(key)}`;
  }

  async createPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult> {
    const validated = validateUploadParams(params, this.maxUploadBytes);
    const encodedKey = encodeURIComponent(validated.key);
    return {
      key: validated.key,
      uploadUrl: `https://r2-mock.local.test/upload?key=${encodedKey}&expires=${validated.expiresInSec}`,
      method: 'PUT',
      headers: {
        'Content-Type': validated.contentType,
      },
      expiresInSec: validated.expiresInSec,
    };
  }

  async inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult> {
    if (!isSafeStorageKey(key)) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'storage',
        reason: 'Invalid storage key',
        headerHex: '',
      };
    }
    const obj = this.objects.get(key);
    if (!obj) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'storage',
        reason: 'Object not found in storage',
        headerHex: '',
      };
    }
    return detectUploadMagicBytes(obj.bytes.subarray(0, 32), expectedMime);
  }

  async promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    contentType?: string,
    options?: { deferDelete?: boolean },
  ): Promise<PromoteResult> {
    const destKey = buildApprovedKey(quarantineKey, visibility);
    const existing = this.objects.get(quarantineKey);
    if (!existing) {
      throw new Error(`Quarantine object not found: ${quarantineKey}`);
    }
    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';
    this.objects.set(destKey, {
      bytes: new Uint8Array(existing.bytes),
      contentType: verifiedMime,
    });
    if (!options?.deferDelete) {
      this.objects.delete(quarantineKey);
    }

    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    if (!isSafeStorageKey(key)) return;
    this.objects.delete(key);
  }

  async moveApprovedObject(
    key: string,
    visibility: MediaVisibility,
    contentType?: string,
  ): Promise<PromoteResult> {
    const destKey = buildMovedApprovedKey(key, visibility);
    if (destKey === key) {
      return {
        key,
        visibility,
        publicUrl: visibility === 'public' ? this.getPublicUrl(key) : null,
      };
    }
    const existing = this.objects.get(key);
    if (!existing) {
      throw new Error(`Approved object not found: ${key}`);
    }
    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';
    this.objects.set(destKey, {
      bytes: new Uint8Array(existing.bytes),
      contentType: verifiedMime,
    });
    this.objects.delete(key);

    return {
      key: destKey,
      visibility,
      publicUrl: visibility === 'public' ? this.getPublicUrl(destKey) : null,
    };
  }

  async createPresignedReadUrl(
    key: string,
    expiresInSec: number = DEFAULT_READ_EXPIRES_SEC,
  ): Promise<string> {
    if (!isSafeStorageKey(key)) {
      throw new Error('Invalid storage key');
    }
    const safeExpires = Math.max(10, Math.min(3600, Math.floor(expiresInSec)));
    return `https://r2-mock.local.test/read?key=${encodeURIComponent(key)}&expires=${safeExpires}`;
  }

  async putObjectBytes(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    if (!isSafeStorageKey(key) || !key.startsWith('quarantine/')) throw new Error('Invalid import key');
    if (bytes.byteLength <= 0 || bytes.byteLength > this.maxUploadBytes) {
      throw new Error(
        `Invalid object size ${bytes.byteLength}: must be between 1 and ${this.maxUploadBytes} bytes`,
      );
    }
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType });
  }

  async getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null> {
    if (!isSafeStorageKey(key)) return null;
    const obj = this.objects.get(key);
    if (!obj) return null;
    if (typeof maxBytes === 'number' && maxBytes > 0 && obj.bytes.length > maxBytes) {
      return obj.bytes.subarray(0, Math.floor(maxBytes));
    }
    return new Uint8Array(obj.bytes);
  }

  async openObjectStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    if (!isSafeStorageKey(key)) return null;
    const obj = this.objects.get(key);
    if (!obj) return null;
    const bytes = obj.bytes;
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) {
          controller.close();
          return;
        }
        const end = Math.min(bytes.byteLength, offset + 64 * 1024);
        controller.enqueue(bytes.slice(offset, end));
        offset = end;
      },
    });
  }
}

/**
 * Factory creating a live `R2StorageService` when full R2 credentials are configured.
 * The caller is responsible for rejecting incomplete production configuration.
 */
export function createR2Storage(config?: Partial<R2StorageConfig> | null): StorageService {
  if (!config) return new MemoryStorageService();
  if (!config.endpoint || !config.bucket || !config.accessKeyId || !config.secretAccessKey) {
    throw new Error('R2 配置不完整：endpoint、bucket、accessKeyId、secretAccessKey 必须同时提供');
  }
  return new R2StorageService({
    endpoint: config.endpoint,
    internalEndpoint: config.internalEndpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    publicCdnOrigin: config.publicCdnOrigin,
    maxUploadBytes: config.maxUploadBytes,
    s3Client: config.s3Client,
  });
}
