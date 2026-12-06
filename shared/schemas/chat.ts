/* ==========================================================================
   Chat Zod Schemas（唯一公共聊天室：固定归一化至 'public'）
   ========================================================================== */

import { z } from 'zod';
import {
  CHAT_MAX_MESSAGE_LENGTH,
  CHAT_ROOM_IDS,
  DEFAULT_CHAT_ROOM_ID,
} from '../constants';

const optionalIntParam = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null || v === undefined ? undefined : v),
    z.coerce.number().int().min(min).max(max).optional(),
  );

export const chatRoomIdSchema = z.enum(CHAT_ROOM_IDS, {
  errorMap: () => ({ message: '聊天室不存在' }),
});

/** 兼容旧请求参数，统一归一化至唯一公共聊天室 'public' */
const normalizedChatRoomSchema = z
  .preprocess(() => DEFAULT_CHAT_ROOM_ID, chatRoomIdSchema)
  .default(DEFAULT_CHAT_ROOM_ID);

export const getChatMessagesQuerySchema = z
  .object({
    room: normalizedChatRoomSchema,
    limit: optionalIntParam(1, 100),
    after: z.string().trim().max(64).optional(),
    afterId: z.string().trim().max(64).optional(),
    before: z.string().trim().max(64).optional(),
    beforeId: z.string().trim().max(64).optional(),
    recallAfter: z.string().trim().max(64).optional(),
  })
  .refine((data) => !(data.after && data.before), {
    message: 'after 与 before 参数不可同时使用',
    path: ['after'],
  });

export const sendChatMessageSchema = z.object({
  room: normalizedChatRoomSchema,
  roomId: z.preprocess(() => DEFAULT_CHAT_ROOM_ID, chatRoomIdSchema).optional(),
  content: z
    .string()
    .trim()
    .min(1, '消息内容不能为空')
    .max(CHAT_MAX_MESSAGE_LENGTH, `单条消息最多 ${CHAT_MAX_MESSAGE_LENGTH} 字`),
  replyToId: z.string().trim().min(1).max(64).nullable().optional(),
});

export const deleteChatMessageSchema = z.object({
  id: z.string().trim().min(1, '缺少消息 ID').max(64, '无效的消息 ID'),
});

export const createDirectMessageSchema = z
  .object({
    toUserId: z.string().trim().max(64).optional(),
    toAccount: z.string().trim().max(191).optional(),
    content: z
      .string()
      .trim()
      .min(1, '私信内容需在 1–2000 字之间')
      .max(2000, '私信内容需在 1–2000 字之间'),
  })
  .refine((data) => Boolean(data.toUserId || data.toAccount), {
    message: '请指定收件人',
    path: ['toUserId'],
  });

export const markNotificationsReadSchema = z.object({
  id: z.string().trim().max(64).optional(),
});

export type GetChatMessagesQuery = z.infer<typeof getChatMessagesQuerySchema>;
export type SendChatMessageInput = z.infer<typeof sendChatMessageSchema>;
export type DeleteChatMessageInput = z.infer<typeof deleteChatMessageSchema>;
export type CreateDirectMessageInput = z.infer<typeof createDirectMessageSchema>;
export type MarkNotificationsReadInput = z.infer<typeof markNotificationsReadSchema>;
