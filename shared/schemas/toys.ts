import { z } from 'zod';

export const TOY_TRANSFER_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const TOY_TRANSFER_MAX_TEXT_LEN = 200_000;
export const TOY_TRANSFER_TTL_OPTIONS = [10, 60, 1440] as const;
export const TOY_QUIZ_QUESTION_COUNT = 10;

export const createTransferTextSchema = z.object({
  textContent: z
    .string()
    .trim()
    .min(1, '请输入要传输的文字或代码')
    .max(TOY_TRANSFER_MAX_TEXT_LEN, '文本内容不能超过 200,000 字'),
  ttlMinutes: z
    .number()
    .int()
    .refine((v): v is 10 | 60 | 1440 => v === 10 || v === 60 || v === 1440, '有效期无效')
    .default(1440),
});

export const quizQuestionSchema = z
  .object({
    prompt: z.string().trim().min(1, '请填写题目内容').max(120, '题目最多 120 字'),
    options: z
      .array(z.string().trim().min(1, '选项不能为空').max(60, '选项最多 60 字'))
      .min(2, '至少需要 2 个选项')
      .max(4, '最多 4 个选项'),
    correctIndex: z.number().int().min(0).max(3),
  })
  .refine((q) => q.correctIndex < q.options.length, {
    message: '正确选项索引超出范围',
    path: ['correctIndex'],
  });

export const createQuizSchema = z.object({
  title: z.string().trim().min(1, '请填写考验标题').max(60, '标题最多 60 字'),
  questions: z
    .array(quizQuestionSchema)
    .length(TOY_QUIZ_QUESTION_COUNT, `必须编制正好 ${TOY_QUIZ_QUESTION_COUNT} 道题目`),
});

export const updateQuizTitleSchema = z.object({
  title: z.string().trim().min(1, '请填写考验标题').max(60, '标题最多 60 字'),
});

export const submitQuizSchema = z.object({
  takerName: z.string().trim().max(30, '昵称最多 30 字').optional(),
  answers: z
    .array(z.number().int().min(0).max(3))
    .length(TOY_QUIZ_QUESTION_COUNT, `请完成全部 ${TOY_QUIZ_QUESTION_COUNT} 道题目`),
});

export const createChallengeSchema = z.object({
  theme: z.string().trim().min(1, '请填写挑战主题').max(80, '主题最多 80 字'),
  description: z.string().trim().max(300, '简介最多 300 字').optional().default(''),
});

export const createChallengeQuestionSchema = z.object({
  content: z.string().trim().min(1, '请输入提问内容').max(500, '提问最多 500 字'),
});

export const answerChallengeQuestionSchema = z.object({
  answer: z.string().trim().min(1, '请输入回答内容').max(1000, '回答最多 1000 字'),
});
