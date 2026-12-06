/* ==========================================================================
   Auth Routes · 登录、短信验证码、注册、改密与登出
   ========================================================================== */

import { randomBytes, randomInt } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import {
  ERROR_CODES,
  MAX_SESSIONS_PER_USER,
  PHONE_VERIFICATION_MAX_ATTEMPTS,
  RESERVED_NICKNAME_SET,
  SESSION_REMEMBER_MAX_AGE_SEC,
  SESSION_SHORT_MAX_AGE_SEC,
} from '../../shared/constants';
import { getUserInviteQuota } from '../../shared/levels';
import { DEFAULT_USER_PERMISSIONS, computeNameColor } from '../../shared/permissions';
import {
  changePasswordSchema,
  createInviteCodeSchema,
  loginSchema,
  registerSchema,
  sendPhoneCodeSchema,
} from '../../shared/schemas/auth';
import { isPgUniqueViolation, type DbTransaction } from '../db/client';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { inviteCodes, phoneVerificationCodes, sessions, userCheckins, users } from '../db/schema';
import {
  buildSessionCookie,
  clearSessionCookie,
  hashSessionToken,
  makeSessionCookie,
  normalizeStudentEmail,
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
import { isLoopbackIp, sanitizeNickname, sanitizeTextInput } from '../middleware/security';
import { evaluateForbiddenWords, foldConfusables } from '../services/moderation';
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

const INVITE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function generateInviteCodeString(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += INVITE_ALPHABET[bytes[i]! % INVITE_ALPHABET.length];
  }
  return out;
}

class InviteConsumeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: 400 | 403 = 403,
  ) {
    super(message);
  }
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

async function consumePhoneVerificationCode(
  tx: DbTransaction,
  phone: string,
  code: string,
  nowMs: number,
): Promise<void> {
  const [row] = await tx
    .select()
    .from(phoneVerificationCodes)
    .where(eq(phoneVerificationCodes.phone, phone))
    .limit(1);

  if (!row || row.consumedAt) {
    throw new PhoneVerificationError(ERROR_CODES.INVALID_PHONE_CODE, '请先获取短信验证码');
  }
  if (row.expiresAt.getTime() <= nowMs) {
    throw new PhoneVerificationError(ERROR_CODES.PHONE_CODE_EXPIRED, '短信验证码已过期，请重新获取');
  }
  if (row.attempts >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
    throw new PhoneVerificationError(
      ERROR_CODES.INVALID_PHONE_CODE,
      '验证码错误次数过多，请重新获取',
      429,
    );
  }

  const expectedHash = phoneCodeHash(phone, code);
  if (!safeTokenEqual(row.codeHash, expectedHash)) {
    /* 不在即将回滚的事务内更新 attempts，交由事务外顶层 db 原子自增持久化 */
    throw new PhoneVerificationError(
      ERROR_CODES.INVALID_PHONE_CODE,
      '短信验证码不正确',
      400,
      true,
    );
  }

  const consumed = await tx
    .update(phoneVerificationCodes)
    .set({ consumedAt: new Date(nowMs), updatedAt: new Date(nowMs) })
    .where(
      and(
        eq(phoneVerificationCodes.phone, phone),
        eq(phoneVerificationCodes.codeHash, expectedHash),
        isNull(phoneVerificationCodes.consumedAt),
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

      const parsed = await parseJsonBody(c, loginSchema);
      if (!parsed.ok) return parsed.response;
      const { account: rawAcc, password, remember } = parsed.data;

      const normalized = normalizeStudentEmail(rawAcc);
      const isDemoAdminAlias =
        env.AUTO_SEED &&
        env.NODE_ENV !== 'production' &&
        rawAcc.toLowerCase() === 'admin' &&
        isLoopbackIp(clientIp);

      const lockAccount = isDemoAdminAlias
        ? '20240001'
        : normalized.valid
          ? normalized.studentId
          : rawAcc.toLowerCase();

      const lockState = await getAuthLockoutState(db, kv, 'login', lockAccount, clientIp, nowMs);
      if (lockState.locked) {
        const lockedBurst = await checkRouteRateLimit(
          kv,
          'auth_login_locked',
          buildAuthLockKey('login', lockAccount, clientIp),
          5,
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
        const found = await db
          .select()
          .from(users)
          .where(
            normalized.isEmail
              ? eq(users.email, normalized.email)
              : eq(users.studentId, normalized.studentId)
          )
          .limit(1);
        row = found[0];
      }
      if (!row && isDemoAdminAlias) {
        const found = await db
          .select()
          .from(users)
          .where(and(eq(users.studentId, '20240001'), eq(users.role, 'super_admin')))
          .limit(1);
        row = found[0];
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
        if (lockState.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec || lockState.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '该账号登录失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_CREDENTIALS, '账号或密码不正确，请核对后重试', 401);
      }

      if (row.isBanned) {
        return fail(c, ERROR_CODES.USER_BANNED, '该账号已被限制登录', 403);
      }

      /* 密码验证通过 -> 立刻清空 (account + IP) 锁定计数 */
      await clearAuthLockout(db, kv, 'login', lockAccount, clientIp);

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

      let latestCheckin = null;
      if (row.lastCheckinDate) {
        const chkRows = await db
          .select({
            checkinDate: userCheckins.checkinDate,
            luckValue: userCheckins.luckValue,
            dailyQuote: userCheckins.dailyQuote,
            createdAt: userCheckins.createdAt,
          })
          .from(userCheckins)
          .where(eq(userCheckins.userId, row.id))
          .orderBy(desc(userCheckins.checkinDate), desc(userCheckins.createdAt))
          .limit(1);
        latestCheckin = chkRows[0] ?? null;
      }

      const authUser = serializeAuthUser(row, latestCheckin);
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
      const { phone } = parsed.data;

      const { initialized } = await getCachedSiteConfigRow(db, kv);
      if (!initialized) {
        return fail(c, ERROR_CODES.NOT_INITIALIZED, '站点尚未完成初始化，暂不开放注册', 403);
      }

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phone, phone))
        .limit(1);
      if (existing.length > 0) {
        return fail(c, ERROR_CODES.PHONE_ALREADY_REGISTERED, '该手机号已注册，请直接登录', 409);
      }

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

      const parsed = await parseJsonBody(c, registerSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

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

      const name = sanitizeNickname(body.nickname || body.name || '');
      if (!name || name.length > 24) {
        return fail(c, ERROR_CODES.INVALID_INPUT, '昵称需为 1–24 个有效字符', 400);
      }
      if (RESERVED_NICKNAME_SET.has(foldConfusables(name).toLowerCase())) {
        return fail(c, ERROR_CODES.RESERVED_NAME, '该昵称为系统保留名称，请更换其他昵称', 400);
      }

      const rules = await loadEnabledForbiddenWords(db, kv);
      const nameMod = evaluateForbiddenWords(rules, { content: name });
      if (nameMod.decision !== 'pass') {
        return fail(c, ERROR_CODES.FORBIDDEN_WORD, '昵称疑似包含不当词汇，请更换其他昵称', 400);
      }

      const inviteCodeInput = (body.inviteCode || '').trim().toUpperCase();
      if (!inviteCodeInput) {
        return fail(c, ERROR_CODES.INVALID_INVITE_CODE, '请输入有效邀请码', 403);
      }

      const normalized = normalizeStudentEmail(body.account);
      if (!normalized.valid) {
        return fail(
          c,
          ERROR_CODES.INVALID_INPUT,
          '请输入 4–32 位学号，或格式正确的校园邮箱（前缀 4–32 位）',
          400
        );
      }
      const { studentId, email, isEmail } = normalized;

      if (env.ALLOWED_EMAIL_DOMAINS) {
        const allowed = env.ALLOWED_EMAIL_DOMAINS.split(',')
          .map((d) => d.trim().toLowerCase())
          .filter(Boolean);
        if (allowed.length > 0) {
          if (!isEmail) {
            return fail(c, ERROR_CODES.INVALID_EMAIL_DOMAIN, '仅支持指定校园邮箱域名注册', 400);
          }
          const domain = email.split('@')[1] || '';
          if (!allowed.some((d) => domain === d || domain.endsWith(`.${d}`))) {
            return fail(c, ERROR_CODES.INVALID_EMAIL_DOMAIN, '仅支持指定校园邮箱域名注册', 400);
          }
        }
      }

      try {
        const re = new RegExp(config.studentIdPattern);
        if (!isEmail && !re.test(body.account)) {
          return fail(
            c,
            ERROR_CODES.INVALID_STUDENT_ID,
            config.studentIdHint || '学号格式不符合学校规则',
            400
          );
        }
      } catch {
        /* 跳过非法正则 */
      }

      const dup = await db
        .select({ id: users.id })
        .from(users)
        .where(or(eq(users.studentId, studentId), eq(users.email, email)))
        .limit(1);
      if (dup.length > 0) {
        return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该学号或邮箱已注册，请直接登录', 409);
      }

      const phoneDup = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.phone, body.phone))
        .limit(1);
      if (phoneDup.length > 0) {
        return fail(c, ERROR_CODES.PHONE_ALREADY_REGISTERED, '该手机号已注册，请直接登录', 409);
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
          const [invite] = await tx
            .select()
            .from(inviteCodes)
            .where(eq(inviteCodes.code, inviteCodeInput))
            .limit(1);

          if (
            !invite ||
            invite.isRevoked ||
            (invite.expiresAt && invite.expiresAt.getTime() <= nowMs) ||
            invite.usedCount >= invite.maxUses
          ) {
            throw new InviteConsumeError(
              ERROR_CODES.INVALID_INVITE_CODE,
              '邀请码无效、已过期或已达使用上限',
            );
          }

          const [inviter] = await tx
            .select({
              id: users.id,
              level: users.level,
              role: users.role,
              specialTitle: users.specialTitle,
              isBanned: users.isBanned,
            })
            .from(users)
            .where(eq(users.id, invite.creatorId))
            .limit(1);

          if (!inviter || inviter.isBanned) {
            throw new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '该邀请码已失效');
          }

          const inviterQuota = getUserInviteQuota({
            level: inviter.level,
            role: inviter.role,
            specialTitle: inviter.specialTitle,
          });

          const consumedCode = await tx
            .update(inviteCodes)
            .set({ usedCount: sql`${inviteCodes.usedCount} + 1` })
            .where(
              and(
                eq(inviteCodes.id, invite.id),
                eq(inviteCodes.isRevoked, false),
                sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`,
              ),
            )
            .returning({ id: inviteCodes.id });

          if (consumedCode.length === 0) {
            throw new InviteConsumeError(
              ERROR_CODES.INVALID_INVITE_CODE,
              '邀请码已达使用上限或已失效',
            );
          }

          const inviterCond =
            inviterQuota === null
              ? and(eq(users.id, inviter.id), eq(users.isBanned, false))
              : and(
                  eq(users.id, inviter.id),
                  eq(users.isBanned, false),
                  sql`${users.inviteUsedCount} < ${inviterQuota}`,
                );

          const updatedInviter = await tx
            .update(users)
            .set({ inviteUsedCount: sql`${users.inviteUsedCount} + 1`, updatedAt: now })
            .where(inviterCond)
            .returning({ id: users.id });

          if (updatedInviter.length === 0) {
            throw new InviteConsumeError(
              ERROR_CODES.INVITE_QUOTA_EXCEEDED,
              '邀请人可用邀请次数已用尽',
            );
          }

          await consumePhoneVerificationCode(tx, body.phone, body.smsCode, nowMs);

          await tx.insert(users).values({
            id: uid,
            studentId,
            email,
            phone: body.phone,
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
            invitedBy: inviter.id,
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
              message: `新用户通过邀请码注册：${name} (${studentId})`,
              studentId,
              invitedBy: inviter.id,
              inviteCode: invite.code,
            },
            now
          );
        });
      } catch (err) {
        if (err instanceof InviteConsumeError) {
          return fail(c, err.code, err.message, err.status);
        }
        if (err instanceof PhoneVerificationError) {
          if (err.recordAttempt) {
            const [updated] = await db
              .update(phoneVerificationCodes)
              .set({
                attempts: sql`${phoneVerificationCodes.attempts} + 1`,
                updatedAt: new Date(nowMs),
              })
              .where(
                and(
                  eq(phoneVerificationCodes.phone, body.phone),
                  isNull(phoneVerificationCodes.consumedAt),
                  gt(phoneVerificationCodes.expiresAt, new Date(nowMs)),
                ),
              )
              .returning({ attempts: phoneVerificationCodes.attempts });
            const nextAttempts = Number(updated?.attempts ?? 0);
            if (nextAttempts >= PHONE_VERIFICATION_MAX_ATTEMPTS) {
              return fail(c, ERROR_CODES.INVALID_PHONE_CODE, '验证码错误次数过多，请重新获取', 429);
            }
          }
          return fail(c, err.code, err.message, err.status);
        }
        if (isPgUniqueViolation(err)) {
          return fail(c, ERROR_CODES.ACCOUNT_EXISTS, '该学号、邮箱或手机号已注册，请直接登录', 409);
        }
        throw err;
      }

      const authUser = serializeAuthUser({
        id: uid,
        studentId,
        email,
        name,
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

      c.header('Set-Cookie', buildSessionCookie(sessToken, maxAge, isSecure, body.remember));
      return ok(c, {
        user: toPublicAuthUser(authUser),
        permissions: authUser.permissions,
        expiresAt: expiresAt.toISOString(),
      });
    })

    .post('/password', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再修改密码', 401);

      const clientIp = c.get('clientIp') || 'unknown';
      const isSecure = c.get('isSecure') ?? false;
      const nowMs = deps.now ? deps.now() : Date.now();

      const rl = await checkRouteRateLimit(kv, 'auth_password', clientIp, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '修改密码请求过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, changePasswordSchema);
      if (!parsed.ok) return parsed.response;
      const oldPassword = parsed.data.oldPassword ?? parsed.data.currentPassword ?? '';
      const newPassword = parsed.data.newPassword;

      const lockState = await getAuthLockoutState(db, kv, 'password', user.id, clientIp, nowMs);

      const rows = await db
        .select({ id: users.id, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);
      const row = rows[0];

      if (!row || !(await verifyPassword(oldPassword, row.passwordHash))) {
        const nextLock = await recordAuthFailure(db, kv, 'password', user.id, clientIp, nowMs);
        if (lockState.locked) {
          c.header('Retry-After', String(Math.max(1, nextLock.retryAfterSec || lockState.retryAfterSec)));
          return fail(c, ERROR_CODES.RATE_LIMITED, '修改密码失败次数过多，请稍后再试', 429);
        }
        return fail(c, ERROR_CODES.INVALID_PASSWORD, '当前密码不正确', 401);
      }

      await clearAuthLockout(db, kv, 'password', user.id, clientIp);

      const nextHash = await hashPassword(newPassword);
      const now = new Date(nowMs);
      const nextToken = randomToken();
      const nextTokenHash = hashSessionToken(nextToken);
      const maxAge = SESSION_REMEMBER_MAX_AGE_SEC;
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

      c.header('Set-Cookie', makeSessionCookie(nextToken, maxAge, isSecure));
      return ok(c, {
        changed: true,
        updated: true,
        expiresAt: expiresAt.toISOString(),
      });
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
    })

    .get('/invites', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      const [row] = await db
        .select({
          level: users.level,
          role: users.role,
          specialTitle: users.specialTitle,
          inviteUsedCount: users.inviteUsedCount,
        })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);
      if (!row) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
      }
      const quota = getUserInviteQuota({
        level: row.level,
        role: row.role,
        specialTitle: row.specialTitle,
      });
      const remaining = quota === null ? null : Math.max(0, quota - row.inviteUsedCount);
      const codes = await db
        .select({
          id: inviteCodes.id,
          code: inviteCodes.code,
          maxUses: inviteCodes.maxUses,
          usedCount: inviteCodes.usedCount,
          note: inviteCodes.note,
          isRevoked: inviteCodes.isRevoked,
          expiresAt: inviteCodes.expiresAt,
          createdAt: inviteCodes.createdAt,
        })
        .from(inviteCodes)
        .where(eq(inviteCodes.creatorId, user.id))
        .orderBy(desc(inviteCodes.createdAt))
        .limit(100);

      return ok(c, {
        quota,
        usedCount: row.inviteUsedCount,
        remaining,
        codes: codes.map((item) => ({
          ...item,
          expiresAt: item.expiresAt ? item.expiresAt.toISOString() : null,
          createdAt: item.createdAt.toISOString(),
        })),
      });
    })

    .post('/invites', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      if (user.isBanned) {
        return fail(c, ERROR_CODES.USER_BANNED, '账号已被封禁，无法生成邀请码', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'auth_create_invite', user.id, 30, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '生成邀请码过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(c, createInviteCodeSchema);
      if (!parsed.ok) return parsed.response;
      const body = parsed.data;

      const [row] = await db
        .select({
          id: users.id,
          level: users.level,
          role: users.role,
          specialTitle: users.specialTitle,
          inviteUsedCount: users.inviteUsedCount,
        })
        .from(users)
        .where(eq(users.id, user.id))
        .limit(1);
      if (!row) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '用户不存在', 401);
      }

      const quota = getUserInviteQuota({
        level: row.level,
        role: row.role,
        specialTitle: row.specialTitle,
      });

      const now = new Date(nowMs);
      const activeCodes = await db
        .select({
          id: inviteCodes.id,
          maxUses: inviteCodes.maxUses,
          usedCount: inviteCodes.usedCount,
        })
        .from(inviteCodes)
        .where(
          and(
            eq(inviteCodes.creatorId, user.id),
            eq(inviteCodes.isRevoked, false),
            sql`${inviteCodes.usedCount} < ${inviteCodes.maxUses}`,
            or(isNull(inviteCodes.expiresAt), gt(inviteCodes.expiresAt, now)),
          ),
        );

      if (activeCodes.length >= 20) {
        return fail(
          c,
          ERROR_CODES.INVITE_QUOTA_EXCEEDED,
          '有效邀请码数量已达上限（20 个），请先作废未使用的邀请码',
          400,
        );
      }

      if (quota !== null) {
        const remaining = Math.max(0, quota - row.inviteUsedCount);
        if (remaining <= 0) {
          return fail(
            c,
            ERROR_CODES.INVITE_QUOTA_EXCEEDED,
            '你的邀请次数已用完，升级等级可获得更多邀请名额',
            403,
          );
        }
        const activeAllocated = activeCodes.reduce(
          (sum, item) => sum + Math.max(0, Number(item.maxUses) - Number(item.usedCount)),
          0,
        );
        const allocatable = Math.max(0, remaining - activeAllocated);
        if (body.maxUses > allocatable) {
          return fail(
            c,
            ERROR_CODES.INVITE_QUOTA_EXCEEDED,
            activeAllocated > 0
              ? `当前可分配邀请名额为 ${allocatable}（已有 ${activeAllocated} 个名额在有效邀请码中），请减少人数或先作废旧码`
              : `当前剩余可用邀请次数为 ${remaining}，无法生成 ${body.maxUses} 人的邀请码`,
            400,
          );
        }
      }

      const expiresAt = body.expiresInDays
        ? new Date(nowMs + body.expiresInDays * 86400_000)
        : null;
      const sanitizedNote = body.note
        ? sanitizeTextInput(body.note, { singleLine: true }).slice(0, 64)
        : '';
      const note = sanitizedNote || null;

      let created: typeof inviteCodes.$inferSelect | null = null;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = generateInviteCodeString();
        const id = randomId('inv');
        try {
          const [inserted] = await db
            .insert(inviteCodes)
            .values({
              id,
              code,
              creatorId: user.id,
              maxUses: body.maxUses,
              usedCount: 0,
              note,
              isRevoked: false,
              expiresAt,
              createdAt: now,
            })
            .returning();
          created = inserted ?? null;
          break;
        } catch (err) {
          if (!isPgUniqueViolation(err)) throw err;
        }
      }

      if (!created) {
        return fail(c, ERROR_CODES.CONFLICT, '生成邀请码失败，请重试', 500);
      }

      return ok(c, {
        invite: {
          id: created.id,
          code: created.code,
          maxUses: created.maxUses,
          usedCount: created.usedCount,
          note: created.note,
          isRevoked: created.isRevoked,
          expiresAt: created.expiresAt ? created.expiresAt.toISOString() : null,
          createdAt: created.createdAt.toISOString(),
        },
        quota,
        usedCount: row.inviteUsedCount,
        remaining: quota === null ? null : Math.max(0, quota - row.inviteUsedCount),
      });
    })

    .delete('/invites/:id', async (c) => {
      const user = c.get('user');
      if (!user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      }
      const inviteId = c.req.param('id')?.trim();
      if (!inviteId) {
        return fail(c, ERROR_CODES.MISSING_ID, '缺少邀请码 ID', 400);
      }

      const [updated] = await db
        .update(inviteCodes)
        .set({ isRevoked: true })
        .where(and(eq(inviteCodes.id, inviteId), eq(inviteCodes.creatorId, user.id)))
        .returning({ id: inviteCodes.id });

      if (!updated) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到该邀请码或无权操作', 404);
      }

      return ok(c, { revoked: true, id: updated.id });
    });
}
