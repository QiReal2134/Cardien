/* ==========================================================================
   Blog Platform Zod Schemas (Tags, Custom Pages, Newsletter, Extensions, Link Preview)
   ========================================================================== */

import { z } from 'zod';
import { MAX_TAG_NAME_LENGTH } from '../constants';
import { isSafeHttpOrRelativeUrl } from './admin';

export const tagSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, '标签标识不能为空')
  .max(48, '标签标识最多 48 个字符')
  .regex(/^[a-z0-9\u4e00-\u9fa5][a-z0-9\u4e00-\u9fa5_-]*$/, '标签标识仅允许字母、数字、中文、连字符和下划线');

export const createTagSchema = z.object({
  name: z.string().trim().min(1, '标签名称不能为空').max(MAX_TAG_NAME_LENGTH),
  slug: tagSlugSchema.optional(),
  description: z.string().trim().max(240).optional().default(''),
  color: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, '颜色须为 #RRGGBB').optional().default('#376bb3'),
});

export const customPageSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2, '页面路径至少 2 个字符')
  .max(64, '页面路径最多 64 个字符')
  .regex(/^[a-z0-9][a-z0-9-]*$/, '页面路径仅允许小写字母、数字和连字符')
  .refine(
    (s) => !['api', 'admin', 'post', 'articles', 'boards', 'saved', 'messages', 'compose', 'me', 'setup', 'privacy', 'guidelines', 'credits', 'tags', 'archives', 'series', 'page', 'toys', 'game'].includes(s),
    '该路径为系统保留路由',
  );

export const upsertCustomPageSchema = z.object({
  id: z.string().trim().max(64).optional(),
  slug: customPageSlugSchema,
  title: z.string().trim().min(1, '页面标题不能为空').max(120, '页面标题最多 120 字'),
  content: z.string().trim().min(1, '页面内容不能为空').max(60_000, '页面内容最多 60000 字'),
  summary: z.string().trim().max(240).optional().default(''),
  isPublished: z.boolean().optional().default(true),
  showInNav: z.boolean().optional().default(true),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional().default(100),
});

export const emailAddressSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email('请输入有效的电子邮箱地址')
  .max(255, '邮箱长度超出上限');

export const sendEmailCodeSchema = z.object({
  email: emailAddressSchema,
  purpose: z.enum(['register', 'reset', 'bind']).default('register'),
});

export const emailSubscribeSchema = z.object({
  email: emailAddressSchema,
});

export const resetPasswordByEmailSchema = z.object({
  email: emailAddressSchema,
  code: z.string().trim().regex(/^\d{6}$/, '请输入 6 位邮箱验证码'),
  newPassword: z.string().min(8, '新密码至少 8 位').max(128, '新密码最多 128 位'),
});

export const upsertRuntimeExtensionSchema = z.object({
  id: z.string().trim().max(64).optional(),
  name: z.string().trim().min(1, '扩展名称不能为空').max(80),
  kind: z.enum(['webhook', 'widget']),
  enabled: z.boolean().optional().default(true),
  config: z.record(z.unknown()).default({}),
});

export const customNavLinkSchema = z.object({
  id: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(24),
  url: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((v) => isSafeHttpOrRelativeUrl(v, false), '导航链接仅支持 http(s):// 或站内相对路径'),
  newTab: z.boolean().optional().default(false),
});
