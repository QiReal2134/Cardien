/* ==========================================================================
   Quick Feedback / Issue Report Zod Schema
   ========================================================================== */

import { z } from 'zod';
import { FEEDBACK_CATEGORIES, FEEDBACK_LIMITS } from '../constants';
import { isSafeHttpOrRelativeUrl } from './admin';

export const createFeedbackSchema = z.object({
  category: z.enum(FEEDBACK_CATEGORIES, {
    errorMap: () => ({ message: '请选择有效的反馈类型' }),
  }),
  title: z
    .string()
    .trim()
    .min(FEEDBACK_LIMITS.TITLE_MIN, `标题至少 ${FEEDBACK_LIMITS.TITLE_MIN} 个字`)
    .max(FEEDBACK_LIMITS.TITLE_MAX, `标题最多 ${FEEDBACK_LIMITS.TITLE_MAX} 个字`),
  content: z
    .string()
    .trim()
    .min(FEEDBACK_LIMITS.CONTENT_MIN, `问题描述至少 ${FEEDBACK_LIMITS.CONTENT_MIN} 个字`)
    .max(FEEDBACK_LIMITS.CONTENT_MAX, `问题描述最多 ${FEEDBACK_LIMITS.CONTENT_MAX} 个字`),
  pageUrl: z
    .string()
    .trim()
    .max(FEEDBACK_LIMITS.PAGE_URL_MAX, `页面路径最多 ${FEEDBACK_LIMITS.PAGE_URL_MAX} 个字符`)
    .refine((v) => isSafeHttpOrRelativeUrl(v, true), '页面路径仅支持 http(s):// 或站内相对路径')
    .optional(),
  contact: z
    .string()
    .trim()
    .max(FEEDBACK_LIMITS.CONTACT_MAX, `联系方式最多 ${FEEDBACK_LIMITS.CONTACT_MAX} 个字符`)
    .optional(),
});

export type CreateFeedbackInput = z.infer<typeof createFeedbackSchema>;
