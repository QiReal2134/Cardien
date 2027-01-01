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

import { createHash, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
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
export const MAGIC_BYTES_INSPECT_BYTES = 4096;
export const DEFAULT_MAX_UPLOAD_BYTES = MAX_ATTACHMENT_SIZE_BYTES; // 1 GiB storage ceiling
export const DEFAULT_UPLOAD_EXPIRES_SEC = 60;
export const DEFAULT_READ_EXPIRES_SEC = 300;

export class UploadPreconditionError extends Error {
  constructor(message = 'Quarantine object changed during verification') {
    super(message);
    this.name = 'UploadPreconditionError';
  }
}

export function isPreconditionFailedError(err: unknown): boolean {
  if (err instanceof UploadPreconditionError) return true;
  const e = err as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const name = String(e?.name ?? e?.Code ?? '');
  const message = String(e?.message ?? '');
  return (
    name === 'PreconditionFailed' ||
    name === 'UploadPreconditionError' ||
    e?.$metadata?.httpStatusCode === 412 ||
    /precondition\s*failed|at least one of the pre-conditions/i.test(message)
  );
}

export function isInlineMediaMime(mime: string | null | undefined): boolean {
  if (!mime) return false;
  const m = mime.trim().toLowerCase();
  return m.startsWith('image/') || m.startsWith('audio/') || m.startsWith('video/');
}

export function buildAttachmentContentDisposition(filename?: string | null): string {
  const raw =
    String(filename || 'download')
      .replace(/[\r\n\x00-\x1f\x7f]/g, '')
      .replace(/[/\\]/g, '_')
      .trim()
      .slice(0, 180) || 'download';
  const asciiFallback =
    raw
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\;]/g, '_')
      .trim() || 'download';
  const encodedUtf8 = encodeURIComponent(raw).replace(/['()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function basenameFromStorageKey(key: string): string {
  const idx = key.lastIndexOf('/');
  return idx >= 0 ? key.slice(idx + 1) : key;
}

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

export interface MultipartUploadPart {
  partNumber: number;
  etag: string;
}

export interface CreateMultipartUploadParams {
  key?: string;
  contentType: string;
  contentLength: number;
}

export interface CreateMultipartUploadResult {
  key: string;
  uploadId: string;
}

export interface PresignedUploadPartParams {
  key: string;
  uploadId: string;
  partNumber: number;
  contentLength: number;
  expiresInSec?: number;
}

export interface PresignedUploadPartResult {
  uploadUrl: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresInSec: number;
}

export function isMultipartNotFoundError(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const name = String(e?.name ?? e?.Code ?? '');
  const message = String(e?.message ?? '');
  return (
    name === 'NoSuchUpload' ||
    name === 'NoSuchKey' ||
    name === 'NotFound' ||
    e?.$metadata?.httpStatusCode === 404 ||
    /nosuchupload|no such upload|upload does not exist/i.test(message)
  );
}

export function isInvalidPartError(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  const name = String(e?.name ?? e?.Code ?? '');
  const message = String(e?.message ?? '');
  return (
    name === 'InvalidPart' ||
    name === 'InvalidPartOrder' ||
    name === 'EntityTooSmall' ||
    /invalid\s*part|entity\s*too\s*small|etag/i.test(message)
  );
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

export interface PromoteOptions {
  deferDelete?: boolean;
  /** R2/S3 ETag captured during inspection; passed as CopySourceIfMatch to block TOCTOU overwrites. */
  expectedEtag?: string;
  /** LocalDisk stat fingerprint captured during inspection. */
  expectedFingerprint?: string;
  /** Verified SHA-256 hex digest captured during inspection. */
  expectedSha256?: string;
  /** Already-verified in-memory bytes (for small images <= 5 MiB). */
  verifiedBytes?: Uint8Array;
  /** Original filename for Content-Disposition: attachment on non-inline attachments. */
  filename?: string | null;
}

export interface ObjectStreamWithMeta {
  stream: ReadableStream<Uint8Array>;
  etag?: string;
  sizeBytes?: number;
  fingerprint?: string;
}

export interface ObjectBytesWithMeta {
  bytes: Uint8Array;
  etag?: string;
  sizeBytes?: number;
  fingerprint?: string;
}

export interface StorageService {
  createPresignedUploadUrl(params: PresignedUploadParams): Promise<PresignedUploadResult>;
  createMultipartUpload?(params: CreateMultipartUploadParams): Promise<CreateMultipartUploadResult>;
  createPresignedUploadPartUrl?(params: PresignedUploadPartParams): Promise<PresignedUploadPartResult>;
  completeMultipartUpload?(key: string, uploadId: string, parts: MultipartUploadPart[]): Promise<void>;
  abortMultipartUpload?(key: string, uploadId: string): Promise<void>;
  inspectObjectMagicBytes(key: string, expectedMime?: string): Promise<MagicBytesResult>;
  /** Stream attachment data without allocating a buffer the size of the object. */
  openObjectStream(key: string): Promise<ReadableStream<Uint8Array> | null>;
  openObjectStreamWithMeta?(key: string): Promise<ObjectStreamWithMeta | null>;
  promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    contentType?: string,
    options?: PromoteOptions,
  ): Promise<PromoteResult>;
  deleteObject(key: string): Promise<void>;
  createPresignedReadUrl(key: string, expiresInSec?: number): Promise<string>;
  getPublicUrl(key: string): string | null;
  getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null>;
  getObjectBytesWithMeta?(key: string, maxBytes?: number): Promise<ObjectBytesWithMeta | null>;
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
  // Strip optional UTF-8 BOM (EF BB BF) and leading whitespace across up to 512 bytes
  const inspectTextBytes = bytes.subarray(0, 512);
  let offset = 0;
  if (
    inspectTextBytes.length >= 3 &&
    inspectTextBytes[0] === 0xef &&
    inspectTextBytes[1] === 0xbb &&
    inspectTextBytes[2] === 0xbf
  ) {
    offset = 3;
  }
  const asciiPrefix = Buffer.from(inspectTextBytes.subarray(offset)).toString('utf8').trimStart().toLowerCase();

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
    const textSlice = bytes.subarray(0, MAGIC_BYTES_INSPECT_BYTES);
    for (let i = 0; i < textSlice.length; i++) {
      if (textSlice[i] === 0x00) {
        return { valid: false, detectedMime: null, failureKind: 'content', reason: 'Binary NUL bytes not allowed in text attachment', headerHex };
      }
    }
    let textOffset = 0;
    if (
      textSlice.length >= 3 &&
      textSlice[0] === 0xef &&
      textSlice[1] === 0xbb &&
      textSlice[2] === 0xbf
    ) {
      textOffset = 3;
    }
    const decoded = Buffer.from(textSlice.subarray(textOffset)).toString('utf8');
    const trimmedLower = decoded.trimStart().toLowerCase();
    if (trimmedLower.startsWith('<svg') || trimmedLower.startsWith('<?xml')) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'content',
        reason: 'SVG/XML files are strictly prohibited',
        headerHex,
      };
    }
    if (
      trimmedLower.startsWith('<!doc') ||
      trimmedLower.startsWith('<html') ||
      trimmedLower.startsWith('<scr') ||
      trimmedLower.startsWith('<body') ||
      trimmedLower.startsWith('<head') ||
      trimmedLower.startsWith('<ifr') ||
      trimmedLower.startsWith('<object') ||
      trimmedLower.startsWith('<embed') ||
      /<(?:script|iframe|object|embed|svg)\b/i.test(trimmedLower) ||
      /<!doctype\s+html\b/i.test(trimmedLower) ||
      /<(?:html|head|body)\b/i.test(trimmedLower) ||
      /<meta\b[^>]{0,200}http-equiv\s*=/i.test(trimmedLower) ||
      /<[a-z][a-z0-9-]{0,31}(?:[\s/][^>]{0,200})?\bon[a-z]+\s*=/i.test(trimmedLower)
    ) {
      return {
        valid: false,
        detectedMime: null,
        failureKind: 'content',
        reason: 'HTML/SVG/script content is strictly prohibited',
        headerHex,
      };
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

  async createMultipartUpload(params: CreateMultipartUploadParams): Promise<CreateMultipartUploadResult> {
    const validated = validateUploadParams(params, this.maxUploadBytes);
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: validated.key,
        ContentType: validated.contentType,
      }),
    );
    const uploadId = typeof res.UploadId === 'string' ? res.UploadId.trim() : '';
    if (!uploadId) {
      throw new Error('Object storage did not return a multipart UploadId');
    }
    return { key: validated.key, uploadId };
  }

  async createPresignedUploadPartUrl(params: PresignedUploadPartParams): Promise<PresignedUploadPartResult> {
    const key = params.key.trim();
    if (!isSafeStorageKey(key) || !key.startsWith('quarantine/')) {
      throw new Error('Multipart part key must reside safely under quarantine/');
    }
    const uploadId = String(params.uploadId || '').trim();
    if (!uploadId || uploadId.length > 512) {
      throw new Error('Invalid multipart uploadId');
    }
    const partNumber = Math.floor(Number(params.partNumber));
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new Error(`Invalid multipart partNumber ${params.partNumber}`);
    }
    const contentLength = Math.floor(Number(params.contentLength));
    if (!Number.isFinite(contentLength) || contentLength < 1 || contentLength > this.maxUploadBytes) {
      throw new Error(`Invalid multipart part contentLength ${params.contentLength}`);
    }
    const expiresInSec = Math.max(10, Math.min(3600, Math.floor(params.expiresInSec ?? DEFAULT_READ_EXPIRES_SEC)));

    const cmd = new UploadPartCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      PartNumber: partNumber,
      ContentLength: contentLength,
    });
    const uploadUrl = await getSignedUrl(this.presignClient, cmd, {
      expiresIn: expiresInSec,
      signableHeaders: new Set(['content-length', 'host']),
    });
    return {
      uploadUrl,
      method: 'PUT',
      headers: {},
      expiresInSec,
    };
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: MultipartUploadPart[]): Promise<void> {
    const cleanKey = key.trim();
    if (!isSafeStorageKey(cleanKey) || !cleanKey.startsWith('quarantine/')) {
      throw new Error('Invalid multipart key');
    }
    const cleanUploadId = String(uploadId || '').trim();
    if (!cleanUploadId || !parts.length) {
      throw new Error('Invalid multipart completion parameters');
    }
    const sorted = [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag }));

    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: cleanKey,
        UploadId: cleanUploadId,
        MultipartUpload: { Parts: sorted },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const cleanKey = key.trim();
    const cleanUploadId = String(uploadId || '').trim();
    if (!isSafeStorageKey(cleanKey) || !cleanUploadId) return;
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: cleanKey,
          UploadId: cleanUploadId,
        }),
      );
    } catch (err) {
      if (isMultipartNotFoundError(err)) return;
      throw err;
    }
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

    const inspectLimit =
      expectedMime === 'text/plain' || expectedMime === 'text/markdown'
        ? MAGIC_BYTES_INSPECT_BYTES
        : 64;
    let lastError = 'Failed to read object header';
    for (let attempt = 0; attempt < MAGIC_READ_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(MAGIC_READ_BACKOFF_MS[attempt - 1] ?? 300);
      try {
        const res = await this.client.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Range: `bytes=0-${inspectLimit - 1}`,
          }),
        );
        const bytes = await bodyToUint8Array(res.Body, inspectLimit);
        if (bytes.byteLength >= 4) return detectUploadMagicBytes(bytes, expectedMime);
        if (bytes.byteLength > 0) {
          /* 非空但不足 4 字节：用兜底整对象限长读取确认真实长度，避免 1-3 字节伪造文件绕过 Magic Bytes 拦截 */
          const fullHead = await this.getObjectBytes(key, inspectLimit);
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
    const fallback = await this.getObjectBytes(key, inspectLimit);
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
    options?: PromoteOptions,
  ): Promise<PromoteResult> {
    const destKey = buildApprovedKey(quarantineKey, visibility);
    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';
    const cacheControl =
      visibility === 'public'
        ? 'public, max-age=31536000, immutable'
        : 'private, no-store';
    const contentDisposition = isInlineMediaMime(verifiedMime)
      ? undefined
      : buildAttachmentContentDisposition(options?.filename || basenameFromStorageKey(destKey));

    if (!options?.expectedEtag && options?.verifiedBytes && options.verifiedBytes.byteLength > 0) {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: destKey,
          Body: options.verifiedBytes,
          ContentType: verifiedMime,
          CacheControl: cacheControl,
          ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
        }),
      );
    } else {
      try {
        await this.client.send(
          new CopyObjectCommand({
            Bucket: this.bucket,
            CopySource: encodeCopySource(this.bucket, quarantineKey),
            ...(options?.expectedEtag ? { CopySourceIfMatch: options.expectedEtag } : {}),
            Key: destKey,
            MetadataDirective: 'REPLACE',
            ContentType: verifiedMime,
            CacheControl: cacheControl,
            ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
          }),
        );
      } catch (err) {
        if (isPreconditionFailedError(err)) {
          throw new UploadPreconditionError('Quarantine object ETag mismatch during promotion');
        }
        throw err;
      }
    }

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
    const contentDisposition = isInlineMediaMime(verifiedMime)
      ? undefined
      : buildAttachmentContentDisposition(basenameFromStorageKey(destKey));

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
        ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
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

  async openObjectStreamWithMeta(key: string): Promise<ObjectStreamWithMeta | null> {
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
      let stream: ReadableStream<Uint8Array> | null = null;
      if (typeof body?.[Symbol.asyncIterator] === 'function') {
        const iterable = body as AsyncIterable<Uint8Array>;
        const iterator = iterable[Symbol.asyncIterator]();
        stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel() {
            await iterator.return?.();
          },
        });
      } else {
        stream = body?.transformToWebStream?.() ?? null;
      }
      if (!stream) return null;
      return {
        stream,
        ...(typeof res.ETag === 'string' && res.ETag ? { etag: res.ETag } : {}),
        ...(typeof res.ContentLength === 'number' ? { sizeBytes: res.ContentLength } : {}),
      };
    } catch {
      return null;
    }
  }

  async openObjectStream(key: string): Promise<ReadableStream<Uint8Array> | null> {
    return (await this.openObjectStreamWithMeta(key))?.stream ?? null;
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

  async getObjectBytesWithMeta(key: string, maxBytes?: number): Promise<ObjectBytesWithMeta | null> {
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
      const bytes = await bodyToUint8Array(res.Body, maxBytes);
      return {
        bytes,
        ...(typeof res.ETag === 'string' && res.ETag ? { etag: res.ETag } : {}),
        ...(typeof res.ContentLength === 'number' ? { sizeBytes: res.ContentLength } : {}),
      };
    } catch {
      return null;
    }
  }

  async getObjectBytes(key: string, maxBytes?: number): Promise<Uint8Array | null> {
    return (await this.getObjectBytesWithMeta(key, maxBytes))?.bytes ?? null;
  }
}

interface StoredMemoryObject {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
  contentDisposition?: string;
}

interface StoredMemoryMultipart {
  key: string;
  contentType: string;
  contentLength: number;
  parts: Map<number, { bytes: Uint8Array; etag: string }>;
}

/**
 * In-memory `StorageService` for local development and hermetic unit/integration testing
 * without requiring live Cloudflare R2 credentials.
 */
export class MemoryStorageService implements StorageService {
  private readonly objects = new Map<string, StoredMemoryObject>();
  private readonly multipartUploads = new Map<string, StoredMemoryMultipart>();
  private readonly publicCdnOrigin: string;
  private readonly maxUploadBytes: number;
  private versionSeq = 0;

  constructor(options: { publicCdnOrigin?: string; maxUploadBytes?: number } = {}) {
    this.publicCdnOrigin = (options.publicCdnOrigin ?? 'https://img.local.test').replace(/\/+$/, '');
    this.maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  private nextEtag(): string {
    this.versionSeq += 1;
    return `"mem-${this.versionSeq}-${randomUUID()}"`;
  }

  /** Test helper: simulate a client completing a PUT upload directly into the mock bucket. */
  putTestObject(key: string, bytes: Uint8Array | Buffer | string, contentType = 'image/webp'): void {
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : new Uint8Array(bytes);
    this.objects.set(key, { bytes: data, contentType, etag: this.nextEtag() });
  }

  /** Test helper: inspect metadata stored for a key. */
  getObjectMeta(key: string): { contentType: string; etag: string; contentDisposition?: string } | null {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      contentType: obj.contentType,
      etag: obj.etag,
      contentDisposition: obj.contentDisposition,
    };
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
    this.multipartUploads.clear();
  }

  /** Test helper: inspect whether an active multipart upload exists. */
  hasMultipartUpload(uploadId: string): boolean {
    return this.multipartUploads.has(uploadId);
  }

  /** Test helper: list active multipart upload IDs. */
  listMultipartUploadIds(): string[] {
    return [...this.multipartUploads.keys()];
  }

  /** Test helper: upload a part into an active mock multipart session and return its ETag. */
  putTestPart(uploadId: string, partNumber: number, bytes: Uint8Array | Buffer | string): string {
    const session = this.multipartUploads.get(uploadId);
    if (!session) throw new Error(`NoSuchUpload: ${uploadId}`);
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : new Uint8Array(bytes);
    const etag = `"${createHash('md5').update(data).digest('hex')}"`;
    session.parts.set(partNumber, { bytes: data, etag });
    return etag;
  }

  /** Test helper: upload a part using the presigned mock part URL returned by createPresignedUploadPartUrl. */
  putTestPartByUrl(uploadUrl: string, bytes: Uint8Array | Buffer | string): string {
    const u = new URL(uploadUrl);
    const uploadId = u.searchParams.get('uploadId') ?? '';
    const partNumber = Number(u.searchParams.get('partNumber') ?? '0');
    const expectedLength = Number(u.searchParams.get('contentLength') ?? '0');
    const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : new Uint8Array(bytes);
    if (expectedLength > 0 && data.byteLength !== expectedLength) {
      throw new Error(`Part contentLength mismatch: expected ${expectedLength}, got ${data.byteLength}`);
    }
    return this.putTestPart(uploadId, partNumber, data);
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

  async createMultipartUpload(params: CreateMultipartUploadParams): Promise<CreateMultipartUploadResult> {
    const validated = validateUploadParams(params, this.maxUploadBytes);
    const uploadId = `mpu_${randomUUID().replace(/-/g, '')}`;
    this.multipartUploads.set(uploadId, {
      key: validated.key,
      contentType: validated.contentType,
      contentLength: validated.contentLength,
      parts: new Map(),
    });
    return { key: validated.key, uploadId };
  }

  async createPresignedUploadPartUrl(params: PresignedUploadPartParams): Promise<PresignedUploadPartResult> {
    const key = params.key.trim();
    if (!isSafeStorageKey(key) || !key.startsWith('quarantine/')) {
      throw new Error('Multipart part key must reside safely under quarantine/');
    }
    const session = this.multipartUploads.get(params.uploadId);
    if (!session || session.key !== key) {
      throw new Error(`NoSuchUpload: ${params.uploadId}`);
    }
    const partNumber = Math.floor(Number(params.partNumber));
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
      throw new Error(`Invalid multipart partNumber ${params.partNumber}`);
    }
    const contentLength = Math.floor(Number(params.contentLength));
    if (!Number.isFinite(contentLength) || contentLength < 1 || contentLength > this.maxUploadBytes) {
      throw new Error(`Invalid multipart part contentLength ${params.contentLength}`);
    }
    const expiresInSec = Math.max(10, Math.min(3600, Math.floor(params.expiresInSec ?? DEFAULT_READ_EXPIRES_SEC)));
    return {
      uploadUrl:
        `https://r2-mock.local.test/upload-part?key=${encodeURIComponent(key)}` +
        `&uploadId=${encodeURIComponent(params.uploadId)}&partNumber=${partNumber}` +
        `&contentLength=${contentLength}&expires=${expiresInSec}`,
      method: 'PUT',
      headers: {},
      expiresInSec,
    };
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: MultipartUploadPart[]): Promise<void> {
    const session = this.multipartUploads.get(uploadId);
    if (!session || session.key !== key) {
      const err = new Error(`NoSuchUpload: ${uploadId}`);
      err.name = 'NoSuchUpload';
      throw err;
    }
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const chunks: Uint8Array[] = [];
    for (const part of sorted) {
      const stored = session.parts.get(part.partNumber);
      if (!stored || stored.etag.replace(/^"+|"+$/g, '') !== part.etag.replace(/^"+|"+$/g, '')) {
        const err = new Error(`InvalidPart: part ${part.partNumber} missing or ETag mismatch`);
        err.name = 'InvalidPart';
        throw err;
      }
      chunks.push(stored.bytes);
    }
    const merged = Buffer.concat(chunks);
    this.objects.set(key, {
      bytes: new Uint8Array(merged),
      contentType: session.contentType,
      etag: `"${createHash('md5').update(merged).digest('hex')}-${sorted.length}"`,
    });
    this.multipartUploads.delete(uploadId);
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const session = this.multipartUploads.get(uploadId);
    if (session && session.key === key) {
      this.multipartUploads.delete(uploadId);
    }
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
    return detectUploadMagicBytes(obj.bytes.subarray(0, MAGIC_BYTES_INSPECT_BYTES), expectedMime);
  }

  async promoteFromQuarantine(
    quarantineKey: string,
    visibility: MediaVisibility,
    contentType?: string,
    options?: PromoteOptions,
  ): Promise<PromoteResult> {
    const destKey = buildApprovedKey(quarantineKey, visibility);
    const existing = this.objects.get(quarantineKey);
    if (!existing) {
      throw new Error(`Quarantine object not found: ${quarantineKey}`);
    }
    if (options?.expectedEtag && existing.etag !== options.expectedEtag) {
      throw new UploadPreconditionError('Quarantine object ETag mismatch during promotion');
    }
    const verifiedMime =
      contentType && ALLOWED_UPLOAD_MIMES.has(contentType)
        ? contentType
        : 'application/octet-stream';
    const contentDisposition = isInlineMediaMime(verifiedMime)
      ? undefined
      : buildAttachmentContentDisposition(options?.filename || basenameFromStorageKey(destKey));
    const sourceBytes =
      !options?.expectedEtag && options?.verifiedBytes && options.verifiedBytes.byteLength > 0
        ? new Uint8Array(options.verifiedBytes)
        : new Uint8Array(existing.bytes);
    this.objects.set(destKey, {
      bytes: sourceBytes,
      contentType: verifiedMime,
      etag: this.nextEtag(),
      contentDisposition,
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
    const contentDisposition = isInlineMediaMime(verifiedMime)
      ? undefined
      : buildAttachmentContentDisposition(basenameFromStorageKey(destKey));
    this.objects.set(destKey, {
      bytes: new Uint8Array(existing.bytes),
      contentType: verifiedMime,
      etag: this.nextEtag(),
      contentDisposition,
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
    this.objects.set(key, { bytes: new Uint8Array(bytes), contentType, etag: this.nextEtag() });
  }

  async getObjectBytesWithMeta(key: string, maxBytes?: number): Promise<ObjectBytesWithMeta | null> {
    if (!isSafeStorageKey(key)) return null;
    const etag = this.objects.get(key)?.etag;
    const bytes = await this.getObjectBytes(key, maxBytes);
    if (!bytes) return null;
    return {
      bytes,
      ...(etag ? { etag } : {}),
    };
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

  async openObjectStreamWithMeta(key: string): Promise<ObjectStreamWithMeta | null> {
    if (!isSafeStorageKey(key)) return null;
    const etag = this.objects.get(key)?.etag;
    const stream = await this.openObjectStream(key);
    if (!stream) return null;
    return {
      stream,
      ...(etag ? { etag } : {}),
    };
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
