/* ==========================================================================
   Media Upload & R2 Presign Zod Schemas（严禁 SVG）
   ========================================================================== */

import { z } from 'zod';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MAX_IMAGE_SIZE_BYTES,
  MEDIA_VISIBILITIES,
} from '../constants';

export const sha256HexSchema = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{64}$/, '无效的 SHA-256 校验和')
  .transform((s) => s.toLowerCase());

export const allowedImageMimeSchema = z.enum(ALLOWED_IMAGE_MIME_TYPES, {
  errorMap: () => ({ message: '仅支持 WebP、JPEG、PNG、GIF 图片格式（禁止 SVG）' }),
});

export const MIN_IMAGE_SIZE_BYTES = 12;
export const UPLOAD_PURPOSES = ['post', 'poster'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

export const uploadPresignSchema = z.object({
  sha256: sha256HexSchema,
  mimeType: allowedImageMimeSchema,
  sizeBytes: z
    .number()
    .int('文件大小必须为整数字节')
    .min(MIN_IMAGE_SIZE_BYTES, `图片文件过小（至少 ${MIN_IMAGE_SIZE_BYTES} 字节）`)
    .max(MAX_IMAGE_SIZE_BYTES, `单张图片不能超过 ${Math.floor(MAX_IMAGE_SIZE_BYTES / (1024 * 1024))} MB`),
  visibility: z.enum(MEDIA_VISIBILITIES).default('public'),
  purpose: z.enum(UPLOAD_PURPOSES).default('post'),
  filename: z.string().trim().max(160).optional(),
});

export const uploadCompleteSchema = z.object({
  mediaId: z.string().trim().min(1, '缺少 mediaId').max(64, '无效的 mediaId'),
});

export const privateMediaParamSchema = z.object({
  id: z.string().trim().min(1, '缺少媒体 ID').max(64, '无效的媒体 ID'),
});

export type UploadPresignInput = z.infer<typeof uploadPresignSchema>;
export type UploadCompleteInput = z.infer<typeof uploadCompleteSchema>;
export type PrivateMediaParam = z.infer<typeof privateMediaParamSchema>;
