import { MAX_IMAGE_SIZE_BYTES } from '@shared/constants';

export interface CompressedImageResult {
  blob: Blob;
  mimeType: 'image/webp' | 'image/jpeg';
  extension: 'webp' | 'jpg';
  width: number;
  height: number;
  sizeBytes: number;
  originalSizeBytes: number;
  sha256: string;
  previewUrl: string;
}

export interface CompressProgress {
  stage: 'validate' | 'compress' | 'hash';
  percent: number;
}

const ALLOWED_INPUT_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/avif',
]);

const FORBIDDEN_EXTENSIONS = /\.(svg|svgz|html?|xhtml|xml|js|mjs|cjs|php|exe|sh)$/i;
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;
const MAX_INPUT_BYTES = 20 * 1024 * 1024; // 20 MB raw ceiling
const DEFAULT_TARGET_BYTES = 120 * 1024; // 120 KB target for lower CDN egress
const DEFAULT_MAX_DIM = 1600;

export function validateImageFile(file: File): void {
  if (!file) throw new Error('请选择有效的图片文件');
  const mime = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();

  if (mime === 'image/svg+xml' || FORBIDDEN_EXTENSIONS.test(name)) {
    throw new Error('不支持 SVG 或脚本文件，请上传 JPG、PNG、WebP 或 GIF 图片');
  }
  const hasAllowedMime = mime.startsWith('image/') && ALLOWED_INPUT_MIME.has(mime);
  const hasFallbackExt = !mime && ALLOWED_EXTENSIONS.test(name);
  if (!hasAllowedMime && !hasFallbackExt) {
    throw new Error('仅支持 JPG、PNG、WebP、GIF 等常规图片格式');
  }
  if (file.size <= 0) {
    throw new Error('图片文件为空');
  }
  if (file.size > MAX_INPUT_BYTES) {
    throw new Error('原图大小不能超过 20 MB');
  }
}

async function decodeImageSource(file: File): Promise<{
  width: number;
  height: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        width: bitmap.width,
        height: bitmap.height,
        draw: (ctx, w, h) => ctx.drawImage(bitmap, 0, 0, w, h),
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fall through to HTMLImageElement for older WeChat/QQ WebViews
    }
  }

  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        draw: (ctx, w, h) => ctx.drawImage(img, 0, 0, w, h),
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('无法解析该图片文件，请确认文件未损坏'));
    };
    img.src = objectUrl;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256FallbackHex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

export async function computeBlobSha256(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256FallbackHex(new Uint8Array(buffer));
}

/**
 * Compresses an image file via HTML Canvas into WebP (<= 150 KB, max edge 1920px).
 * Re-encoding through Canvas inherently strips all EXIF GPS/device/camera metadata.
 */
export async function compressImageForUpload(
  file: File,
  options: {
    targetMaxBytes?: number;
    maxDimension?: number;
    createPreviewUrl?: boolean;
    onProgress?: (p: CompressProgress) => void;
  } = {}
): Promise<CompressedImageResult> {
  const targetMaxBytes = options.targetMaxBytes ?? DEFAULT_TARGET_BYTES;
  const maxDimension = options.maxDimension ?? DEFAULT_MAX_DIM;

  options.onProgress?.({ stage: 'validate', percent: 10 });
  validateImageFile(file);

  const decoded = await decodeImageSource(file);
  try {
    options.onProgress?.({ stage: 'compress', percent: 30 });
    let scale = Math.min(1, maxDimension / Math.max(decoded.width, decoded.height, 1));
    let width = Math.max(1, Math.round(decoded.width * scale));
    let height = Math.max(1, Math.round(decoded.height * scale));

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器画布初始化失败');

    const drawScaled = (w: number, h: number, fillWhite: boolean) => {
      canvas.width = w;
      canvas.height = h;
      if (fillWhite) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
      } else {
        ctx.clearRect(0, 0, w, h);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      decoded.draw(ctx, w, h);
    };

    drawScaled(width, height, false);

    // Probe WebP support; gracefully fall back to JPEG if WebView lacks WebP encoder
    let outputMime: 'image/webp' | 'image/jpeg' = 'image/webp';
    let bestBlob = await canvasToBlob(canvas, 'image/webp', 0.8);
    if (!bestBlob || bestBlob.type !== 'image/webp') {
      outputMime = 'image/jpeg';
      drawScaled(width, height, true);
      bestBlob = await canvasToBlob(canvas, 'image/jpeg', 0.8);
    }
    if (!bestBlob) throw new Error('图片压缩失败');

    let bestWidth = width;
    let bestHeight = height;
    let bestQuality = 0.8;

    const qualitySteps = [0.74, 0.62, 0.5, 0.4];
    for (const q of qualitySteps) {
      if (bestBlob.size <= targetMaxBytes) break;
      const candidate = await canvasToBlob(canvas, outputMime, q);
      if (candidate && candidate.size < bestBlob.size) {
        bestBlob = candidate;
        bestQuality = q;
      }
    }

    // If still above targetMaxBytes, gently reduce dimensions up to 3 rounds while preserving aspect ratio
    const maxOrigEdge = Math.max(decoded.width, decoded.height, 1);
    const minScale = Math.min(1, 320 / maxOrigEdge);
    const shrinkQuality = Math.min(bestQuality, 0.5);
    let shrinkRound = 0;
    while (bestBlob.size > targetMaxBytes && shrinkRound < 3 && Math.max(width, height) > 640) {
      shrinkRound += 1;
      const nextScale = Math.max(minScale, scale * 0.78);
      if (nextScale >= scale) break;
      scale = nextScale;
      width = Math.max(1, Math.round(decoded.width * scale));
      height = Math.max(1, Math.round(decoded.height * scale));
      drawScaled(width, height, outputMime === 'image/jpeg');
      const candidate = await canvasToBlob(canvas, outputMime, shrinkQuality);
      if (candidate && candidate.size < bestBlob.size) {
        bestBlob = candidate;
        bestWidth = width;
        bestHeight = height;
      }
    }

    if (bestBlob.size > MAX_IMAGE_SIZE_BYTES) {
      throw new Error('图片压缩后仍超过 5 MB 上限，请裁剪或更换较小图片');
    }

    options.onProgress?.({ stage: 'hash', percent: 85 });
    const sha256 = await computeBlobSha256(bestBlob);
    options.onProgress?.({ stage: 'hash', percent: 100 });

    return {
      blob: bestBlob,
      mimeType: outputMime,
      extension: outputMime === 'image/webp' ? 'webp' : 'jpg',
      width: bestWidth,
      height: bestHeight,
      sizeBytes: bestBlob.size,
      originalSizeBytes: file.size,
      sha256,
      previewUrl: options.createPreviewUrl === false ? '' : URL.createObjectURL(bestBlob),
    };
  } finally {
    decoded.cleanup();
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
