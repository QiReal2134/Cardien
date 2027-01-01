/* ==========================================================================
   Media Upload & R2 Presign Zod Schemas（严禁 SVG）
   ========================================================================== */

import { z } from 'zod';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  ALLOWED_UPLOAD_MIME_TYPES,
  MAX_ATTACHMENT_SIZE_BYTES,
  MAX_IMAGE_SIZE_BYTES,
  MEDIA_VISIBILITIES,
  MULTIPART_MAX_PARTS,
} from '../constants';
import { formatUploadSizeError } from '../levels';

export const sha256HexSchema = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{64}$/, '无效的 SHA-256 校验和')
  .transform((s) => s.toLowerCase());

export const allowedImageMimeSchema = z.enum(ALLOWED_IMAGE_MIME_TYPES, {
  errorMap: () => ({ message: '仅支持 WebP、JPEG、PNG、GIF 图片格式（禁止 SVG）' }),
});

export const allowedUploadMimeSchema = z.enum(ALLOWED_UPLOAD_MIME_TYPES, {
  errorMap: () => ({ message: '不支持的媒体或附件格式（禁止 SVG/脚本/可执行文件）' }),
});

export const MIN_IMAGE_SIZE_BYTES = 12;
export const MIN_UPLOAD_SIZE_BYTES = 1;
export const UPLOAD_PURPOSES = ['post', 'poster', 'attachment'] as const;
export type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

const uploadPresignFields = z
  .object({
    sha256: sha256HexSchema,
    mimeType: allowedUploadMimeSchema,
    sizeBytes: z
      .number()
      .int('文件大小必须为整数字节')
      .min(MIN_UPLOAD_SIZE_BYTES, '文件不能为空'),
    visibility: z.enum(MEDIA_VISIBILITIES).default('public'),
    purpose: z.enum(UPLOAD_PURPOSES).default('post'),
    filename: z.string().trim().max(160).optional(),
    allowMultipart: z.boolean().optional(),
  });

export function createUploadPresignSchema(attachmentLimit: number) {
  return uploadPresignFields.superRefine((data, ctx) => {
    const isImage = (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(data.mimeType);
    if (isImage) {
      if (data.sizeBytes < MIN_IMAGE_SIZE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `图片文件过小（至少 ${MIN_IMAGE_SIZE_BYTES} 字节）`,
          path: ['sizeBytes'],
        });
      }
      if (data.sizeBytes > MAX_IMAGE_SIZE_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: formatUploadSizeError(MAX_IMAGE_SIZE_BYTES, true),
          path: ['sizeBytes'],
        });
      }
    } else if (data.purpose === 'poster') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '站点海报仅支持图片格式',
        path: ['mimeType'],
      });
    } else if (data.sizeBytes > attachmentLimit) {
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        type: 'number',
        maximum: attachmentLimit,
        inclusive: true,
        message: formatUploadSizeError(attachmentLimit, false),
        path: ['sizeBytes'],
      });
    }
  });
}

export const uploadPresignSchema = createUploadPresignSchema(MAX_ATTACHMENT_SIZE_BYTES);

export const uploadCompletePartSchema = z.object({
  partNumber: z.number().int('分片号必须为整数').min(1).max(MULTIPART_MAX_PARTS),
  etag: z.string().trim().min(1, '缺少分片 ETag').max(256, '无效的分片 ETag'),
});

export const uploadCompleteSchema = z.object({
  mediaId: z.string().trim().min(1, '缺少 mediaId').max(64, '无效的 mediaId'),
  parts: z.array(uploadCompletePartSchema).min(1).max(MULTIPART_MAX_PARTS).optional(),
});

export const uploadMultipartPartUrlsSchema = z.object({
  mediaId: z.string().trim().min(1, '缺少 mediaId').max(64, '无效的 mediaId'),
  partNumbers: z
    .array(z.number().int('分片号必须为整数').min(1).max(MULTIPART_MAX_PARTS))
    .min(1, '至少需要一个分片号')
    .max(16, '单次最多请求 16 个分片签名'),
});

export const uploadMultipartAbortSchema = z.object({
  mediaId: z.string().trim().min(1, '缺少 mediaId').max(64, '无效的 mediaId'),
});

export const privateMediaParamSchema = z.object({
  id: z.string().trim().min(1, '缺少媒体 ID').max(64, '无效的媒体 ID'),
});

export type UploadPresignInput = z.infer<typeof uploadPresignSchema>;
export type UploadCompleteInput = z.infer<typeof uploadCompleteSchema>;
export type UploadMultipartPartUrlsInput = z.infer<typeof uploadMultipartPartUrlsSchema>;
export type UploadMultipartAbortInput = z.infer<typeof uploadMultipartAbortSchema>;
export type PrivateMediaParam = z.infer<typeof privateMediaParamSchema>;
