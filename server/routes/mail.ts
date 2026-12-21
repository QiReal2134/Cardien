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
import { canAdminCap } from '../../shared/permissions';
import {
  emailSubscribeSchema,
  resetPasswordByEmailSchema,
  sendEmailCodeSchema,
} from '../../shared/schemas/blog';
import { z } from 'zod';
import { getCachedSiteConfigRow } from '../db/queries/config';
import {
  emailSubscriptions,
  emailVerificationCodes,
  sessions,
  users,
} from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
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
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

export function emailCodeHash(email: string, code: string): string {
  return sha256Hex(`email:${email.toLowerCase()}:${code}`);
}

export async function verifyAndClaimEmailCodeAttempt(
  db: AppDeps['db'],
  email: string,
  code: string,
  nowMs: number,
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
    throw new Error('EMAIL_CODE_MISSING_OR_EXPIRED');
  }
  const expected = emailCodeHash(cleanEmail, code);
  if (!safeTokenEqual(row.codeHash, expected)) {
    throw new Error('EMAIL_CODE_INVALID');
  }
  return expected;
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

      const emailKey = sha256Hex(email);
      const cooldownSec = env.SMS_RESEND_COOLDOWN_SEC;
      const cd = await kv.incrWithTtl(`email:cooldown:${emailKey}`, cooldownSec);
      if (cd > 1) {
        c.header('Retry-After', String(cooldownSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, `请 ${cooldownSec} 秒后重试`, 429);
      }

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);

      if ((purpose === 'register' || purpose === 'bind') && existing.length > 0) {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该邮箱已被占用', 409);
      }

      if (purpose === 'reset' && existing.length === 0) {
        return ok(c, { sent: true, expiresIn: env.SMS_CODE_TTL_SEC, resendAfter: cooldownSec });
      }

      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const { config } = await getCachedSiteConfigRow(db, kv);
      const mailSender = deps.mailSender;
      if (!mailSender?.enabled) {
        await kv.delete(`email:cooldown:${emailKey}`).catch(() => {});
        return fail(c, ERROR_CODES.STORAGE_UNAVAILABLE, 'SMTP 邮件服务未配置', 503);
      }

      try {
        await mailSender.send({
          to: email,
          subject: `[${config.siteName}] 验证码：${code}`,
          text: `您的验证码为：${code}（${Math.floor(env.SMS_CODE_TTL_SEC / 60)} 分钟内有效）。如非本人操作请忽略。`,
        });
      } catch (err) {
        await kv.delete(`email:cooldown:${emailKey}`).catch(() => {});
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
      const parsed = await parseJsonBody(
        c,
        z.object({
          email: sendEmailCodeSchema.shape.email,
          code: z.string().trim().regex(/^\d{6}$/, '请输入 6 位邮箱验证码'),
        }),
      );
      if (!parsed.ok) return parsed.response;
      const { email, code } = parsed.data;
      const nowMs = deps.now ? deps.now() : Date.now();
      const now = new Date(nowMs);

      try {
        const expectedHash = await verifyAndClaimEmailCodeAttempt(db, email, code, nowMs);
        await db.transaction(async (tx) => {
          const dup = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
          if (dup.length > 0 && dup[0]!.id !== user.id) {
            throw new Error('EMAIL_EXISTS');
          }
          await tx
            .update(emailVerificationCodes)
            .set({ consumedAt: now, updatedAt: now })
            .where(and(eq(emailVerificationCodes.email, email), eq(emailVerificationCodes.codeHash, expectedHash)));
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
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
      }
    })

    .post('/auth/email/reset-password', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'auth_email_reset', clientIp, 15, 60_000, nowMs);
      if (!rl.allowed) return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁', 429);

      const parsed = await parseJsonBody(c, resetPasswordByEmailSchema);
      if (!parsed.ok) return parsed.response;
      const { email, code, newPassword } = parsed.data;
      const now = new Date(nowMs);

      let expectedHash: string;
      try {
        expectedHash = await verifyAndClaimEmailCodeAttempt(db, email, code, nowMs);
      } catch {
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
      }

      const [target] = await db
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (!target) {
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱未绑定或验证码无效', 400);
      }

      const nextHash = await hashPassword(newPassword);
      await db.transaction(async (tx) => {
        await tx
          .update(emailVerificationCodes)
          .set({ consumedAt: now, updatedAt: now })
          .where(and(eq(emailVerificationCodes.email, email), eq(emailVerificationCodes.codeHash, expectedHash)));
        await tx.update(users).set({ passwordHash: nextHash, updatedAt: now }).where(eq(users.id, target.id));
        await tx.delete(sessions).where(eq(sessions.userId, target.id));
        await writeAudit(tx, { id: target.id, name: target.name }, 'reset_password_email', 'user', target.id, '通过邮箱验证码重置密码', now);
      });
      return ok(c, { reset: true });
    })

    /* Newsletter 邮件订阅与退订 */
    .post('/newsletter/subscribe', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'newsletter_sub', clientIp, 10, 60_000, nowMs);
      if (!rl.allowed) return fail(c, ERROR_CODES.RATE_LIMITED, '订阅请求过于频繁', 429);

      const parsed = await parseJsonBody(c, emailSubscribeSchema);
      if (!parsed.ok) return parsed.response;
      const { email } = parsed.data;
      const user = c.get('user');
      const now = new Date(nowMs);
      const token = sha256Hex(`${email}:${randomToken()}`);

      const [existing] = await db
        .select({ id: emailSubscriptions.id, status: emailSubscriptions.status, unsubscribeToken: emailSubscriptions.unsubscribeToken })
        .from(emailSubscriptions)
        .where(eq(emailSubscriptions.email, email))
        .limit(1);

      let unsubToken = token;
      if (existing) {
        unsubToken = existing.unsubscribeToken;
        if (existing.status !== 'active') {
          await db
            .update(emailSubscriptions)
            .set({ status: 'active', userId: user?.id ?? null, updatedAt: now })
            .where(eq(emailSubscriptions.id, existing.id));
        }
      } else {
        await db.insert(emailSubscriptions).values({
          id: randomId('sub'),
          email,
          userId: user?.id ?? null,
          status: 'active',
          unsubscribeToken: token,
          createdAt: now,
          updatedAt: now,
        });
      }

      if (deps.mailSender?.enabled) {
        const { config } = await getCachedSiteConfigRow(db, kv);
        const origin = env.SITE_ORIGIN || new URL(c.req.url).origin;
        const unsubUrl = `${origin.replace(/\/+$/, '')}/api/newsletter/unsubscribe?token=${encodeURIComponent(unsubToken)}`;
        await deps.mailSender
          .send({
            to: email,
            subject: `欢迎订阅 ${config.siteName}`,
            text: `您已成功订阅 ${config.siteName} 的最新内容更新。\n退订链接：${unsubUrl}`,
          })
          .catch(() => {});
      }

      return ok(c, { subscribed: true, email });
    })

    .get('/newsletter/unsubscribe', async (c) => {
      const token = (c.req.query('token') || '').trim();
      if (!token) return fail(c, ERROR_CODES.VALIDATION_ERROR, '缺少退订令牌', 400);
      await db
        .update(emailSubscriptions)
        .set({ status: 'unsubscribed', updatedAt: new Date() })
        .where(eq(emailSubscriptions.unsubscribeToken, token));
      return c.html('<!doctype html><html><meta charset="utf-8"><body><h3>已成功退订邮件更新</h3></body></html>');
    })

    .post('/newsletter/unsubscribe', async (c) => {
      const parsed = await parseJsonBody(c, z.object({ token: z.string().trim().min(10).max(128) }));
      if (!parsed.ok) return parsed.response;
      await db
        .update(emailSubscriptions)
        .set({ status: 'unsubscribed', updatedAt: new Date() })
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
