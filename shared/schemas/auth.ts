/* ==========================================================================
   Auth & Setup Zod Schemas
   ========================================================================== */

import { z } from 'zod';
import {
  LOGIN_WALL_MODES,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SITE_THEMES,
} from '../constants';

export const loginSchema = z.object({
  account: z.string().trim().min(1, '请输入学号/工号或校园邮箱').max(64, '账号长度不能超过 64 位'),
  password: z.string().min(1, '请输入密码').max(MAX_PASSWORD_LENGTH, '密码长度超出上限'),
  remember: z.boolean().optional(),
});

export const phoneSchema = z
  .string()
  .trim()
  .regex(/^1[3-9]\d{9}$/, '请输入有效的 11 位手机号');

export const sendPhoneCodeSchema = z.object({
  phone: phoneSchema,
});

export const registerSchema = z
  .object({
    account: z.string().trim().min(1, '请输入学号或校园邮箱').max(64, '账号长度不能超过 64 位'),
    phone: phoneSchema,
    smsCode: z.string().trim().regex(/^\d{6}$/, '请输入 6 位短信验证码'),
    password: z
      .string()
      .min(MIN_PASSWORD_LENGTH, `密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
      .max(MAX_PASSWORD_LENGTH, `密码长度需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
    nickname: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    name: z.string().trim().min(1, '昵称不能为空').max(24, '昵称最多 24 个字符').optional(),
    inviteCode: z.string().trim().min(1, '请输入邀请码').max(128, '邀请码长度不能超过 128 位'),
    remember: z.boolean().optional(),
  })
  .refine((data) => Boolean(data.nickname || data.name), {
    message: '请输入有效昵称（1–24 个字符）',
    path: ['nickname'],
  });

export const changePasswordSchema = z
  .object({
    oldPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH).optional(),
    currentPassword: z.string().min(1).max(MAX_PASSWORD_LENGTH).optional(),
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
  adminStudentId: z.string().trim().min(1, '管理员学号不能为空').max(64, '管理员学号不能超过 64 位'),
  adminPassword: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `管理员密码需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`)
    .max(MAX_PASSWORD_LENGTH, `管理员密码需为 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 位`),
  siteName: z.string().trim().min(1).max(40).optional(),
  siteTheme: z.enum(SITE_THEMES).optional(),
  studentIdPattern: z.string().trim().max(120).optional(),
  loginWall: z.enum(LOGIN_WALL_MODES).optional(),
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
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
export type SetupInitializeInput = z.infer<typeof setupInitializeSchema>;
export type CreateInviteCodeInput = z.infer<typeof createInviteCodeSchema>;
