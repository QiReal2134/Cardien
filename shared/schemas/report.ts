/* ==========================================================================
   Community Content Report Zod Schemas
   ========================================================================== */

import { z } from 'zod';
import {
  REPORT_REASON_CODES,
  REPORT_STATUSES,
  REPORT_TARGET_TYPES,
} from '../constants';

export const createReportSchema = z.object({
  targetType: z.enum(REPORT_TARGET_TYPES, {
    errorMap: () => ({ message: '不支持的举报目标类型' }),
  }),
  targetId: z.string().trim().min(1, '缺少被举报对象 ID').max(64, '无效的被举报对象 ID'),
  reasonCode: z.enum(REPORT_REASON_CODES, {
    errorMap: () => ({ message: '请选择有效的举报原因' }),
  }),
  detail: z.string().trim().max(500, '补充说明最多 500 字').optional(),
});

export const resolveReportSchema = z.object({
  id: z.string().trim().min(1, '缺少举报记录 ID').max(64),
  status: z.enum(['resolved', 'dismissed'] as const),
  note: z.string().trim().max(200).optional(),
});

export const reportStatusSchema = z.enum(REPORT_STATUSES);

export type CreateReportInput = z.infer<typeof createReportSchema>;
export type ResolveReportInput = z.infer<typeof resolveReportSchema>;
