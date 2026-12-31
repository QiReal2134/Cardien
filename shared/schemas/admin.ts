/* ==========================================================================
   Admin & Site Config Zod Schemas
   ========================================================================== */

import { z } from 'zod';
import {
  ADMIN_POST_ACTIONS,
  CUSTOM_TITLE_COLOR_PATTERN,
  CUSTOM_TITLE_NAME_MAX_LENGTH,
  FEEDBACK_CATEGORIES,
  FORBIDDEN_WORD_ACTIONS,
  FORBIDDEN_WORD_CATEGORIES,
  LOGIN_WALL_MODES,
  MAX_CREDIT_DESCRIPTION_LENGTH,
  MAX_CREDIT_ENTRIES,
  MAX_CREDIT_NAME_LENGTH,
  MAX_CUSTOM_CSS_LENGTH,
  MAX_CUSTOM_NAV_LINKS,
  MODERATION_MODES,
  REGISTRATION_MODES,
  REPORT_REASON_CODES,
  SITE_THEMES,
  SITE_MODES,
  THEME_PRESETS,
} from '../constants';
import { GXSC_INSTALLED, PLUGIN_DEFINITIONS, type PluginId } from '../plugins';
import { commentIdSchema, postIdSchema } from './post';

const optionalIntParam = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(min).max(max).optional(),
  );

export function isSafeHttpOrRelativeUrl(raw: string, allowEmpty = false): boolean {
  if (!raw) return allowEmpty;
  if (/[\x00-\x1F\x7F]/.test(raw)) return false;
  if (raw.startsWith('/')) {
    if (raw.startsWith('//') || raw.includes('\\')) return false;
    try {
      return new URL(raw, 'https://placeholder.invalid').origin === 'https://placeholder.invalid';
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export const posterSlideSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .refine((v) => isSafeHttpOrRelativeUrl(v, false), '图片地址仅支持 http(s):// 或站内相对路径'),
  link: z
    .string()
    .trim()
    .max(500)
    .default('')
    .refine((v) => isSafeHttpOrRelativeUrl(v, true), '跳转链接仅支持 http(s):// 或站内相对路径'),
});

export const creditEntrySchema = z.object({
  name: z.string().trim().min(1).max(MAX_CREDIT_NAME_LENGTH),
  description: z.string().trim().max(MAX_CREDIT_DESCRIPTION_LENGTH).default(''),
  avatarUrl: z
    .string()
    .trim()
    .max(500)
    .default('')
    .refine((v) => isSafeHttpOrRelativeUrl(v, true), '头像地址仅支持 http(s):// 或站内相对路径'),
});

export const recommendWeightsSchema = z.object({
  like: z.number().min(0).max(1000),
  comment: z.number().min(0).max(1000),
  follow: z.number().min(0).max(1000),
  block: z.number().min(0).max(1000),
  time: z.number().min(0).max(1000),
  random: z.number().min(0).max(1000),
});

export const recommendTypeBonusSchema = z.object({
  post: z.number().min(0).max(1000),
  confession: z.number().min(0).max(1000),
  timeline: z.number().min(0).max(1000),
  vote: z.number().min(0).max(1000),
});

export const nightGuardWindowSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/, '夜间托管时段格式需为 HH:MM-HH:MM');

const pluginFlagsShape = Object.fromEntries(
  PLUGIN_DEFINITIONS.map((p) => [p.id, z.boolean()]),
) as Record<PluginId, z.ZodBoolean>;

export const pluginFlagsSchema = z.object(pluginFlagsShape).strict();
export const partialPluginFlagsSchema = pluginFlagsSchema.partial().strict();

export const siteConfigSchema = z.object({
  siteMode: z.enum(SITE_MODES).default('forum'),
  siteName: z.string().trim().min(1).max(40),
  siteIntro: z.string().trim().max(160),
  siteTheme: z.enum(SITE_THEMES),
  loginWall: z.enum(LOGIN_WALL_MODES),
  allowAnonymous: z.boolean(),
  campusTopicsEnabled: z.boolean().default(true),
  perPage: z.union([z.literal(10), z.literal(20), z.literal(30), z.literal(50)]),
  posterEnabled: z.boolean(),
  posterSlides: z.array(posterSlideSchema).max(10),
  archiveDays: z.number().int().min(7).max(3650),
  moderationMode: z.enum(MODERATION_MODES),
  nightGuardWindow: nightGuardWindowSchema,
  recommendWeights: recommendWeightsSchema,
  recommendTypeBonus: recommendTypeBonusSchema,
  chatRoomName: z.string().trim().min(1).max(24),
  reportReasonLabels: z.record(z.enum(REPORT_REASON_CODES), z.string().trim().min(1).max(40)),
  feedbackCategoryLabels: z.record(z.enum(FEEDBACK_CATEGORIES), z.string().trim().min(1).max(40)),
  creditsEnabled: z.boolean(),
  creditsTitle: z.string().trim().min(1).max(24),
  credits: z.array(creditEntrySchema).max(MAX_CREDIT_ENTRIES),
  requireInviteCode: z.boolean(),
  registrationMode: z.enum(REGISTRATION_MODES),
  themePreset: z.enum(THEME_PRESETS).optional(),
  customCss: z.string().max(MAX_CUSTOM_CSS_LENGTH).optional(),
  customNavLinks: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(24),
        url: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .refine((v) => isSafeHttpOrRelativeUrl(v, false), '导航链接仅支持 http(s):// 或站内相对路径'),
        newTab: z.boolean().optional(),
      }),
    )
    .max(MAX_CUSTOM_NAV_LINKS)
    .optional(),
  plugins: pluginFlagsSchema,
});

export const adminUpdateConfigSchema = z.object({
  siteMode: z.enum(SITE_MODES).optional(),
  siteName: z.string().trim().min(1).max(40).optional(),
  siteIntro: z.string().trim().max(160).optional(),
  siteTheme: z.enum(SITE_THEMES).optional(),
  themePreset: z.enum(THEME_PRESETS).optional(),
  customCss: z.string().max(MAX_CUSTOM_CSS_LENGTH).optional(),
  customNavLinks: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(40),
        label: z.string().trim().min(1).max(24),
        url: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .refine((v) => isSafeHttpOrRelativeUrl(v, false), '导航链接仅支持 http(s):// 或站内相对路径'),
        newTab: z.boolean().optional(),
      }),
    )
    .max(MAX_CUSTOM_NAV_LINKS)
    .optional(),
  loginWall: z.enum(LOGIN_WALL_MODES).optional(),
  allowAnonymous: z.boolean().optional(),
  campusTopicsEnabled: z.boolean().optional(),
  perPage: z.coerce.number().int().refine((v) => [10, 20, 30, 50].includes(v), '每页条数仅支持 10/20/30/50').optional(),
  posterEnabled: z.boolean().optional(),
  posterSlides: z.array(posterSlideSchema).max(10).optional(),
  posterUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => isSafeHttpOrRelativeUrl(v, true), '图片地址仅支持 http(s):// 或站内相对路径')
    .optional(),
  posterLink: z
    .string()
    .trim()
    .max(500)
    .refine((v) => isSafeHttpOrRelativeUrl(v, true), '跳转链接仅支持 http(s):// 或站内相对路径')
    .optional(),
  archiveDays: z.coerce.number().int().min(7).max(3650).optional(),
  moderationMode: z.enum(MODERATION_MODES).optional(),
  nightGuardWindow: nightGuardWindowSchema.optional(),
  recommendWeights: recommendWeightsSchema.partial().optional(),
  recommendTypeBonus: recommendTypeBonusSchema.partial().optional(),
  chatRoomName: z.string().trim().min(1).max(24).optional(),
  reportReasonLabels: z.record(z.enum(REPORT_REASON_CODES), z.string().trim().min(1).max(40)).optional(),
  feedbackCategoryLabels: z.record(z.enum(FEEDBACK_CATEGORIES), z.string().trim().min(1).max(40)).optional(),
  creditsEnabled: z.boolean().optional(),
  creditsTitle: z.string().trim().min(1).max(24).optional(),
  credits: z.array(creditEntrySchema).max(MAX_CREDIT_ENTRIES).optional(),
  requireInviteCode: z.boolean().refine(v => !v || GXSC_INSTALLED, '请先安装 GXSC 扩展').optional(),
  registrationMode: z.enum(REGISTRATION_MODES).optional(),
  plugins: partialPluginFlagsSchema.optional(),
});

export { commentIdSchema };

export const postOrCommentIdSchema = z.union([postIdSchema, commentIdSchema], {
  errorMap: () => ({ message: '无效的帖子或评论 ID' }),
});

export const adminPostStatusSchema = z.object({
  id: postOrCommentIdSchema,
  action: z.enum(ADMIN_POST_ACTIONS, {
    errorMap: () => ({ message: '未知审核动作' }),
  }),
  reason: z.string().trim().max(120).optional(),
  banAuthor: z.boolean().optional(),
});

export const adminReviewQueueQuerySchema = z.object({
  status: z.enum(['pending', 'folded', 'rejected', 'published', 'all']).default('pending'),
  limit: optionalIntParam(1, 100),
  cursor: z.string().trim().max(256).optional(),
});

export const adminIpLogsQuerySchema = z.object({
  limit: optionalIntParam(1, 200),
});

export const adminForbiddenWordsQuerySchema = z.object({
  category: z
    .preprocess(
      (v) => (v === '' || v === null || v === undefined ? undefined : String(v).trim()),
      z.enum(['all', ...FORBIDDEN_WORD_CATEGORIES], {
        errorMap: () => ({ message: '无效的违禁词分类' }),
      }).optional(),
    ),
  q: z.string().trim().max(64).optional(),
  limit: optionalIntParam(1, 500),
});

export const adminForbiddenWordsCreateSchema = z
  .object({
    words: z
      .union([
        z.array(z.string().trim().min(1).max(40)).min(1).max(100),
        z.string().trim().min(1).max(4000),
      ])
      .optional(),
    word: z.string().trim().min(1).max(40).optional(),
    category: z.enum(FORBIDDEN_WORD_CATEGORIES).default('general'),
    action: z.enum(FORBIDDEN_WORD_ACTIONS).default('review'),
  })
  .refine((data) => Boolean(data.words || data.word), {
    message: '请输入至少一个违禁词',
    path: ['words'],
  });

export const adminForbiddenWordsUpdateSchema = z.object({
  id: z.string().trim().min(1, '缺少违禁词 ID').max(64),
  isEnabled: z.boolean().optional(),
  category: z.enum(FORBIDDEN_WORD_CATEGORIES).optional(),
  action: z.enum(FORBIDDEN_WORD_ACTIONS).optional(),
});

export const adminForbiddenWordsDeleteSchema = z.object({
  id: z.string().trim().min(1, '缺少违禁词 ID').max(64),
});

export const adminForbiddenWordsTestSchema = z.object({
  title: z.string().max(20_000).optional().default(''),
  content: z.string().max(20_000).optional().default(''),
});

export const adminUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  limit: optionalIntParam(1, 200),
  offset: optionalIntParam(0, 100_000),
});

export const adminUpdateUserSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    userId: z.string().trim().min(1).max(64).optional(),
    specialTitle: z.union([z.enum(['Admin', 'dev', 'Ownner', 'Owner']), z.literal(''), z.null()]).optional(),
    /** 管理员代改昵称 */
    name: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    isVerified: z.boolean().optional(),
    isBanned: z.boolean().optional(),
    banDurationSeconds: z.coerce.number().int().min(1).max(3650 * 86400).optional(),
    bannedUntil: z.string().datetime({ offset: true }).nullable().optional(),
    isMuted: z.boolean().optional(),
    exp: z.coerce.number().int().min(0).max(10_000_000).optional(),
    level: z.coerce.number().int().min(1).max(6).optional(),
    permissions: z.string().trim().regex(/^\d+$/, '权限掩码需为非负十进制数字字符串').optional(),
    role: z.enum(['user', 'admin', 'super_admin']).optional(),
  })
  .refine((data) => Boolean(data.id || data.userId), {
    message: '缺少用户 ID',
    path: ['id'],
  });

/* ---------- 自定义称号库 ---------- */

const customTitleNameSchema = z
  .string()
  .trim()
  .min(1, '称号名称不能为空')
  .max(CUSTOM_TITLE_NAME_MAX_LENGTH, `称号名称最多 ${CUSTOM_TITLE_NAME_MAX_LENGTH} 个字符`);

const customTitleColorSchema = z
  .string()
  .trim()
  .regex(CUSTOM_TITLE_COLOR_PATTERN, '称号颜色需为 #RRGGBB 格式');

export const adminTitleCreateSchema = z.object({
  name: customTitleNameSchema,
  color: customTitleColorSchema,
});

export const adminTitleUpdateSchema = z.object({
  id: z.string().trim().min(1, '缺少称号 ID').max(64),
  name: customTitleNameSchema.optional(),
  color: customTitleColorSchema.optional(),
});

export const adminTitleDeleteSchema = z.object({
  id: z.string().trim().min(1, '缺少称号 ID').max(64),
});

export const adminTitleGrantSchema = z.object({
  titleId: z.string().trim().min(1, '缺少称号 ID').max(64),
  userIds: z.array(z.string().trim().min(1).max(64)).min(1, '请至少选择一位用户').max(200, '单次最多授予 200 位用户'),
});

export const adminTitleRevokeSchema = z.object({
  titleId: z.string().trim().min(1, '缺少称号 ID').max(64),
  userIds: z.array(z.string().trim().min(1).max(64)).min(1, '请至少选择一位用户').max(200, '单次最多收回 200 位用户'),
});

export const adminCreateBlockSchema = z.object({
  slug: z
    .string()
    .trim()
    .min(2, '板块标识需为 2–32 位')
    .max(32, '板块标识需为 2–32 位')
    .regex(/^[a-z0-9][a-z0-9_-]*$/, '板块标识仅允许小写字母、数字、连字符和下划线'),
  name: z.string().trim().min(1, '板块名称不能为空').max(24, '板块名称最多 24 字'),
  description: z.string().trim().max(120).optional().default(''),
  isAnonymous: z.boolean().optional().default(false),
  isPrivate: z.boolean().optional().default(false),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional().default(100),
});

export const adminUpdateBlockSchema = z.object({
  id: z.string().trim().min(1, '缺少板块 ID').max(64),
  name: z.string().trim().min(1).max(24).optional(),
  description: z.string().trim().max(120).optional(),
  isAnonymous: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(9999).optional(),
});

export const adminDeleteBlockSchema = z.object({
  id: z.string().trim().min(1, '缺少板块 ID').max(64),
});

export type SiteConfigInput = z.infer<typeof siteConfigSchema>;
export type AdminUpdateConfigInput = z.infer<typeof adminUpdateConfigSchema>;
export type AdminPostStatusInput = z.infer<typeof adminPostStatusSchema>;
export type AdminReviewQueueQuery = z.infer<typeof adminReviewQueueQuerySchema>;
export type AdminIpLogsQuery = z.infer<typeof adminIpLogsQuerySchema>;
export type AdminForbiddenWordsQuery = z.infer<typeof adminForbiddenWordsQuerySchema>;
export type AdminForbiddenWordsCreateInput = z.infer<typeof adminForbiddenWordsCreateSchema>;
export type AdminForbiddenWordsUpdateInput = z.infer<typeof adminForbiddenWordsUpdateSchema>;
export type AdminForbiddenWordsDeleteInput = z.infer<typeof adminForbiddenWordsDeleteSchema>;
export type AdminForbiddenWordsTestInput = z.infer<typeof adminForbiddenWordsTestSchema>;
export type AdminUsersQuery = z.infer<typeof adminUsersQuerySchema>;
export type AdminUpdateUserInput = z.infer<typeof adminUpdateUserSchema>;
export type AdminTitleCreateInput = z.infer<typeof adminTitleCreateSchema>;
export type AdminTitleUpdateInput = z.infer<typeof adminTitleUpdateSchema>;
export type AdminTitleGrantInput = z.infer<typeof adminTitleGrantSchema>;
export type AdminCreateBlockInput = z.infer<typeof adminCreateBlockSchema>;
export type AdminUpdateBlockInput = z.infer<typeof adminUpdateBlockSchema>;
export type AdminDeleteBlockInput = z.infer<typeof adminDeleteBlockSchema>;
