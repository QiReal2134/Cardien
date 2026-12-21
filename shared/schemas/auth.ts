/* ==========================================================================
   Auth & Setup Zod Schemas
   ========================================================================== */

import { z } from 'zod';
import {
  LOGIN_WALL_MODES,
  MAX_PASSWORD_INPUT_LENGTH,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SETUP_PRESETS,
  SITE_THEMES,
  SITE_MODES,
  USERNAME_PATTERN,
} from '../constants';

/**
 * @handle（username）：1–32 位字母 / 数字 / 下划线 / 中文。
 * 不允许手机号形态，避免与手机号登录产生歧义。
 */
export const usernameSchema = z
  .string()
  .transform((v) => v.normalize('NFKC').trim().toLowerCase())
  .pipe(
    z
      .string()
      .regex(USERNAME_PATTERN, '@ 名称需为 1–32 位字母、数字、下划线或中文')
      .refine((v) => !/^1[3-9]\d{9}$/.test(v), '@ 名称不能使用手机号格式')
  );

export const loginSchema = z.object({
  account: z.string().trim().min(1, '请输入用户名或手机号').max(64, '账号长度不能超过 64 位'),
  password: z.string().min(1, '请输入密码').max(MAX_PASSWORD_INPUT_LENGTH, '密码长度超出上限'),
  remember: z.boolean().optional(),
});

export const phoneSchema = z
  .string()
  .trim()
  .regex(/^1[3-9]\d{9}$/, '请输入有效的 11 位手机号');

export const smsCodeSchema = z.string().trim().regex(/^\d{6}$/, '请输入 6 位短信验证码');

const optionalPhoneSchema = z
  .string()
  .trim()
  .transform((v) => (v === '' ? undefined : v))
  .pipe(phoneSchema.optional())
  .optional();

const optionalSmsCodeSchema = z
  .string()
  .trim()
  .transform((v) => (v === '' ? undefined : v))
  .pipe(smsCodeSchema.optional())
  .optional();

export const sendPhoneCodeSchema = z.object({
  phone: phoneSchema,
  purpose: z.enum(['register', 'reset']).default('register'),
});

export const resetPasswordSchema = z.object({
  phone: phoneSchema,
  code: smsCodeSchema,
  newPassword: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `新密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
    .max(MAX_PASSWORD_LENGTH, `新密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
});

export const registerSchema = z
  .object({
    /** 可省略：省略时由昵称自动派生 @handle */
    username: usernameSchema.optional(),
    phone: optionalPhoneSchema,
    smsCode: optionalSmsCodeSchema,
    email: z.string().trim().toLowerCase().email('请输入有效的电子邮箱').max(255).optional(),
    emailCode: z.string().trim().regex(/^\d{6}$/, '请输入 6 位邮箱验证码').optional(),
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
      .max(MAX_PASSWORD_LENGTH, `密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
    nickname: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    name: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    /** 选填：站点开启「注册需邀请码」时由服务端强制校验 */
    inviteCode: z.string().trim().max(128, '邀请码长度不能超过 128 位').optional(),
    remember: z.boolean().optional(),
  })
  .refine((data) => Boolean(data.nickname || data.name), {
    message: '请输入有效昵称（1–24 个字符）',
    path: ['nickname'],
  })
  .superRefine((data, ctx) => {
    if (data.phone && !data.smsCode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '请输入 6 位短信验证码',
        path: ['smsCode'],
      });
    }
    if (!data.phone && data.smsCode) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '请输入有效的 11 位手机号',
        path: ['phone'],
      });
    }
  });

/** 用户自助修改昵称（name）、@handle（username，30 天一次）及邮件提醒开关 */
export const updateProfileSchema = z
  .object({
    nickname: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    name: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    username: usernameSchema.optional(),
    emailNotifyReply: z.boolean().optional(),
    avatarMediaId: z
      .string()
      .trim()
      .min(1, '无效的头像资源 ID')
      .max(64, '无效的头像资源 ID')
      .nullable()
      .optional(),
  })
  .refine(
    (data) => Boolean(data.nickname || data.name || data.username || data.emailNotifyReply !== undefined || data.avatarMediaId !== undefined),
    {
      message: '请至少提交一项需要修改的内容',
      path: ['nickname'],
    },
  );

export const changePasswordSchema = z
  .object({
    oldPassword: z.string().min(1).max(MAX_PASSWORD_INPUT_LENGTH).optional(),
    currentPassword: z.string().min(1).max(MAX_PASSWORD_INPUT_LENGTH).optional(),
    newPassword: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `新密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
      .max(MAX_PASSWORD_LENGTH, `新密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
  })
  .refine((data) => Boolean(data.oldPassword || data.currentPassword), {
    message: '请输入当前密码',
    path: ['oldPassword'],
  })
  .refine((data) => (data.oldPassword ?? data.currentPassword) !== data.newPassword, {
    message: '新密码不能与当前密码相同',
    path: ['newPassword'],
  });

export const setupInitializeSchema = z.object({
  setupToken: z.string().trim().max(256).optional(),
  adminUsername: usernameSchema,
  adminPassword: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `管理员密码需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
    .max(MAX_PASSWORD_LENGTH, `管理员密码需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
  siteName: z.string().trim().min(1).max(40).optional(),
  siteMode: z.enum(SITE_MODES).optional(),
  siteIntro: z.string().trim().max(160).optional(),
  siteTheme: z.enum(SITE_THEMES).optional(),
  loginWall: z.enum(LOGIN_WALL_MODES).optional(),
  preset: z.enum(SETUP_PRESETS).optional(),
});

export const createInviteCodeSchema = z.object({
  maxUses: z
    .number()
    .int('有效人数须为整数')
    .min(1, '有效人数至少为 1')
    .max(100_000, '有效人数超出上限')
    .default(1),
  note: z.string().trim().max(64, '备注最多 64 个字符').optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type SetupInitializeInput = z.infer<typeof setupInitializeSchema>;
export type CreateInviteCodeInput = z.infer<typeof createInviteCodeSchema>;
