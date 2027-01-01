/* ==========================================================================
   Post, Comment, Vote, Recommend, Block & Search Zod Schemas
   ========================================================================== */

import { z } from 'zod';
import {
  MAX_COMMENT_LENGTH,
  MAX_IMAGES_PER_POST,
  MAX_POLL_OPTIONS,
  MAX_POLL_OPTION_LENGTH,
  MAX_POST_CONTENT_LENGTH,
  MAX_POST_TITLE_LENGTH,
  MAX_SERIES_NAME_LENGTH,
  MAX_TAG_NAME_LENGTH,
  MAX_TAGS_PER_POST,
  MIN_POLL_OPTIONS,
  PIN_TARGET_TYPES,
  POST_SLUG_PATTERN,
  POST_VISIBILITIES,
} from '../constants';

const optionalIntParam = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(min).max(max).optional(),
  );

export const postIdSchema = z
  .string()
  .trim()
  .regex(/^[1-9][0-9]{0,23}$/, '无效的帖子 ID');

export const resourceIdSchema = z.string().trim().min(1, '缺少资源 ID').max(64, 'ID 长度超出上限');

export const commentIdSchema = z
  .string()
  .trim()
  .regex(/^c_[0-9a-f]{20}$/, '无效的评论 ID');

export const postSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, '文章 Slug 不能为空')
  .max(120, '文章 Slug 最多 120 个字符')
  .regex(POST_SLUG_PATTERN, 'Slug 仅支持小写字母、数字和连字符')
  .refine((s) => !/^\d+$/.test(s), 'Slug 不能为纯数字');

const safeCanonicalUrlSchema = z
  .string()
  .trim()
  .max(500, 'Canonical URL 最多 500 个字符')
  .refine((val) => {
    if (!val) return true;
    if (/[\x00-\x1f\x7f\s\\]/.test(val)) return false;
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Canonical URL 须为合法的 http:// 或 https:// 链接');

export const postCustomSeoSchema = z
  .object({
    metaTitle: z.string().trim().max(120).optional(),
    metaDescription: z.string().trim().max(300).optional(),
    keywords: z.string().trim().max(200).optional(),
    canonicalUrl: safeCanonicalUrlSchema.optional(),
  })
  .optional()
  .nullable();

export const getPostQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  sort: z.enum(['latest', 'likes', 'views']).optional(),
  id: postIdSchema.optional(),
  slug: postSlugSchema.optional(),
  saved: z.enum(['0', '1']).optional(),
  mine: z.enum(['0', '1']).optional(),
  drafts: z.enum(['0', '1']).optional(),
  liked: z.enum(['0', '1']).optional(),
  ownerOnly: z.enum(['0', '1']).optional(),
  block: z.string().trim().max(64).optional(),
  tag: z.string().trim().max(64).optional(),
  series: z.string().trim().max(MAX_SERIES_NAME_LENGTH).optional(),
  year: optionalIntParam(1970, 2100),
  month: optionalIntParam(1, 12),
  limit: optionalIntParam(1, 50),
  offset: optionalIntParam(0, 2000),
});

export const createPostSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, '标题不能为空')
      .max(MAX_POST_TITLE_LENGTH, `标题最多 ${MAX_POST_TITLE_LENGTH} 个字符`),
    content: z
      .string()
      .trim()
      .min(1, '正文不能为空')
      .max(MAX_POST_CONTENT_LENGTH, `正文最多 ${MAX_POST_CONTENT_LENGTH} 个字符`),
    block: z.string().trim().min(1).max(64).optional(),
    blockId: z.string().trim().min(1).max(64).optional(),
    isAnonymous: z.boolean().optional(),
    visibility: z.enum(POST_VISIBILITIES).default('public'),
    allowedUserIds: z.array(resourceIdSchema).max(100, '可见白名单最多 100 人').optional(),
    mediaIds: z.array(resourceIdSchema).max(MAX_IMAGES_PER_POST, `最多附加 ${MAX_IMAGES_PER_POST} 个附件`).optional(),
    slug: postSlugSchema.optional().nullable(),
    tags: z.array(z.string().trim().min(1).max(MAX_TAG_NAME_LENGTH)).max(MAX_TAGS_PER_POST, `最多 ${MAX_TAGS_PER_POST} 个标签`).optional(),
    seriesName: z.string().trim().max(MAX_SERIES_NAME_LENGTH).optional().nullable(),
    status: z.enum(['published', 'draft', 'scheduled']).optional().default('published'),
    scheduledAt: z.string().datetime({ offset: true, message: '定时发布时间需为合法 ISO 时间' }).optional().nullable(),
    tocEnabled: z.boolean().optional().default(true),
    customSeo: postCustomSeoSchema,
    pollOptions: z
      .array(z.string().trim().min(1, '投票选项不能为空').max(MAX_POLL_OPTION_LENGTH, `投票选项最多 ${MAX_POLL_OPTION_LENGTH} 字`))
      .max(MAX_POLL_OPTIONS, `投票最多支持 ${MAX_POLL_OPTIONS} 个选项`)
      .optional(),
    pollMultiple: z.boolean().optional(),
    pollDurationHours: z.number().int().min(1).max(720).optional(),
    pollExpiresAt: z
      .string()
      .datetime({ offset: true, message: '投票截止时间需为合法 ISO 时间' })
      .nullable()
      .optional(),
  })
  .refine(
    data => !data.pollDurationHours || !data.pollExpiresAt,
    { message: '投票有效期与截止时间不能同时设置', path: ['pollDurationHours'] },
  )
  .refine(
    (data) => !data.pollOptions || data.pollOptions.length === 0 || data.pollOptions.length >= MIN_POLL_OPTIONS,
    {
      message: `投票至少需要 ${MIN_POLL_OPTIONS} 个有效选项`,
      path: ['pollOptions'],
    },
  )
  .refine(
    (data) => data.visibility !== 'selected' || (Array.isArray(data.allowedUserIds) && data.allowedUserIds.length > 0),
    {
      message: '指定可见范围时请至少选择 1 位可见用户',
      path: ['allowedUserIds'],
    },
  )
  .refine(
    (data) => data.visibility === 'selected' || data.allowedUserIds === undefined,
    {
      message: '仅指定可见范围支持设置可见白名单',
      path: ['allowedUserIds'],
    },
  );

export const pinPostSchema = z.object({
  id: postIdSchema,
});

export const getCommentsQuerySchema = z
  .object({
    postId: postIdSchema.optional(),
    id: postIdSchema.optional(),
    rootId: resourceIdSchema.optional(),
    replyOffset: optionalIntParam(0, 2147483647),
    limit: optionalIntParam(1, 50),
    offset: optionalIntParam(0, 2000),
  })
  .refine((data) => Boolean(data.postId || data.id), {
    message: '缺少 postId',
    path: ['postId'],
  });

export const createCommentSchema = z.object({
  postId: postIdSchema,
  content: z
    .string()
    .trim()
    .min(1, '评论内容不能为空')
    .max(MAX_COMMENT_LENGTH, `评论内容最多 ${MAX_COMMENT_LENGTH} 个字符`),
  isAnonymous: z.boolean().optional(),
  /** 回复某条评论（必须属于同一帖子）；缺省为直接评论帖子 */
  replyToId: commentIdSchema.optional(),
});

export const updatePostVisibilitySchema = z
  .object({
    id: postIdSchema,
    visibility: z.enum(POST_VISIBILITIES),
    allowedUserIds: z.array(resourceIdSchema).max(100, '可见白名单最多 100 人').optional(),
  })
  .refine(
    (data) => data.visibility !== 'selected' || (Array.isArray(data.allowedUserIds) && data.allowedUserIds.length > 0),
    {
      message: '指定可见范围时请至少选择 1 位可见用户',
      path: ['allowedUserIds'],
    },
  )
  .refine(
    (data) => data.visibility === 'selected' || data.allowedUserIds === undefined,
    {
      message: '仅指定可见范围支持设置可见白名单',
      path: ['allowedUserIds'],
    },
  );

export const updatePostSchema = z
  .object({
    id: postIdSchema,
    title: z
      .string()
      .trim()
      .min(1, '标题不能为空')
      .max(MAX_POST_TITLE_LENGTH, `标题最多 ${MAX_POST_TITLE_LENGTH} 个字符`)
      .optional(),
    content: z
      .string()
      .trim()
      .min(1, '正文不能为空')
      .max(MAX_POST_CONTENT_LENGTH, `正文最多 ${MAX_POST_CONTENT_LENGTH} 个字符`)
      .optional(),
    mediaIds: z
      .array(resourceIdSchema)
      .max(MAX_IMAGES_PER_POST, `最多附加 ${MAX_IMAGES_PER_POST} 个附件`)
      .optional(),
    visibility: z.enum(POST_VISIBILITIES).optional(),
    allowedUserIds: z.array(resourceIdSchema).max(100, '可见白名单最多 100 人').optional(),
    slug: postSlugSchema.optional().nullable(),
    tags: z.array(z.string().trim().min(1).max(MAX_TAG_NAME_LENGTH)).max(MAX_TAGS_PER_POST, `最多 ${MAX_TAGS_PER_POST} 个标签`).optional(),
    seriesName: z.string().trim().max(MAX_SERIES_NAME_LENGTH).optional().nullable(),
    status: z.enum(['published', 'draft', 'scheduled']).optional(),
    scheduledAt: z.string().datetime({ offset: true, message: '定时发布时间需为合法 ISO 时间' }).optional().nullable(),
    tocEnabled: z.boolean().optional(),
    customSeo: postCustomSeoSchema,
    revisionSummary: z.string().trim().max(240).optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.content !== undefined ||
      data.mediaIds !== undefined ||
      data.visibility !== undefined ||
      data.slug !== undefined ||
      data.tags !== undefined ||
      data.seriesName !== undefined ||
      data.status !== undefined ||
      data.scheduledAt !== undefined ||
      data.tocEnabled !== undefined ||
      data.customSeo !== undefined,
    {
      message: '请至少提交一项需要修改的内容',
      path: ['title'],
    },
  )
  .refine(
    (data) => data.visibility !== 'selected' || (Array.isArray(data.allowedUserIds) && data.allowedUserIds.length > 0),
    {
      message: '指定可见范围时请至少选择 1 位可见用户',
      path: ['allowedUserIds'],
    },
  )
  .refine(
    (data) => data.visibility === 'selected' || data.allowedUserIds === undefined,
    {
      message: '仅指定可见范围支持设置可见白名单',
      path: ['allowedUserIds'],
    },
  );

export const deletePostSchema = z.object({
  id: postIdSchema,
});

export const toggleLikeSchema = z
  .object({
    id: postIdSchema.optional(),
    targetId: postIdSchema.optional(),
  })
  .refine((data) => Boolean(data.id || data.targetId), {
    message: '缺少目标 ID',
    path: ['id'],
  });

export const toggleBookmarkSchema = z
  .object({
    id: postIdSchema.optional(),
    postId: postIdSchema.optional(),
  })
  .refine((data) => Boolean(data.id || data.postId), {
    message: '缺少帖子 ID',
    path: ['id'],
  });

export const castVoteSchema = z
  .object({
    postId: postIdSchema,
    optionIndex: z.coerce
      .number()
      .int('选项索引必须为整数')
      .min(0, '选项索引不能为负')
      .max(MAX_POLL_OPTIONS - 1, '选项索引超出上限')
      .optional(),
    optionIndices: z
      .array(
        z.coerce
          .number()
          .int('选项索引必须为整数')
          .min(0, '选项索引不能为负')
          .max(MAX_POLL_OPTIONS - 1, '选项索引超出上限'),
      )
      .min(1, '请至少选择一个选项')
      .max(MAX_POLL_OPTIONS, `最多选择 ${MAX_POLL_OPTIONS} 个选项`)
      .optional(),
  })
  .refine((data) => data.optionIndex !== undefined || (data.optionIndices && data.optionIndices.length > 0), {
    message: '请选择投票选项',
    path: ['optionIndex'],
  })
  .refine((data) => !(data.optionIndex !== undefined && data.optionIndices !== undefined), {
    message: '不能同时提交 optionIndex 和 optionIndices',
    path: ['optionIndices'],
  })
  .refine((data) => !data.optionIndices || new Set(data.optionIndices).size === data.optionIndices.length, {
    message: '投票选项不能重复',
    path: ['optionIndices'],
  });

export const searchPostsQuerySchema = z.object({
  sort: z.enum(['latest', 'hot']).optional(),
  q: z.string().trim().max(100, '搜索关键词最多 100 字').default(''),
  block: z.string().trim().max(64).optional(),
  tag: z.string().trim().max(64).optional(),
  series: z.string().trim().max(MAX_SERIES_NAME_LENGTH).optional(),
  limit: optionalIntParam(1, 30),
  offset: optionalIntParam(0, 300),
});

export const recommendQuerySchema = z.object({
  cursor: z.string().trim().max(256).optional(),
  limit: optionalIntParam(1, 50),
  block: z.string().trim().max(64).optional(),
  includePinned: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const recommendPinSchema = z.object({
  targetType: z.enum(['vote'], {
    errorMap: () => ({ message: 'targetType 仅支持 vote' }),
  }),
  targetId: resourceIdSchema,
  expiresAt: z.string().datetime({ offset: true, message: 'expiresAt 需为合法 ISO 时间' }).nullable().optional(),
});

export const recommendUnpinSchema = z.object({
  targetType: z.enum(PIN_TARGET_TYPES, {
    errorMap: () => ({ message: 'targetType 仅支持 post、timeline 或 vote' }),
  }),
  targetId: resourceIdSchema,
});

export const getBlockQuerySchema = z
  .object({
    id: resourceIdSchema.optional(),
    slug: z.string().trim().min(1).max(64).optional(),
  })
  .refine((data) => Boolean(data.id || data.slug), {
    message: '缺少板块标识',
    path: ['id'],
  });

export const getUserProfileQuerySchema = z.object({
  id: resourceIdSchema.optional(),
  userId: resourceIdSchema.optional(),
});

export const followTargetSchema = z.object({
  targetId: resourceIdSchema,
});

export const getFollowsQuerySchema = z.object({
  userId: resourceIdSchema.optional(),
  type: z.enum(['all', 'followers', 'following']).default('all'),
  limit: optionalIntParam(1, 50),
  offset: optionalIntParam(0, 2000),
});

export type GetPostQuery = z.infer<typeof getPostQuerySchema>;
export type CreatePostInput = z.infer<typeof createPostSchema>;
export type PinPostInput = z.infer<typeof pinPostSchema>;
export type GetCommentsQuery = z.infer<typeof getCommentsQuerySchema>;
export type CreateCommentInput = z.infer<typeof createCommentSchema>;
export type UpdatePostVisibilityInput = z.infer<typeof updatePostVisibilitySchema>;
export type UpdatePostInput = z.infer<typeof updatePostSchema>;
export type DeletePostInput = z.infer<typeof deletePostSchema>;
export type ToggleLikeInput = z.infer<typeof toggleLikeSchema>;
export type ToggleBookmarkInput = z.infer<typeof toggleBookmarkSchema>;
export type CastVoteInput = z.infer<typeof castVoteSchema>;
export type SearchPostsQuery = z.infer<typeof searchPostsQuerySchema>;
export type RecommendQuery = z.infer<typeof recommendQuerySchema>;
export type RecommendPinInput = z.infer<typeof recommendPinSchema>;
export type RecommendUnpinInput = z.infer<typeof recommendUnpinSchema>;
export type GetBlockQuery = z.infer<typeof getBlockQuerySchema>;
export type GetUserProfileQuery = z.infer<typeof getUserProfileQuerySchema>;
export type FollowTargetInput = z.infer<typeof followTargetSchema>;
export type GetFollowsQuery = z.infer<typeof getFollowsQuerySchema>;
