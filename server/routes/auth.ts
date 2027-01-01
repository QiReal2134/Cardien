/* ==========================================================================
   Auth Routes · 登录、短信验证码、注册、改密与登出
   ========================================================================== */

import { preflightInvite, consumeInvite } from '../installed';
import { InviteConsumeError } from '../extension-contract';
import { randomInt } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq, gt, isNull, lt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  ERROR_CODES,
  MAX_SESSIONS_PER_USER,
  PHONE_VERIFICATION_MAX_ATTEMPTS,
  SESSION_REMEMBER_MAX_AGE_SEC,
  SESSION_SHORT_MAX_AGE_SEC,
  USERNAME_CHANGE_COOLDOWN_DAYS,
  type RegistrationMode,
  type SiteConfig,
} from '../../shared/constants';
import { isPluginEnabled } from '../../shared/plugins';
import { formatBannedLabel, isEffectivelyBanned } from '../../shared/ban';
import {
  DEFAULT_USER_PERMISSIONS,
  PERM,
  computeNameColor,
  hasPerm,
} from '../../shared/permissions';
import {
  changePasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  sendPhoneCodeSchema,
  updateProfileSchema,
} from '../../shared/schemas/auth';
import { isPgUniqueViolation, type DbTransaction } from '../db/client';
import { getCachedSiteConfigRow, getSiteConfigRow } from '../db/queries/config';
import { loadCustomTitlesForUser } from '../db/queries/custom-titles';
import { mediaAssets, phoneVerificationCodes, sessions, userCheckins, users } from '../db/schema';
import {
  consumeEmailVerificationCode,
  EmailVerificationError,
  verifyAndClaimEmailCodeAttempt,
} from './mail';
import { dispatchRuntimeWebhooks } from '../services/extensions';
import {
  buildSessionCookie,
  clearSessionCookie,
  hashSessionToken,
  normalizeAccount,
  serializeAuthUser,
  toPublicAuthUser,
} from '../middleware/auth';
import {
  buildAuthLockKey,
  checkRouteRateLimit,
  clearAuthLockout,
  getAuthLockoutState,
  recordAuthFailure,
} from '../middleware/rate-limit';
import { isLoopbackIp } from '../middleware/security';
import {
  deriveHandleBase,
  isUsableHandle,
  validateHandleWithRules,
  validateNicknameWithRules,
} from '../services/profile';
import { SmsDeliveryError } from '../services/sms';
import {
  hashPassword,
  needsPasswordRehash,
  randomId,
  randomToken,
  safeTokenEqual,
  sha256Hex,
  verifyPassword,
} from '../services/password';
import {
  cleanupExpiredSessions,
  fail,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$000102030405060708090a0b0c0d0e0f$000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f';

/* 支持邮箱登录最长 255 位（与 emailAddressSchema / AuthModal maxlength="255" 对齐） */
const loginWithEmailSchema = loginSchema.extend({
  account: z.string().trim().min(1, '请输入用户名、手机号或邮箱').max(255, '账号长度不能超过 255 位'),
});

function resolveRegistrationMode(config: { registrationMode?: RegistrationMode }): RegistrationMode {
  if (config.registrationMode === 'account' || config.registrationMode === 'email') {
    return config.registrationMode;
  }
  return 'sms';
}

/** 为基串找一个未被占用的 @handle（冲突时追加 _序号） */
async function allocateHandle(
  db: AppDeps['db'],
  base: string,
  excludeUserId?: string,
): Promise<string | null> {
  const seed = deriveHandleBase(base);
  if (!isUsableHandle(seed)) return null;

  for (let n = 0; n <= 9999; n += 1) {
    const suffix = n === 0 ? '' : `_${n}`;
    const candidate = `${seed.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
    const dup = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, candidate))
      .limit(1);
    if (dup.length === 0 || (excludeUserId && dup[0]!.id === excludeUserId)) {
      return candidate;
    }
  }
  return null;
}

function invitePolicyError(config: SiteConfig, code: string): InviteConsumeError | null {
  if (code && !isPluginEnabled(config, 'invites')) {
    return new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '邀请码插件未启用');
  }
  if (!code && config.requireInviteCode) {
    return new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '请输入有效邀请码');
  }
  return null;
}

class PhoneVerificationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 429 = 400,
    public readonly recordAttempt = false,
  ) {
    super(message);
  }
}

function phoneCodeHash(phone: string, code: string): string {
  return sha256Hex(`${phone}:${code}`);
}

/**
 * 原子自增短信验证码校验次数并比对摘要（消除并发请求绕过 PHONE_VERIFICATION_MAX_ATTEMPTS 竞态）。
 * 必须在注册主事务之外独立执行，确保即便后续事务回滚，错误尝试次数也已持久化。
 */
async function verifyAndClaimPhoneCodeAttempt(
  db: AppDeps['db'],
  phone: string,
  code: string,
  nowMs: number,
): Promise<string> {
  const nowDate = new Date(nowMs);
  const claimed = await db
    .update(phoneVerificationCodes)
    .set({
      attempts: sql`${phoneVerificationCodes.attempts} + 1`,
      updatedAt: nowDate,
    })
    .where(
      and(
        eq(phoneVerificationCodes.phone, phone),
        isNull(phoneVerificationCodes.consumedAt),
        gt(phoneVerificationCodes.expiresAt, nowDate),
        lt(phoneVerificationCodes.attempts, PHONE_VERIFICATION_MAX_ATTEMPTS),
      ),
    )
    .returning({
      codeHash: phoneVerificationCodes.codeHash,
      attempts: phoneVerificationCodes.attempts,
    });

  const row = claimed[0];
  if (!row) {
    const [existing] = await db
      .select()
      .from(phoneVerificationCodes)
      .where(eq(phoneVerificationCodes.phone, phone))
      .limit(1);
    if (!existing || existing.consumedAt) {
      throw new PhoneVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '请先获取短信验证码');
    }
    if (existing.expiresAt.getTime() <= nowMs) {
      throw new PhoneVerificationError(ERROR_CODES.PHONE_CODE_EXPIRED, '短信验证码已过期，请重新获取');
    }
    throw new PhoneVerificationError(
      ERROR_CODES.INVALID_PHONE_CODE,
      '验证码错误次数过多，请重新获取',
      429,
    );
  }

  const expectedHash = phoneCodeHash(phone, code);
  if (!safeTokenEqual(row.codeHash, expectedHash)) {
    if (Number(row.attempts) >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
      throw new PhoneVerificationError(
        ERROR_CODES.INVALID_PHONE_CODE,
        '验证码错误次数过多，请重新获取',
        429,
      );
    }
    throw new PhoneVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '短信验证码不正确', 400);
  }

  return expectedHash;
}

async function consumePhoneVerificationCode(
  tx: DbTransaction,
  phone: string,
  expectedHash: string,
  nowMs: number,
): Promise<void> {
  const nowDate = new Date(nowMs);
  const consumed = await tx
    .update(phoneVerificationCodes)
    .set({ consumedAt: nowDate, updatedAt: nowDate })
    .where(
      and(
        eq(phoneVerificationCodes.phone, phone),
        eq(phoneVerificationCodes.codeHash, expectedHash),
        isNull(phoneVerificationCodes.consumedAt),
        gt(phoneVerificationCodes.expiresAt, nowDate),
      ),
    )
    .returning({ phone: phoneVerificationCodes.phone });

  if (consumed.length === 0) {
    throw new PhoneVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '短信验证码已使用，请重新获取');
  }
}

export function createAuthRoutes(deps: AppDeps) {
  const { db, kv, env } = deps;

  return new Hono<AppHonoEnv>()
    .get('/get-session', (c) => {
      const user = c.get('user');
      const session = c.get('session');
      const publicUser = user ? toPublicAuthUser(user) : null;
      return ok(c, {
        session: session
          ? { id: session.id, expiresAt: session.expiresAt, user: publicUser }
          : null,
        user: publicUser,
        permissions: user ? user.permissions : '0',
      });
    })

    .post('/login', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const isSecure = c.get('isSecure') ?? false;
      const nowMs = deps.now ? deps.now() : Date.now();

      const rl = await checkRouteRateLimit(kv, 'auth_login', clientIp, 60, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '登录尝试过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, loginWithEmailSchema);
      if (!parsed.ok) return parsed.response;
      const { account: rawAcc, password, remember } = parsed.data;

      const strippedHandle =
        rawAcc.startsWith('@') && !rawAcc.slice(1).includes('@') ? rawAcc.slice(1).trim() : '';
      const normalized =
        strippedHandle && !/^1[3-9]\d{9}$/.test(strippedHandle)
          ? normalizeAccount(strippedHandle)
          : normalizeAccount(rawAcc);
      const isDemoAdminAlias =
        env.AUTO_SEED &&
        env.NODE_ENV !== 'production' &&
        rawAcc.toLowerCase() === 'admin' &&
        isLoopbackIp(clientIp);

      const lockAccount = isDemoAdminAlias
        ? 'admin'
        : normalized.valid
          ? normalized.isPhone
            ? normalized.phone
            : normalized.isEmail
              ? normalized.email
              : normalized.username
          : rawAcc.toLowerCase();

      const lockState = await getAuthLockoutState(db, kv, 'login', lockAccount, clientIp, nowMs);
      if (lockState.locked) {
        const lockedBurst = await checkRouteRateLimit(
          kv,
          'auth_login_locked',
          buildAuthLockKey('login', lockAccount, clientIp),
          1,
          60_000,
          nowMs,
        );
        if (!lockedBurst.allowed) {
          c.header('Retry-After', String(Math.max(lockState.retryAfterSec, lockedBurst.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '该账号登录失败次数过多，请稍后再试', 429);
        }
      }

      let row: typeof users.$inferSelect | undefined;
      if (normalized.valid) {
        const whereCond = normalized.isPhone
          ? eq(users.phone, normalized.phone)
          : normalized.isEmail
            ? and(eq(users.email, normalized.email), eq(users.emailVerified, true))
            : eq(users.username, normalized.username);
        const found = await db
          .select()
          .from(users)
          .where(whereCond)
          .limit(1);
        row = found[0];
      }
      if (!row && isDemoAdminAlias) {
        const found = await db
          .select()
          .from(users)
          .where(and(eq(users.username, 'admin'), eq(users.role, 'super_admin')))
          .limit(1);
        row = found[0];
      }

      /* 同步关联用户实体锁定键（uid:<id>），防止双标识（用户名 + 手机号/邮箱）账号单 IP 失败阈值翻倍；
         当当前标识未锁定但实体已锁定时，执行虚拟校验并统一返回 401，消除 @username <-> 手机号/邮箱 关联预言机 */
      const entityLockAccount = row ? `uid:${row.id}` : null;
      const entityLockState = entityLockAccount
        ? await getAuthLockoutState(db, kv, 'login', entityLockAccount, clientIp, nowMs)
        : null;

      if (!lockState.locked && entityLockState?.locked) {
        await verifyPassword(password, DUMMY_PASSWORD_HASH);
        await recordAuthFailure(db, kv, 'login', lockAccount, clientIp, nowMs);
        if (entityLockAccount) {
          await recordAuthFailure(db, kv, 'login', entityLockAccount, clientIp, nowMs);
        }
        return fail(c, ERROR_CODES.INVALID_CREDENTIALS, '账号或密码不正确，请核对后重试', 401);
      }

      /* 锁定期内依然校验口令：密码正确则立刻清锁放行（P1-4）；错误则返回 429 且不区分账号是否存在 */
      let pwdOk = false;
      if (row) {
        pwdOk = await verifyPassword(password, row.passwordHash);
      } else {
        await verifyPassword(password, DUMMY_PASSWORD_HASH);
      }

      if (!row || !pwdOk) {
        const nextLock = await recordAuthFailure(db, kv, 'login', lockAccount, clientIp, nowMs);
        if (entityLockAccount) {
          await recordAuthFailure(db, kv, 'login', entityLockAccount, clientIp, nowMs);
        }
        if (lockState.locked) {
          c.header(
            'Retry-After',
            String(Math.max(1, nextLock.retryAfterSec, lockState.retryAfterSec))
          );
          return fail(c, ERROR_CODES.RATE_LIMITED, '该账号登录失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_CREDENTIALS, '账号或密码不正确，请核对后重试', 401);
      }

      if (isEffectivelyBanned(row.isBanned, row.bannedUntil, nowMs)) {
        const banLabel = formatBannedLabel(row.isBanned, row.bannedUntil, nowMs);
        return fail(
          c,
          ERROR_CODES.USER_BANNED,
          banLabel ? `该账号已被限制登录（${banLabel}）` : '该账号已被限制登录',
          403,
        );
      }
      if (row.isBanned) {
        await db
          .update(users)
          .set({ isBanned: false, bannedUntil: null, updatedAt: new Date(nowMs) })
          .where(eq(users.id, row.id));
        row.isBanned = false;
        row.bannedUntil = null;
      }

      /* 密码验证通过 -> 立刻清空 (account + IP) 与 (uid + IP) 锁定计数 */
      await clearAuthLockout(db, kv, 'login', lockAccount, clientIp);
      if (entityLockAccount) {
        await clearAuthLockout(db, kv, 'login', entityLockAccount, clientIp);
      }

      /* 老账号 pbkdf2$ 或弱参数 scrypt$ 无感升级为标准 scrypt$ */
      const upgradedHash = needsPasswordRehash(row.passwordHash)
        ? await hashPassword(password)
        : null;

      const sessToken = randomToken();
      const sessTokenHash = hashSessionToken(sessToken);
      const now = new Date(nowMs);
      const maxAge = remember === false ? SESSION_SHORT_MAX_AGE_SEC : SESSION_REMEMBER_MAX_AGE_SEC;
      const expiresAt = new Date(nowMs + maxAge * 1000);
      const userAgent = (c.req.header('user-agent') || '').slice(0, 500);

      /* 单事务写入会话 + 升级密码哈希 + PG 原生 CTE 原子裁剪至 <= MAX_SESSIONS_PER_USER (根治 P0-2) */
      await db.transaction(async (tx) => {
        if (upgradedHash) {
          await tx
            .update(users)
            .set({ passwordHash: upgradedHash, updatedAt: now })
            .where(eq(users.id, row.id));
        }

        await tx
          .delete(sessions)
          .where(and(eq(sessions.userId, row.id), lte(sessions.expiresAt, now)));

        await tx.insert(sessions).values({
          id: randomId('sess'),
          tokenHash: sessTokenHash,
          userId: row.id,
          ipAddress: clientIp,
          userAgent,
          expiresAt,
          createdAt: now,
        });

        await tx.execute(sql`
          WITH keep_sessions AS (
            SELECT id FROM ${sessions}
            WHERE user_id = ${row.id}
            ORDER BY created_at DESC, id DESC
            LIMIT ${MAX_SESSIONS_PER_USER}
          )
          DELETE FROM ${sessions}
          WHERE user_id = ${row.id}
            AND id NOT IN (SELECT id FROM keep_sessions)
        `);
      });

      await cleanupExpiredSessions(db, now);

      const [chkRows, customTitles] = await Promise.all([
        row.lastCheckinDate
          ? db
              .select({
                checkinDate: userCheckins.checkinDate,
                luckValue: userCheckins.luckValue,
                dailyQuote: userCheckins.dailyQuote,
                createdAt: userCheckins.createdAt,
              })
              .from(userCheckins)
              .where(eq(userCheckins.userId, row.id))
              .orderBy(desc(userCheckins.checkinDate), desc(userCheckins.createdAt))
              .limit(1)
          : Promise.resolve([]),
        loadCustomTitlesForUser(db, row.id),
      ]);
      const latestCheckin = chkRows[0] ?? null;

      const authUser = serializeAuthUser({ ...row, customTitles }, latestCheckin, nowMs);
      const publicUser = toPublicAuthUser(authUser);

      c.header('Set-Cookie', buildSessionCookie(sessToken, maxAge, isSecure, remember));
      return ok(c, {
        user: publicUser,
        permissions: authUser.permissions,
        expiresAt: expiresAt.toISOString(),
      });
    })

    .post('/sms/send', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();

      const ipLimit = await checkRouteRateLimit(
        kv,
        'auth_sms_send_ip',
        clientIp,
        10,
        60 * 60_000,
        nowMs,
      );
      if (!ipLimit.allowed) {
        c.header('Retry-After', String(ipLimit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '短信获取过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, sendPhoneCodeSchema);
      if (!parsed.ok) return parsed.response;
      const { phone, purpose } = parsed.data;

      const { initialized } = await getCachedSiteConfigRow(db, kv);
      if (!initialized) {
        return fail(c, ERROR_CODES.NOT_INITIALIZED, '站点尚未完成初始化，暂不开放注册', 403);
      }

      /* 先执行按手机号冷却与小时限流，避免未认证探测绕过单号限流批量枚举已注册手机号 */
      const phoneKey = sha256Hex(phone);
      const cooldownKey = `sms:cooldown:${phoneKey}`;
      const cooldownSec = env.SMS_RESEND_COOLDOWN_SEC;
      const cooldownCount = await kv.incrWithTtl(cooldownKey, cooldownSec);
      if (cooldownCount > 1) {
        c.header('Retry-After', String(cooldownSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, `请 ${cooldownSec} 秒后重试`, 429);
      }

      const phoneLimit = await checkRouteRateLimit(
        kv,
        'auth_sms_send_phone',
        phoneKey,
        5,
        60 * 60_000,
        nowMs,
      );
      if (!phoneLimit.allowed) {
        await kv.delete(cooldownKey).catch(() => {});
        c.header('Retry-After', String(phoneLimit.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '该手机号获取验证码过于频繁，请稍后再试', 429);
      }

      const existing = await db
        .select({ id: users.id, isBanned: users.isBanned, bannedUntil: users.bannedUntil })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);
      if (purpose === 'register' && existing.length > 0) {
        return fail(c, ERROR_CODES.PHONE_ALREADY_REGISTERED, '该手机号已注册，请直接登录', 409);
      }
      if (purpose === 'reset') {
        if (
          existing.length === 0 ||
          isEffectivelyBanned(existing[0]!.isBanned, existing[0]!.bannedUntil, nowMs)
        ) {
          /* 找回密码不暴露手机号是否已注册或封禁状态 */
          return ok(c, {
            sent: true,
            expiresIn: env.SMS_CODE_TTL_SEC,
            resendAfter: cooldownSec,
          });
        }

        const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
        const now = new Date(nowMs);
        const expiresAt = new Date(nowMs + env.SMS_CODE_TTL_SEC * 1000);
        await db
          .insert(phoneVerificationCodes)
          .values({
            phone,
            codeHash: phoneCodeHash(phone, code),
            attempts: 0,
            expiresAt,
            consumedAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: phoneVerificationCodes.phone,
            set: {
              codeHash: phoneCodeHash(phone, code),
              attempts: 0,
              expiresAt,
              consumedAt: null,
              updatedAt: now,
            },
          });

        /* 异步派发重置密码短信，消除外部 Webhook/DNS 耗时与 503 状态码差异导致的手机号枚举侧信道 */
        const sendTask = deps.smsSender.send({ phone, code }).catch((err) => {
          void kv.delete(cooldownKey).catch(() => {});
          console.error(
            '[sms][reset] async delivery failed:',
            err instanceof Error ? err.message : String(err),
          );
        });
        if (deps.waitUntil) {
          deps.waitUntil(sendTask);
        } else {
          try {
            c.executionCtx?.waitUntil?.(sendTask);
          } catch {
            /* 非 Workers 运行时安全忽略 */
          }
        }

        return ok(c, {
          sent: true,
          expiresIn: env.SMS_CODE_TTL_SEC,
          resendAfter: cooldownSec,
        });
      }

      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      let smsResult: Awaited<ReturnType<typeof deps.smsSender.send>>;
      try {
        smsResult = await deps.smsSender.send({ phone, code });
      } catch (err) {
        await kv.delete(cooldownKey).catch(() => {});
        if (err instanceof SmsDeliveryError) {
          return fail(c, ERROR_CODES.SMS_SEND_FAILED, err.message, 503);
        }
        throw err;
      }

      const now = new Date(nowMs);
      const expiresAt = new Date(nowMs + env.SMS_CODE_TTL_SEC * 1000);
      await db
        .insert(phoneVerificationCodes)
        .values({
          phone,
          codeHash: phoneCodeHash(phone, code),
          attempts: 0,
          expiresAt,
          consumedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: phoneVerificationCodes.phone,
          set: {
            codeHash: phoneCodeHash(phone, code),
            attempts: 0,
            expiresAt,
            consumedAt: null,
            updatedAt: now,
          },
        });

      return ok(c, {
        sent: true,
        expiresIn: env.SMS_CODE_TTL_SEC,
        resendAfter: cooldownSec,
        ...(smsResult.devCode ? { devCode: smsResult.devCode } : {}),
      });
    })

    .post('/register', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const isSecure = c.get('isSecure') ?? false;
      const nowMs = deps.now ? deps.now() : Date.now();

      const rl = await checkRouteRateLimit(kv, 'auth_register', clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '注册请求过于频繁，请稍后再试', 429);
      }

      const { initialized, config } = await getCachedSiteConfigRow(db, kv);
      if (!initialized) {
        return fail(c, ERROR_CODES.NOT_INITIALIZED, '站点尚未完成初始化，暂不开放注册', 403);
      }
      const registrationMode = resolveRegistrationMode(config);

      const parsed = await parseJsonBody(c, registerSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const hasPhone = Boolean(body.phone);
      const hasEmail = Boolean(body.email);
      const requiresPhoneVerification = registrationMode === 'sms' || hasPhone;
      const requiresEmailVerification = registrationMode === 'email' || hasEmail;
      if (requiresPhoneVerification) {
        if (!body.phone) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '请输入有效的 11 位手机号', 400);
        }
        if (!body.smsCode) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '请输入 6 位短信验证码', 400);
        }
      }
      if (requiresEmailVerification) {
        if (!body.email) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '请输入有效的电子邮箱', 400);
        }
        if (!body.emailCode) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, '请输入 6 位邮箱验证码', 400);
        }
      }

      if (body.phone) {
        const phoneRl = await checkRouteRateLimit(
          kv,
          'auth_register_phone',
          sha256Hex(body.phone),
          10,
          15 * 60_000,
          nowMs,
        );
        if (!phoneRl.allowed) {
          c.header('Retry-After', String(phoneRl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '该手机号注册尝试过于频繁，请稍后再试', 429);
        }
      }

      if (body.email) {
        const emailRl = await checkRouteRateLimit(
          kv,
          'auth_register_email',
          sha256Hex(body.email.trim().toLowerCase()),
          10,
          15 * 60_000,
          nowMs,
        );
        if (!emailRl.allowed) {
          c.header('Retry-After', String(emailRl.retryAfterSec));
          return fail(c, ERROR_CODES.RATE_LIMITED, '该邮箱注册尝试过于频繁，请稍后再试', 429);
        }
      }

      const rules = await loadEnabledForbiddenWords(db, kv);
      const nameCheck = validateNicknameWithRules(body.nickname || body.name || '', rules);
      if (!nameCheck.ok) {
        return fail(c, nameCheck.code, nameCheck.message, 400);
      }
      const name = nameCheck.name;

      let explicitUsername: string | undefined;
      if (body.username !== undefined) {
        const handleCheck = validateHandleWithRules(body.username, rules);
        if (!handleCheck.ok) {
          return fail(c, handleCheck.code, handleCheck.message, 400);
        }
        explicitUsername = handleCheck.username;
      }

      const inviteCodeInput = (body.inviteCode || '').trim().toUpperCase();
      const policyError = invitePolicyError(config, inviteCodeInput);
      if (policyError) return fail(c, policyError.code, policyError.message, policyError.status);

      /* 先校验邀请码有效性与短信验证码（防未授权手机号/用户名枚举与 scrypt 算力 DoS），再查重与哈希口令 */
      if (inviteCodeInput) {
        const error = await preflightInvite(db, config, inviteCodeInput, nowMs);
        if (error) return fail(c, error.code, error.message, error.status);
      }

      /* 未显式指定 @handle 时，由昵称派生（冲突自动加序号） */
      const username = explicitUsername ?? (await allocateHandle(db, name));
      if (!username) {
        return fail(
          c,
          ERROR_CODES.INVALID_INPUT,
          '无法从该昵称生成 @ 名称，请换一个昵称或手动指定 @ 名称',
          400,
        );
      }

      /* 先校验 @handle 与手机号唯一性，避免 409 冲突白白消耗短信验证码尝试次数 */
      const dup = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.username, username))
        .limit(1);
      if (dup.length > 0) {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该 @ 名称已被占用，请更换', 409);
      }

      let verifiedPhone: string | null = null;
      let verifiedPhoneCodeHash: string | null = null;
      if (requiresPhoneVerification) {
        const phone = body.phone!;
        const smsCode = body.smsCode!;
        const phoneDup = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.phone, phone))
          .limit(1);
        if (phoneDup.length > 0) {
          return fail(c, ERROR_CODES.PHONE_ALREADY_REGISTERED, '该手机号已注册，请直接登录', 409);
        }

        try {
          verifiedPhoneCodeHash = await verifyAndClaimPhoneCodeAttempt(
            db,
            phone,
            smsCode,
            nowMs,
          );
          verifiedPhone = phone;
        } catch (err) {
          if (err instanceof PhoneVerificationError) {
            return fail(c, err.code, err.message, err.status);
          }
          throw err;
        }
      }

      let verifiedEmail: string | null = null;
      let verifiedEmailCodeHash: string | null = null;
      if (requiresEmailVerification) {
        const email = body.email!.trim().toLowerCase();
        const emailDup = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, email))
          .limit(1);
        if (emailDup.length > 0) {
          return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该邮箱已注册，请直接登录', 409);
        }
        try {
          verifiedEmailCodeHash = await verifyAndClaimEmailCodeAttempt(
            db,
            email,
            body.emailCode!,
            nowMs,
            'register',
          );
          verifiedEmail = email;
        } catch (err) {
          if (err instanceof EmailVerificationError) {
            return fail(c, err.code, err.message, err.status);
          }
          return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '邮箱验证码无效或已过期', 400);
        }
      }

      const uid = randomId('u');
      const pwdHash = await hashPassword(body.password);
      const now = new Date(nowMs);
      const nameColor = computeNameColor('user', 1);
      const sessToken = randomToken();
      const sessTokenHash = hashSessionToken(sessToken);
      const maxAge =
        body.remember === false ? SESSION_SHORT_MAX_AGE_SEC : SESSION_REMEMBER_MAX_AGE_SEC;
      const expiresAt = new Date(nowMs + maxAge * 1000);
      const userAgent = (c.req.header('user-agent') || '').slice(0, 500);

      try {
        await db.transaction(async (tx) => {
          // Hashing and SMS verification occur before this transaction; settings may have changed.
          const { config: currentConfig } = await getSiteConfigRow(tx, 'share');
          const currentError = invitePolicyError(currentConfig, inviteCodeInput);
          if (currentError) throw currentError;

          const { inviterId, usedInviteCode } = inviteCodeInput
            ? await consumeInvite(tx, currentConfig, inviteCodeInput, now)
            : { inviterId: null, usedInviteCode: null };

          if (verifiedPhone && verifiedPhoneCodeHash) {
            await consumePhoneVerificationCode(tx, verifiedPhone, verifiedPhoneCodeHash, nowMs);
          }

          if (verifiedEmail && verifiedEmailCodeHash) {
            await consumeEmailVerificationCode(tx, verifiedEmail, 'register', verifiedEmailCodeHash, nowMs);
          }

          await tx.insert(users).values({
            id: uid,
            username,
            phone: verifiedPhone,
            email: verifiedEmail,
            emailVerified: Boolean(verifiedEmail),
            name,
            passwordHash: pwdHash,
            role: 'user',
            level: 1,
            exp: 0,
            nameColor,
            badge: null,
            specialTitle: null,
            permissions: DEFAULT_USER_PERMISSIONS,
            isBanned: false,
            invitedBy: inviterId,
            createdAt: now,
            updatedAt: now,
          });

          await tx.insert(sessions).values({
            id: randomId('sess'),
            tokenHash: sessTokenHash,
            userId: uid,
            ipAddress: clientIp,
            userAgent,
            expiresAt,
            createdAt: now,
          });

          await writeAudit(
            tx,
            { id: uid, name },
            'register',
            'user',
            uid,
            {
              message: usedInviteCode
                ? `新用户通过邀请码注册：${name} (@${username})`
                : `新用户注册：${name} (@${username})`,
              username,
              invitedBy: inviterId,
              inviteCode: usedInviteCode,
            },
            now
          );
        });
      } catch (err) {
        if (err instanceof InviteConsumeError) {
          return fail(c, err.code, err.message, err.status);
        }
        if (err instanceof PhoneVerificationError) {
          return fail(c, err.code, err.message, err.status);
        }
        if (err instanceof EmailVerificationError) {
          return fail(c, err.code, err.message, err.status);
        }
        if (isPgUniqueViolation(err)) {
          return fail(
            c,
            ERROR_CODES.ACCOUNT_EXISTS,
            verifiedPhone ? '该用户名或手机号已被占用，请更换' : '该用户名已被占用，请更换',
            409,
          );
        }
        throw err;
      }

      const authUser = serializeAuthUser({
        id: uid,
        username,
        name,
        email: verifiedEmail,
        emailVerified: Boolean(verifiedEmail),
        emailNotifyReply: true,
        role: 'user',
        level: 1,
        exp: 0,
        nameColor,
        badge: null,
        specialTitle: null,
        permissions: DEFAULT_USER_PERMISSIONS,
        isBanned: false,
        lastCheckinDate: null,
        checkinStreak: 0,
        totalCheckins: 0,
        createdAt: now,
      });

      void dispatchRuntimeWebhooks(
        db,
        'user.registered',
        { userId: uid, username, name },
        { fetchFn: deps.fetchFn },
      ).catch(() => {});

      c.header('Set-Cookie', buildSessionCookie(sessToken, maxAge, isSecure, body.remember));
      return ok(c, {
        user: toPublicAuthUser(authUser),
        permissions: authUser.permissions,
        expiresAt: expiresAt.toISOString(),
      });
    })

    .post('/profile', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (user.isBanned) return fail(c, ERROR_CODES.USER_BANNED, '账号已被封禁', 403);
      if (!hasPerm(user.permissions, PERM.ENTER_SITE)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号无权修改资料', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();

      const rl = await checkRouteRateLimit(kv, 'auth_profile', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '修改过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, updateProfileSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const rules = await loadEnabledForbiddenWords(db, kv);
      let validatedNickname: string | undefined;
      const rawNickname = body.nickname ?? body.name;
      if (rawNickname !== undefined) {
        const nameCheck = validateNicknameWithRules(rawNickname, rules);
        if (!nameCheck.ok) return fail(c, nameCheck.code, nameCheck.message, 400);
        validatedNickname = nameCheck.name;
      }

      let validatedHandle: string | undefined;
      if (body.username !== undefined) {
        const handleCheck = validateHandleWithRules(body.username, rules);
        if (!handleCheck.ok) return fail(c, handleCheck.code, handleCheck.message, 400);
        validatedHandle = handleCheck.username;
      }

      let nextAvatarUrl: string | null | undefined;
      if (body.avatarMediaId !== undefined) {
        if (body.avatarMediaId === null) {
          nextAvatarUrl = null;
        } else {
          const [asset] = await db
            .select({
              id: mediaAssets.id,
              r2Key: mediaAssets.r2Key,
              mediaKind: mediaAssets.mediaKind,
              status: mediaAssets.status,
              visibility: mediaAssets.visibility,
            })
            .from(mediaAssets)
            .where(and(eq(mediaAssets.id, body.avatarMediaId), eq(mediaAssets.uploaderId, user.id)))
            .limit(1);

          if (!asset) {
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '未找到该头像图片，请重新上传', 400);
          }
          if (asset.mediaKind !== 'image') {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '头像仅支持图片格式', 400);
          }
          if (asset.status === 'blocked') {
            return fail(c, ERROR_CODES.CONTENT_BLOCKED, '头像图片未通过内容安全审核', 400);
          }
          if (asset.status !== 'approved') {
            return fail(c, ERROR_CODES.MEDIA_NOT_READY, '头像图片尚未通过审核，请稍后再试', 400);
          }
          if (asset.visibility !== 'public') {
            return fail(c, ERROR_CODES.VALIDATION_ERROR, '头像仅支持使用公开图片', 400);
          }
          const publicUrl = deps.storage.getPublicUrl(asset.r2Key);
          if (!publicUrl) {
            return fail(c, ERROR_CODES.INTERNAL_ERROR, '图床公开域名未配置，暂无法设置头像', 500);
          }
          nextAvatarUrl = publicUrl;
        }
      }

      type ProfileOutcome =
        | { kind: 'noop' }
        | { kind: 'cooldown'; remainDays: number }
        | { kind: 'exists' }
        | { kind: 'missing' }
        | { kind: 'updated'; row: typeof users.$inferSelect };

      let outcome: ProfileOutcome;
      try {
        outcome = await db.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`user-profile:${user.id}`}))`);
          const [fresh] = await tx.select().from(users).where(eq(users.id, user.id)).limit(1);
          if (!fresh) return { kind: 'missing' };

          const patch: Partial<typeof users.$inferInsert> = { updatedAt: new Date(nowMs) };
          const changes: string[] = [];

          if (validatedNickname !== undefined && validatedNickname !== fresh.name) {
            patch.name = validatedNickname;
            changes.push(`昵称「${fresh.name}」→「${validatedNickname}」`);
          }

          if (validatedHandle !== undefined && validatedHandle !== fresh.username) {
            const lastChangedMs = fresh.usernameChangedAt
              ? fresh.usernameChangedAt instanceof Date
                ? fresh.usernameChangedAt.getTime()
                : Date.parse(String(fresh.usernameChangedAt))
              : NaN;
            if (Number.isFinite(lastChangedMs)) {
              const cooldownMs = USERNAME_CHANGE_COOLDOWN_DAYS * 86400_000;
              const elapsed = nowMs - lastChangedMs;
              if (elapsed < cooldownMs) {
                const remainDays = Math.max(1, Math.ceil((cooldownMs - elapsed) / 86400_000));
                return { kind: 'cooldown', remainDays };
              }
            }

            const dup = await tx
              .select({ id: users.id })
              .from(users)
              .where(eq(users.username, validatedHandle))
              .limit(1);
            if (dup.length > 0 && dup[0]!.id !== user.id) {
              return { kind: 'exists' };
            }

            patch.username = validatedHandle;
            patch.usernameChangedAt = new Date(nowMs);
            changes.push(`@ 名称「@${fresh.username}」→「@${validatedHandle}」`);
          }

          if (nextAvatarUrl !== undefined && nextAvatarUrl !== (fresh.avatarUrl ?? null)) {
            patch.avatarUrl = nextAvatarUrl;
            changes.push(nextAvatarUrl ? '更新头像' : '恢复默认头像');
          }

          if (body.emailNotifyReply !== undefined && body.emailNotifyReply !== fresh.emailNotifyReply) {
            patch.emailNotifyReply = body.emailNotifyReply;
            changes.push(body.emailNotifyReply ? '开启回复邮件提醒' : '关闭回复邮件提醒');
          }

          if (changes.length === 0) return { kind: 'noop' };

          const [updated] = await tx
            .update(users)
            .set(patch)
            .where(eq(users.id, user.id))
            .returning();

          if (!updated) return { kind: 'missing' };

          await writeAudit(
            tx,
            { id: user.id, name: updated.name },
            'update_profile',
            'user',
            user.id,
            { message: `用户自助修改资料：${changes.join('；')}` },
            new Date(nowMs),
          );

          return { kind: 'updated', row: updated };
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该 @ 名称已被占用，请更换', 409);
        }
        throw err;
      }

      if (outcome.kind === 'cooldown') {
        return fail(
          c,
          ERROR_CODES.USERNAME_CHANGE_COOLDOWN,
          `@ 名称每 ${USERNAME_CHANGE_COOLDOWN_DAYS} 天只能修改一次，还需等待 ${outcome.remainDays} 天`,
          429,
        );
      }
      if (outcome.kind === 'exists') {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该 @ 名称已被占用，请更换', 409);
      }
      if (outcome.kind === 'missing') {
        return fail(c, ERROR_CODES.INTERNAL_ERROR, '保存失败，请稍后重试', 500);
      }
      if (outcome.kind === 'noop') {
        return ok(c, { updated: false, user: toPublicAuthUser(user) });
      }

      let latestCheckin = null;
      if (outcome.row.lastCheckinDate) {
        const chkRows = await db
          .select({
            checkinDate: userCheckins.checkinDate,
            luckValue: userCheckins.luckValue,
            dailyQuote: userCheckins.dailyQuote,
            createdAt: userCheckins.createdAt,
          })
          .from(userCheckins)
          .where(eq(userCheckins.userId, user.id))
          .orderBy(desc(userCheckins.checkinDate), desc(userCheckins.createdAt))
          .limit(1);
        latestCheckin = chkRows[0] ?? null;
      }

      const nextUser = serializeAuthUser(
        { ...outcome.row, customTitles: user.customTitles },
        latestCheckin,
        nowMs,
      );

      return ok(c, { updated: true, user: toPublicAuthUser(nextUser) });
    })

    .post('/password', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再修改密码', 401);

      const clientIp = c.get('clientIp') || 'unknown';
      const isSecure = c.get('isSecure') ?? false;
      const nowMs = deps.now ? deps.now() : Date.now();

      const [rlIp, rlUser] = await Promise.all([
        checkRouteRateLimit(kv, 'auth_password', clientIp, 20, 60_000, nowMs),
        checkRouteRateLimit(kv, 'auth_password_user', user.id, 10, 60_000, nowMs),
      ]);
      if (!rlIp.allowed || !rlUser.allowed) {
        const retry = Math.max(rlIp.retryAfterSec, rlUser.retryAfterSec, 1);
        c.header('Retry-After', String(retry));
        return fail(c, ERROR_CODES.RATE_LIMITED, '修改密码请求过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, changePasswordSchema);
      if (!parsed.ok) return parsed.response;
      const oldPassword = parsed.data.oldPassword ?? parsed.data.currentPassword ?? '';
      const newPassword = parsed.data.newPassword;

      const lockState = await getAuthLockoutState(db, kv, 'password', user.id, clientIp, nowMs);
      if (lockState.locked) {
        c.header('Retry-After', String(Math.max(1, lockState.retryAfterSec)));
        return fail(c, ERROR_CODES.RATE_LIMITED, '修改密码失败次数过多，请稍后再试', 429);
      }

      const currentSessionId = c.get('session')?.id;
      const [rows, curSessRows] = await Promise.all([
        db
          .select({ id: users.id, passwordHash: users.passwordHash })
          .from(users)
          .where(eq(users.id, user.id))
          .limit(1),
        currentSessionId
          ? db
              .select({ createdAt: sessions.createdAt, expiresAt: sessions.expiresAt })
              .from(sessions)
              .where(eq(sessions.id, currentSessionId))
              .limit(1)
          : Promise.resolve([]),
      ]);
      const row = rows[0];
      const curSess = curSessRows[0];
      const remember = curSess
        ? curSess.expiresAt.getTime() - curSess.createdAt.getTime() > SESSION_SHORT_MAX_AGE_SEC * 1000
        : true;

      if (!row || !(await verifyPassword(oldPassword, row.passwordHash))) {
        const nextLock = await recordAuthFailure(db, kv, 'password', user.id, clientIp, nowMs);
        if (nextLock.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '修改密码失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_PASSWORD, '当前密码不正确', 401);
      }

      await clearAuthLockout(db, kv, 'password', user.id, clientIp);

      const nextHash = await hashPassword(newPassword);
      const now = new Date(nowMs);
      const nextToken = randomToken();
      const nextTokenHash = hashSessionToken(nextToken);
      const maxAge = remember ? SESSION_REMEMBER_MAX_AGE_SEC : SESSION_SHORT_MAX_AGE_SEC;
      const expiresAt = new Date(nowMs + maxAge * 1000);
      const userAgent = (c.req.header('user-agent') || '').slice(0, 500);

      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ passwordHash: nextHash, updatedAt: now })
          .where(eq(users.id, user.id));

        await tx.delete(sessions).where(eq(sessions.userId, user.id));

        await tx.insert(sessions).values({
          id: randomId('sess'),
          tokenHash: nextTokenHash,
          userId: user.id,
          ipAddress: clientIp,
          userAgent,
          expiresAt,
          createdAt: now,
        });

        await writeAudit(
          tx,
          { id: user.id, name: user.name },
          'change_password',
          'user',
          user.id,
          { message: '用户修改登录密码并轮换全部会话令牌' },
          now
        );
      });

      c.header('Set-Cookie', buildSessionCookie(nextToken, maxAge, isSecure, remember));
      return ok(c, {
        changed: true,
        updated: true,
        expiresAt: expiresAt.toISOString(),
      });
    })

    .post('/reset-password', async (c) => {
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();

      const parsed = await parseJsonBody(c, resetPasswordSchema);
      if (!parsed.ok) return parsed.response;
      const { phone, code, newPassword } = parsed.data;
      const phoneKey = sha256Hex(phone);

      const [rlIp, rlPhone] = await Promise.all([
        checkRouteRateLimit(kv, 'auth_reset_ip', clientIp, 20, 60_000, nowMs),
        checkRouteRateLimit(kv, 'auth_reset_phone', phoneKey, 10, 60_000, nowMs),
      ]);
      if (!rlIp.allowed || !rlPhone.allowed) {
        const retry = Math.max(rlIp.retryAfterSec, rlPhone.retryAfterSec, 1);
        c.header('Retry-After', String(retry));
        return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码请求过于频繁，请稍后再试', 429);
      }

      const lockState = await getAuthLockoutState(db, kv, 'reset_password', phoneKey, clientIp, nowMs);
      if (lockState.locked) {
        c.header('Retry-After', String(Math.max(1, lockState.retryAfterSec)));
        return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
      }

      let verifiedCodeHash: string;
      try {
        verifiedCodeHash = await verifyAndClaimPhoneCodeAttempt(db, phone, code, nowMs);
      } catch (err) {
        if (err instanceof PhoneVerificationError) {
          const nextLock = await recordAuthFailure(db, kv, 'reset_password', phoneKey, clientIp, nowMs);
          if (nextLock.locked) {
            c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec)));
            return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
          }
          return fail(c, err.code, err.message, err.status);
        }
        throw err;
      }

      const userRows = await db
        .select({
          id: users.id,
          name: users.name,
          isBanned: users.isBanned,
          bannedUntil: users.bannedUntil,
        })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);
      const targetUser = userRows[0];
      if (!targetUser || isEffectivelyBanned(targetUser.isBanned, targetUser.bannedUntil, nowMs)) {
        const nextLock = await recordAuthFailure(db, kv, 'reset_password', phoneKey, clientIp, nowMs);
        if (nextLock.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '重置密码失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '手机号未注册或验证码无效', 400);
      }

      const nextHash = await hashPassword(newPassword);
      const now = new Date(nowMs);
      const outcome = await db.transaction(async (tx) => {
        const consumed = await tx
          .update(phoneVerificationCodes)
          .set({ consumedAt: now, updatedAt: now })
          .where(
            and(
              eq(phoneVerificationCodes.phone, phone),
              eq(phoneVerificationCodes.codeHash, verifiedCodeHash),
              isNull(phoneVerificationCodes.consumedAt),
              gt(phoneVerificationCodes.expiresAt, now),
            ),
          )
          .returning({ phone: phoneVerificationCodes.phone });

        if (consumed.length === 0) {
          return 'code_used' as const;
        }

        await tx
          .update(users)
          .set({ passwordHash: nextHash, updatedAt: now })
          .where(eq(users.id, targetUser.id));

        await tx.delete(sessions).where(eq(sessions.userId, targetUser.id));

        await writeAudit(
          tx,
          { id: targetUser.id, name: targetUser.name },
          'reset_password',
          'user',
          targetUser.id,
          { message: '用户通过短信验证码重置登录密码并清除全部会话' },
          now,
        );
        return 'ok' as const;
      });

      if (outcome !== 'ok') {
        return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '短信验证码已失效，请重新获取', 400);
      }

      await clearAuthLockout(db, kv, 'reset_password', phoneKey, clientIp);
      return ok(c, { reset: true });
    })

    .post('/logout', async (c) => {
      const token = c.get('sessionToken');
      const isSecure = c.get('isSecure') ?? false;
      if (token) {
        const tokenHash = hashSessionToken(token);
        await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
      }
      c.header('Set-Cookie', clearSessionCookie(isSecure));
      return ok(c, { loggedOut: true });
    });
}
