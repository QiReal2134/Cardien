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
  MIN_POLL_OPTIONS,
  PIN_TARGET_TYPES,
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

export const getPostQuerySchema = z.object({
  id: postIdSchema.optional(),
  saved: z.enum(['0', '1']).optional(),
  mine: z.enum(['0', '1']).optional(),
  liked: z.enum(['0', '1']).optional(),
  block: z.string().trim().max(64).optional(),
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
    mediaIds: z.array(resourceIdSchema).max(MAX_IMAGES_PER_POST, `最多附加 ${MAX_IMAGES_PER_POST} 张图片`).optional(),
    pollOptions: z
      .array(z.string().trim().min(1, '投票选项不能为空').max(MAX_POLL_OPTION_LENGTH, `投票选项最多 ${MAX_POLL_OPTION_LENGTH} 字`))
      .max(MAX_POLL_OPTIONS, `投票最多支持 ${MAX_POLL_OPTIONS} 个选项`)
      .optional(),
  })
  .refine(
    (data) => !data.pollOptions || data.pollOptions.length === 0 || data.pollOptions.length >= MIN_POLL_OPTIONS,
    {
      message: `投票至少需要 ${MIN_POLL_OPTIONS} 个有效选项`,
      path: ['pollOptions'],
    },
  );

export const pinPostSchema = z.object({
  id: postIdSchema,
});

export const getCommentsQuerySchema = z
  .object({
    postId: postIdSchema.optional(),
    id: postIdSchema.optional(),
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

export const updatePostVisibilitySchema = z.object({
  id: postIdSchema,
  visibility: z.enum(POST_VISIBILITIES),
  allowedUserIds: z.array(resourceIdSchema).max(100, '可见白名单最多 100 人').optional(),
});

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

export const castVoteSchema = z.object({
  postId: postIdSchema,
  optionIndex: z.coerce
    .number()
    .int('选项索引必须为整数')
    .min(0, '选项索引不能为负')
    .max(MAX_POLL_OPTIONS - 1, '选项索引超出上限'),
});

export const searchPostsQuerySchema = z.object({
  q: z.string().trim().max(100, '搜索关键词最多 100 字').default(''),
  block: z.string().trim().max(64).optional(),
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

export type GetPostQuery = z.infer<typeof getPostQuerySchema>;
export type CreatePostInput = z.infer<typeof createPostSchema>;
export type PinPostInput = z.infer<typeof pinPostSchema>;
export type GetCommentsQuery = z.infer<typeof getCommentsQuerySchema>;
export type CreateCommentInput = z.infer<typeof createCommentSchema>;
export type UpdatePostVisibilityInput = z.infer<typeof updatePostVisibilitySchema>;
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
