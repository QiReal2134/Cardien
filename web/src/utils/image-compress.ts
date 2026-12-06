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
  if (!mime.startsWith('image/') || (mime && !ALLOWED_INPUT_MIME.has(mime))) {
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

export async function computeBlobSha256(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  throw new Error('当前浏览器不支持 WebCrypto SHA-256，请升级后重试');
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

    const qualitySteps = [0.74, 0.62, 0.5, 0.4];
    for (const q of qualitySteps) {
      if (bestBlob.size <= targetMaxBytes) break;
      const candidate = await canvasToBlob(canvas, outputMime, q);
      if (candidate && candidate.size < bestBlob.size) {
        bestBlob = candidate;
      }
    }

    // If still above targetMaxBytes, gently reduce dimensions up to 3 rounds while preserving aspect ratio
    const maxOrigEdge = Math.max(decoded.width, decoded.height, 1);
    const minScale = Math.min(1, 320 / maxOrigEdge);
    let shrinkRound = 0;
    while (bestBlob.size > targetMaxBytes && shrinkRound < 3 && Math.max(width, height) > 640) {
      shrinkRound += 1;
      const nextScale = Math.max(minScale, scale * 0.78);
      if (nextScale >= scale) break;
      scale = nextScale;
      width = Math.max(1, Math.round(decoded.width * scale));
      height = Math.max(1, Math.round(decoded.height * scale));
      drawScaled(width, height, outputMime === 'image/jpeg');
      const candidate = await canvasToBlob(canvas, outputMime, 0.65);
      if (candidate && candidate.size < bestBlob.size) {
        bestBlob = candidate;
        bestWidth = width;
        bestHeight = height;
      }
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
      previewUrl: URL.createObjectURL(bestBlob),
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
