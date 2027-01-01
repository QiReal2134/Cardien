/* ==========================================================================
   Email Verification, Password Reset & Newsletter Subscription Routes (SMTP)
   ========================================================================== */

import { randomInt } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import {
  ERROR_CODES,
  PHONE_VERIFICATION_MAX_ATTEMPTS,
} from '../../shared/constants';
import { isEffectivelyBanned } from '../../shared/ban';
import { canAdminCap } from '../../shared/permissions';
import {
  emailSubscribeSchema,
  resetPasswordByEmailSchema,
  sendEmailCodeSchema,
} from '../../shared/schemas/blog';
import { z } from 'zod';
import type { DbTransaction } from '../db/client';
import { getCachedSiteConfigRow } from '../db/queries/config';
import {
  emailSubscriptions,
  emailVerificationCodes,
  sessions,
  users,
} from '../db/schema';
import {
  checkRouteRateLimit,
  clearAuthLockout,
  getAuthLockoutState,
  recordAuthFailure,
} from '../middleware/rate-limit';
import { MailDeliveryError } from '../services/mailer';
import {
  hashPassword,
  randomId,
  randomToken,
  safeTokenEqual,
  sha256Hex,
} from '../services/password';
import {
  fail,
  ok,
  parseJsonBody,
  scheduleBackground,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

export type EmailCodePurpose = 'register' | 'reset' | 'bind';

export class EmailVerificationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 429 = 400,
  ) {
    super(message);
    this.name = 'EmailVerificationError';
  }
}

export function emailCodeHash(email: string, code: string): string {
  return sha256Hex(`email:${email.toLowerCase()}:${code}`);
}

export async function verifyAndClaimEmailCodeAttempt(
  db: AppDeps['db'],
  email: string,
  code: string,
  nowMs: number,
  expectedPurpose: EmailCodePurpose,
): Promise<string> {
  const cleanEmail = email.trim().toLowerCase();
  const nowDate = new Date(nowMs);
  const claimed = await db
    .update(emailVerificationCodes)
    .set({
      attempts: sql`${emailVerificationCodes.attempts} + 1`,
      updatedAt: nowDate,
    })
    .where(
      and(
        eq(emailVerificationCodes.email, cleanEmail),
        eq(emailVerificationCodes.purpose, expectedPurpose),
        isNull(emailVerificationCodes.consumedAt),
        gt(emailVerificationCodes.expiresAt, nowDate),
        lt(emailVerificationCodes.attempts, PHONE_VERIFICATION_MAX_ATTEMPTS),
      ),
    )
    .returning({
      codeHash: emailVerificationCodes.codeHash,
      attempts: emailVerificationCodes.attempts,
    });

  const row = claimed[0];
  if (!row) {
    const [existing] = await db
      .select({
        purpose: emailVerificationCodes.purpose,
        consumedAt: emailVerificationCodes.consumedAt,
        expiresAt: emailVerificationCodes.expiresAt,
        attempts: emailVerificationCodes.attempts,
      })
      .from(emailVerificationCodes)
      .where(
        and(
          eq(emailVerificationCodes.email, cleanEmail),
          eq(emailVerificationCodes.purpose, expectedPurpose),
        ),
      )
      .limit(1);
    if (
      existing &&
      !existing.consumedAt &&
      existing.expiresAt.getTime() > nowMs &&
      Number(existing.attempts) >= PHONE_VERIFICATION_MAX_ATTEMPTS
    ) {
      throw new EmailVerificationError(
        ERROR_CODES.INVALID_PHONE_CODE,
        '验证码错误次数过多，请重新获取',
        429,
      );
    }
    throw new EmailVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
  }
  const expected = emailCodeHash(cleanEmail, code);
  if (!safeTokenEqual(row.codeHash, expected)) {
    if (Number(row.attempts) >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
      throw new EmailVerificationError(
        ERROR_CODES.INVALID_PHONE_CODE,
        '验证码错误次数过多，请重新获取',
        429,
      );
    }
    throw new EmailVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码不正确', 400);
  }
  return expected;
}

export async function consumeEmailVerificationCode(
  tx: DbTransaction,
  email: string,
  expectedPurpose: EmailCodePurpose,
  expectedHash: string,
  nowMs: number,
): Promise<void> {
  const cleanEmail = email.trim().toLowerCase();
  const nowDate = new Date(nowMs);
  const consumed = await tx
    .update(emailVerificationCodes)
    .set({ consumedAt: nowDate, updatedAt: nowDate })
    .where(
      and(
        eq(emailVerificationCodes.email, cleanEmail),
        eq(emailVerificationCodes.purpose, expectedPurpose),
        eq(emailVerificationCodes.codeHash, expectedHash),
        isNull(emailVerificationCodes.consumedAt),
        gt(emailVerificationCodes.expiresAt, nowDate),
      ),
    )
    .returning({ email: emailVerificationCodes.email });

  if (consumed.length === 0) {
    throw new EmailVerificationError(
      ERROR_CODES.INVALID_PHONE_CODE,
      '邮箱验证码已使用或已过期，请重新获取',
      400,
    );
  }
}

export function createMailRoutes(deps: AppDeps) {
  const { db, kv, env } = deps;

  return new Hono<AppHonoEnv>()
    .post('/auth/email/send', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const ipLimit = await checkRouteRateLimit(kv, 'auth_email_ip', clientIp, 15, 60 * 60_000, nowMs);
      if (!ipLimit.allowed) {
        c.header('Retry-After', String(ipLimit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '邮箱验证码请求过于频繁', 429);
      }

      const parsed = await parseJsonBody(c, sendEmailCodeSchema);
      if (!parsed.ok) return parsed.response;
      const { email, purpose } = parsed.data;

      const { initialized, config } = await getCachedSiteConfigRow(db, kv);
      if (!initialized) {
        return fail(c, ERROR_CODES.NOT_INITIALIZED, '站点尚未完成初始化，暂不开放邮箱验证', 403);
      }

      const caller = c.get('user');
      if (purpose === 'bind' && !caller) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再绑定邮箱', 401);
      }

      const emailKey = sha256Hex(email);
      const cooldownKey = `email:cooldown:${emailKey}`;
      const cooldownSec = env.SMS_RESEND_COOLDOWN_SEC;
      const cd = await kv.incrWithTtl(cooldownKey, cooldownSec);
      if (cd > 1) {
        c.header('Retry-After', String(cooldownSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, `请 ${cooldownSec} 秒后重试`, 429);
      }

      const emailLimit = await checkRouteRateLimit(
        kv,
        'auth_email_send_addr',
        emailKey,
        5,
        60 * 60_000,
        nowMs,
      );
      if (!emailLimit.allowed) {
        await kv.delete(cooldownKey).catch(() => {});
        c.header('Retry-After', String(emailLimit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '该邮箱获取验证码过于频繁，请稍后再试', 429);
      }

      const existing = await db
        .select({
          id: users.id,
          emailVerified: users.emailVerified,
          isBanned: users.isBanned,
          bannedUntil: users.bannedUntil,
        })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if (purpose === 'register' && existing.length > 0) {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该邮箱已被占用', 409);
      }
      if (
        purpose === 'bind' &&
        existing.length > 0 &&
        (existing[0]!.id !== caller!.id || existing[0]!.emailVerified)
      ) {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该邮箱已被占用', 409);
      }

      const mailSender = deps.mailSender;
      if (purpose === 'reset') {
        const target = existing[0];
        if (
          !target ||
          !target.emailVerified ||
          isEffectivelyBanned(target.isBanned, target.bannedUntil, nowMs) ||
          !mailSender?.enabled
        ) {
          /* 找回密码统一返回 200，不暴露邮箱是否已注册、是否封禁或 SMTP 异常 */
          return ok(c, { sent: true, expiresIn: env.SMS_CODE_TTL_SEC, resendAfter: cooldownSec });
        }

        const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
        const now = new Date(nowMs);
        const expiresAt = new Date(nowMs + env.SMS_CODE_TTL_SEC * 1000);
        await db
          .insert(emailVerificationCodes)
          .values({
            email,
            purpose: 'reset',
            codeHash: emailCodeHash(email, code),
            attempts: 0,
            expiresAt,
            consumedAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: emailVerificationCodes.email,
            set: {
              purpose: 'reset',
              codeHash: emailCodeHash(email, code),
              attempts: 0,
              expiresAt,
              consumedAt: null,
              updatedAt: now,
            },
          });

        /* 异步派发重置密码邮件，消除同步 SMTP 时序与 503 差异导致的邮箱枚举预言机 */
        scheduleBackground(
          c,
          deps,
          mailSender
            .send({
              to: email,
              subject: `[${config.siteName}] 重置密码验证码：${code}`,
              text: `您的重置密码验证码为：${code}（${Math.floor(env.SMS_CODE_TTL_SEC / 60)} 分钟内有效）。如非本人操作请忽略。`,
            })
            .catch((err) => {
              void kv.delete(cooldownKey).catch(() => {});
              console.error(
                '[mail][reset] async delivery failed:',
                err instanceof Error ? err.message : String(err),
              );
            }),
        );

        return ok(c, { sent: true, expiresIn: env.SMS_CODE_TTL_SEC, resendAfter: cooldownSec });
      }

      if (!mailSender?.enabled) {
        await kv.delete(cooldownKey).catch(() => {});
        return fail(c, ERROR_CODES.STORAGE_UNAVAILABLE, 'SMTP 邮件服务未配置', 503);
      }

      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      try {
        await mailSender.send({
          to: email,
          subject: `[${config.siteName}] 验证码：${code}`,
          text: `您的验证码为：${code}（${Math.floor(env.SMS_CODE_TTL_SEC / 60)} 分钟内有效）。如非本人操作请忽略。`,
        });
      } catch (err) {
        await kv.delete(cooldownKey).catch(() => {});
        if (err instanceof MailDeliveryError) {
          return fail(c, ERROR_CODES.INTERNAL_ERROR, err.message, 503);
        }
        throw err;
      }

      const now = new Date(nowMs);
      const expiresAt = new Date(nowMs + env.SMS_CODE_TTL_SEC * 1000);
      await db
        .insert(emailVerificationCodes)
        .values({
          email,
          purpose,
          codeHash: emailCodeHash(email, code),
          attempts: 0,
          expiresAt,
          consumedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: emailVerificationCodes.email,
          set: {
            purpose,
            codeHash: emailCodeHash(email, code),
            attempts: 0,
            expiresAt,
            consumedAt: null,
            updatedAt: now,
          },
        });

      const isDevEcho = env.NODE_ENV !== 'production' && !env.SMTP_HOST;
      return ok(c, {
        sent: true,
        expiresIn: env.SMS_CODE_TTL_SEC,
        resendAfter: cooldownSec,
        ...(isDevEcho ? { devCode: code } : {}),
      });
    })

    .post('/auth/email/bind', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);

      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const [rlIp, rlUser] = await Promise.all([
        checkRouteRateLimit(kv, 'auth_email_bind_ip', clientIp, 20, 60_000, nowMs),
        checkRouteRateLimit(kv, 'auth_email_bind_user', user.id, 15, 60_000, nowMs),
      ]);
      if (!rlIp.allowed || !rlUser.allowed) {
        const retry = Math.max(rlIp.retryAfterSec, rlUser.retryAfterSec, 1);
        c.header('Retry-After', String(retry));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(
        c,
        z.object({
          email: sendEmailCodeSchema.shape.email,
          code: z.string().trim().regex(/^\d{6}$/, '请输入 6 位邮箱验证码'),
        }),
      );
      if (!parsed.ok) return parsed.response;
      const { email, code } = parsed.data;
      const now = new Date(nowMs);

      try {
        const expectedHash = await verifyAndClaimEmailCodeAttempt(db, email, code, nowMs, 'bind');
        await db.transaction(async (tx) => {
          const dup = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
          if (dup.length > 0 && dup[0]!.id !== user.id) {
            throw new Error('EMAIL_EXISTS');
          }
          await consumeEmailVerificationCode(tx, email, 'bind', expectedHash, nowMs);
          await tx
            .update(users)
            .set({ email, emailVerified: true, updatedAt: now })
            .where(eq(users.id, user.id));
        });
        return ok(c, { email, emailVerified: true });
      } catch (err) {
        if (err instanceof Error && err.message === 'EMAIL_EXISTS') {
          return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该邮箱已被其他账号绑定', 409);
        }
        if (err instanceof EmailVerificationError) {
          return fail(c, err.code, err.message, err.status);
        }
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
      }
    })

    .post('/auth/email/reset-password', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rlIp = await checkRouteRateLimit(kv, 'auth_email_reset', clientIp, 15, 60_000, nowMs);
      if (!rlIp.allowed) {
        c.header('Retry-After', String(rlIp.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁', 429);
      }

      const parsed = await parseJsonBody(c, resetPasswordByEmailSchema);
      if (!parsed.ok) return parsed.response;
      const { email, code, newPassword } = parsed.data;
      const emailKey = sha256Hex(email);
      const now = new Date(nowMs);

      const rlEmail = await checkRouteRateLimit(
        kv,
        'auth_email_reset_addr',
        emailKey,
        10,
        60_000,
        nowMs,
      );
      if (!rlEmail.allowed) {
        c.header('Retry-After', String(rlEmail.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码请求过于频繁，请稍后再试', 429);
      }

      const lockState = await getAuthLockoutState(
        db,
        kv,
        'reset_password_email',
        emailKey,
        clientIp,
        nowMs,
      );
      if (lockState.locked) {
        c.header('Retry-After', String(Math.max(1, lockState.retryAfterSec)));
        return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
      }

      let expectedHash: string;
      try {
        expectedHash = await verifyAndClaimEmailCodeAttempt(db, email, code, nowMs, 'reset');
      } catch (err) {
        const nextLock = await recordAuthFailure(
          db,
          kv,
          'reset_password_email',
          emailKey,
          clientIp,
          nowMs,
        );
        if (nextLock.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
        }
        if (err instanceof EmailVerificationError) {
          return fail(c, err.code, err.message, err.status);
        }
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
      }

      const [target] = await db
        .select({
          id: users.id,
          name: users.name,
          emailVerified: users.emailVerified,
          isBanned: users.isBanned,
          bannedUntil: users.bannedUntil,
        })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (
        !target ||
        !target.emailVerified ||
        isEffectivelyBanned(target.isBanned, target.bannedUntil, nowMs)
      ) {
        const nextLock = await recordAuthFailure(
          db,
          kv,
          'reset_password_email',
          emailKey,
          clientIp,
          nowMs,
        );
        if (nextLock.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱未绑定或验证码无效', 400);
      }

      const nextHash = await hashPassword(newPassword);
      try {
        await db.transaction(async (tx) => {
          await consumeEmailVerificationCode(tx, email, 'reset', expectedHash, nowMs);
          await tx.update(users).set({ passwordHash: nextHash, updatedAt: now }).where(eq(users.id, target.id));
          await tx.delete(sessions).where(eq(sessions.userId, target.id));
          await writeAudit(tx, { id: target.id, name: target.name }, 'reset_password_email', 'user', target.id, '通过邮箱验证码重置密码', now);
        });
      } catch (err) {
        if (err instanceof EmailVerificationError) {
          return fail(c, err.code, err.message, err.status);
        }
        throw err;
      }

      await clearAuthLockout(db, kv, 'reset_password_email', emailKey, clientIp);
      return ok(c, { reset: true });
    })

    /* Newsletter 邮件订阅（双重确认 Double Opt-In）、确认与退订 */
    .post('/newsletter/subscribe', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'newsletter_sub', clientIp, 10, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '订阅请求过于频繁', 429);
      }

      const parsed = await parseJsonBody(c, emailSubscribeSchema);
      if (!parsed.ok) return parsed.response;
      const { email } = parsed.data;
      const user = c.get('user');
      const callerOwnsVerifiedEmail = Boolean(
        user && user.email && user.emailVerified && user.email.toLowerCase() === email,
      );
      const now = new Date(nowMs);

      const [existing] = await db
        .select({
          id: emailSubscriptions.id,
          userId: emailSubscriptions.userId,
          status: emailSubscriptions.status,
          unsubscribeToken: emailSubscriptions.unsubscribeToken,
        })
        .from(emailSubscriptions)
        .where(eq(emailSubscriptions.email, email))
        .limit(1);

      if (existing && existing.status === 'active') {
        if (callerOwnsVerifiedEmail && existing.userId !== user!.id) {
          await db
            .update(emailSubscriptions)
            .set({ userId: user!.id, updatedAt: now })
            .where(eq(emailSubscriptions.id, existing.id));
        }
        /* 已激活订阅不重复发信（防垃圾邮件放大），且对非本人请求返回一致响应避免订阅状态预言机 */
        return ok(c, {
          subscribed: true,
          pending: !callerOwnsVerifiedEmail,
          email,
        });
      }

      const emailKey = sha256Hex(email);
      const emailRl = await checkRouteRateLimit(
        kv,
        'newsletter_sub_addr',
        emailKey,
        3,
        60 * 60_000,
        nowMs,
      );
      if (!emailRl.allowed) {
        c.header('Retry-After', String(emailRl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '该邮箱确认请求过于频繁，请稍后再试', 429);
      }

      const confirmToken = sha256Hex(`confirm:${email}:${randomToken()}`);
      if (existing) {
        await db
          .update(emailSubscriptions)
          .set({
            status: 'pending',
            confirmToken,
            ...(callerOwnsVerifiedEmail ? { userId: user!.id } : {}),
            updatedAt: now,
          })
          .where(eq(emailSubscriptions.id, existing.id));
      } else {
        const unsubToken = sha256Hex(`${email}:${randomToken()}`);
        await db.insert(emailSubscriptions).values({
          id: randomId('sub'),
          email,
          userId: callerOwnsVerifiedEmail ? user!.id : null,
          status: 'pending',
          unsubscribeToken: unsubToken,
          confirmToken,
          createdAt: now,
          updatedAt: now,
        });
      }

      if (deps.mailSender?.enabled) {
        const { config } = await getCachedSiteConfigRow(db, kv);
        const origin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const confirmUrl = `${origin.replace(/\/+$/, '')}/api/newsletter/confirm?token=${encodeURIComponent(confirmToken)}`;
        scheduleBackground(
          c,
          deps,
          deps.mailSender
            .send({
              to: email,
              subject: `请确认订阅 ${config.siteName}`,
              text: `请点击以下链接确认订阅 ${config.siteName} 的最新内容更新：\n${confirmUrl}\n\n如非本人操作，请直接忽略此邮件。`,
            })
            .catch(() => {}),
        );
      }

      return ok(c, { subscribed: true, pending: true, email });
    })

    .get('/newsletter/confirm', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'newsletter_confirm', clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const token = (c.req.query('token') || '').trim();
      if (!token) return fail(c, ERROR_CODES.VALIDATION_ERROR, '缺少确认令牌', 400);

      const now = new Date(nowMs);
      const [confirmed] = await db
        .update(emailSubscriptions)
        .set({ status: 'active', confirmToken: null, updatedAt: now })
        .where(
          and(
            eq(emailSubscriptions.confirmToken, token),
            eq(emailSubscriptions.status, 'pending'),
          ),
        )
        .returning({
          email: emailSubscriptions.email,
          unsubscribeToken: emailSubscriptions.unsubscribeToken,
        });

      if (!confirmed) {
        return c.html(
          '<!doctype html><html><meta charset="utf-8"><body><h3>订阅确认链接无效或已失效</h3></body></html>',
          400,
        );
      }

      if (deps.mailSender?.enabled) {
        const { config } = await getCachedSiteConfigRow(db, kv);
        const origin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const unsubUrl = `${origin.replace(/\/+$/, '')}/api/newsletter/unsubscribe?token=${encodeURIComponent(confirmed.unsubscribeToken)}`;
        scheduleBackground(
          c,
          deps,
          deps.mailSender
            .send({
              to: confirmed.email,
              subject: `欢迎订阅 ${config.siteName}`,
              text: `您已成功订阅 ${config.siteName} 的最新内容更新。\n退订链接：${unsubUrl}`,
            })
            .catch(() => {}),
        );
      }

      return c.html('<!doctype html><html><meta charset="utf-8"><body><h3>已成功确认邮件订阅</h3></body></html>');
    })

    .post('/newsletter/confirm', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'newsletter_confirm', clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, z.object({ token: z.string().trim().min(10).max(128) }));
      if (!parsed.ok) return parsed.response;

      const now = new Date(nowMs);
      const [confirmed] = await db
        .update(emailSubscriptions)
        .set({ status: 'active', confirmToken: null, updatedAt: now })
        .where(
          and(
            eq(emailSubscriptions.confirmToken, parsed.data.token),
            eq(emailSubscriptions.status, 'pending'),
          ),
        )
        .returning({
          email: emailSubscriptions.email,
          unsubscribeToken: emailSubscriptions.unsubscribeToken,
        });

      if (!confirmed) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '确认令牌无效或已失效', 400);
      }

      if (deps.mailSender?.enabled) {
        const { config } = await getCachedSiteConfigRow(db, kv);
        const origin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const unsubUrl = `${origin.replace(/\/+$/, '')}/api/newsletter/unsubscribe?token=${encodeURIComponent(confirmed.unsubscribeToken)}`;
        scheduleBackground(
          c,
          deps,
          deps.mailSender
            .send({
              to: confirmed.email,
              subject: `欢迎订阅 ${config.siteName}`,
              text: `您已成功订阅 ${config.siteName} 的最新内容更新。\n退订链接：${unsubUrl}`,
            })
            .catch(() => {}),
        );
      }

      return ok(c, { confirmed: true, email: confirmed.email });
    })

    .get('/newsletter/unsubscribe', async (c) => {
      const token = (c.req.query('token') || '').trim();
      if (!token) return fail(c, ERROR_CODES.VALIDATION_ERROR, '缺少退订令牌', 400);
      await db
        .update(emailSubscriptions)
        .set({ status: 'unsubscribed', confirmToken: null, updatedAt: new Date() })
        .where(eq(emailSubscriptions.unsubscribeToken, token));
      return c.html('<!doctype html><html><meta charset="utf-8"><body><h3>已成功退订邮件更新</h3></body></html>');
    })

    .post('/newsletter/unsubscribe', async (c) => {
      const parsed = await parseJsonBody(c, z.object({ token: z.string().trim().min(10).max(128) }));
      if (!parsed.ok) return parsed.response;
      await db
        .update(emailSubscriptions)
        .set({ status: 'unsubscribed', confirmToken: null, updatedAt: new Date() })
        .where(eq(emailSubscriptions.unsubscribeToken, parsed.data.token));
      return ok(c, { unsubscribed: true });
    })

    .get('/admin/newsletter/stats', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权查看订阅统计', 403);
      }
      const rows = await db
        .select({
          status: emailSubscriptions.status,
          cnt: sql<number>`COUNT(*)::int`,
        })
        .from(emailSubscriptions)
        .groupBy(emailSubscriptions.status);
      const counts = { active: 0, unsubscribed: 0, pending: 0 };
      for (const r of rows) {
        if (r.status === 'active' || r.status === 'unsubscribed' || r.status === 'pending') {
          counts[r.status] = Number(r.cnt ?? 0);
        }
      }
      return ok(c, {
        smtpConfigured: Boolean(env.SMTP_HOST && env.SMTP_FROM),
        ...counts,
      });
    });
}
