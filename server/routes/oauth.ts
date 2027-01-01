/* ==========================================================================
   OAuth2 / OIDC External Login Routes (GitHub / Google / Generic OIDC)
   ========================================================================== */

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, lte, sql } from 'drizzle-orm';
import {
  ERROR_CODES,
  MAX_SESSIONS_PER_USER,
  SESSION_REMEMBER_MAX_AGE_SEC,
} from '../../shared/constants';
import { computeNameColor, DEFAULT_USER_PERMISSIONS } from '../../shared/permissions';
import { isEffectivelyBanned } from '../../shared/ban';
import { emailAddressSchema } from '../../shared/schemas/blog';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { sessions, userOauthAccounts, users } from '../db/schema';
import {
  buildSessionCookie,
  countCookieOccurrences,
  hashSessionToken,
  parseCookies,
} from '../middleware/auth';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import type { ForbiddenWordRule } from '../services/moderation';
import { hashPassword, randomId, randomToken, safeTokenEqual } from '../services/password';
import {
  deriveHandleBase,
  isUsableHandle,
  validateHandleWithRules,
  validateNicknameWithRules,
} from '../services/profile';
import {
  fail,
  loadEnabledForbiddenWords,
  ok,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

type OAuthProviderId = 'github' | 'google' | 'oidc';

const OAUTH_STATE_COOKIE = 'cardien_oauth_state';
const OAUTH_STATE_TTL_SEC = 600;
const OAUTH_FETCH_TIMEOUT_MS = 10_000;

interface OAuthProviderMeta {
  id: OAuthProviderId;
  label: string;
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  scope: string;
}

interface OAuthStatePayload {
  provider: OAuthProviderId;
  codeVerifier: string;
  bindUserId?: string | null;
  redirectTo: string;
  createdAt: number;
}

function makeOauthStateCookie(state: string, isSecure: boolean): string {
  return `${OAUTH_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/auth/oauth; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}; Max-Age=${OAUTH_STATE_TTL_SEC}`;
}

function clearOauthStateCookie(isSecure: boolean): string {
  return `${OAUTH_STATE_COOKIE}=; Path=/api/auth/oauth; HttpOnly; SameSite=Lax${isSecure ? '; Secure' : ''}; Max-Age=0`;
}

function getConfiguredProviders(deps: AppDeps): Map<OAuthProviderId, OAuthProviderMeta> {
  const map = new Map<OAuthProviderId, OAuthProviderMeta>();
  const { env } = deps;
  if (env.OAUTH_GITHUB_CLIENT_ID && env.OAUTH_GITHUB_CLIENT_SECRET) {
    map.set('github', {
      id: 'github',
      label: 'GitHub',
      clientId: env.OAUTH_GITHUB_CLIENT_ID,
      clientSecret: env.OAUTH_GITHUB_CLIENT_SECRET,
      authUrl: 'https://github.com/login/oauth/authorize',
      tokenUrl: 'https://github.com/login/oauth/access_token',
      userinfoUrl: 'https://api.github.com/user',
      scope: 'read:user user:email',
    });
  }
  if (env.OAUTH_GOOGLE_CLIENT_ID && env.OAUTH_GOOGLE_CLIENT_SECRET) {
    map.set('google', {
      id: 'google',
      label: 'Google',
      clientId: env.OAUTH_GOOGLE_CLIENT_ID,
      clientSecret: env.OAUTH_GOOGLE_CLIENT_SECRET,
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
      scope: 'openid profile email',
    });
  }
  if (
    env.OAUTH_OIDC_CLIENT_ID &&
    env.OAUTH_OIDC_CLIENT_SECRET &&
    env.OAUTH_OIDC_AUTH_URL &&
    env.OAUTH_OIDC_TOKEN_URL &&
    env.OAUTH_OIDC_USERINFO_URL
  ) {
    map.set('oidc', {
      id: 'oidc',
      label: env.OAUTH_OIDC_NAME || 'SSO 统一认证',
      clientId: env.OAUTH_OIDC_CLIENT_ID,
      clientSecret: env.OAUTH_OIDC_CLIENT_SECRET,
      authUrl: env.OAUTH_OIDC_AUTH_URL,
      tokenUrl: env.OAUTH_OIDC_TOKEN_URL,
      userinfoUrl: env.OAUTH_OIDC_USERINFO_URL,
      scope: 'openid profile email',
    });
  }
  return map;
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function resolveCallbackUrl(deps: AppDeps, requestUrl: string, provider: OAuthProviderId): string {
  const base = deps.env.SITE_ORIGIN
    ? deps.env.SITE_ORIGIN.replace(/\/+$/, '')
    : new URL(requestUrl).origin;
  return `${base}/api/auth/oauth/${provider}/callback`;
}

function sanitizeSafeRedirect(raw?: string | null): string {
  const s = String(raw || '').trim();
  if (s.startsWith('/') && !s.startsWith('//') && !s.includes('\\')) return s;
  return '/';
}

function resolveSafeOauthNickname(
  preferred: unknown,
  fallbackUsername: string,
  rules: readonly ForbiddenWordRule[],
): string {
  const first = validateNicknameWithRules(preferred, rules);
  if (first.ok) return first.name;
  const second = validateNicknameWithRules(fallbackUsername, rules);
  if (second.ok) return second.name;
  const generated = `用户_${randomId('').slice(-6)}`;
  const third = validateNicknameWithRules(generated, rules);
  return third.ok ? third.name : '新用户';
}

async function allocateOauthHandle(
  db: AppDeps['db'],
  preferred: string,
  rules: readonly ForbiddenWordRule[],
): Promise<string> {
  const base = deriveHandleBase(preferred) || 'oauth_user';
  const baseCheck = isUsableHandle(base) ? validateHandleWithRules(base, rules) : { ok: false as const };
  const seed = baseCheck.ok ? baseCheck.username : 'oauth_user';
  for (let n = 0; n <= 9999; n++) {
    const suffix = n === 0 ? '' : `_${n}`;
    const cand = `${seed.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
    if (!validateHandleWithRules(cand, rules).ok) continue;
    const dup = await db.select({ id: users.id }).from(users).where(eq(users.username, cand)).limit(1);
    if (dup.length === 0) return cand;
  }
  return `u_${randomId('').slice(0, 14)}`;
}

async function resolveVerifiedOauthEmail(
  providerId: OAuthProviderId,
  profile: Record<string, unknown>,
  accessToken: string,
  fetchFn: typeof fetch,
): Promise<{ providerEmail: string | null; verifiedEmail: string | null }> {
  const rawEmailParsed =
    typeof profile.email === 'string' ? emailAddressSchema.safeParse(profile.email) : null;
  const validProfileEmail = rawEmailParsed?.success ? rawEmailParsed.data : null;

  if (providerId === 'github') {
    try {
      const emailsRes = await fetchFn('https://api.github.com/user/emails', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Cardien-OAuth',
        },
        signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
      });
      if (emailsRes.ok) {
        const list = (await emailsRes.json()) as unknown;
        if (Array.isArray(list)) {
          const primaryVerified = list.find(
            (item): item is { email: string; primary?: boolean; verified?: boolean } =>
              Boolean(
                item &&
                  typeof item === 'object' &&
                  (item as Record<string, unknown>).verified === true &&
                  (item as Record<string, unknown>).primary === true &&
                  typeof (item as Record<string, unknown>).email === 'string',
              ),
          );
          if (primaryVerified) {
            const parsed = emailAddressSchema.safeParse(primaryVerified.email);
            if (parsed.success) {
              return { providerEmail: parsed.data, verifiedEmail: parsed.data };
            }
          }
        }
      }
    } catch {
      /* /user/emails unavailable or timed out — fall back to unverified status */
    }
    return { providerEmail: validProfileEmail, verifiedEmail: null };
  }

  /* Google / OIDC: require strict boolean email_verified === true */
  const isExplicitlyVerified = profile.email_verified === true && validProfileEmail !== null;
  return {
    providerEmail: validProfileEmail,
    verifiedEmail: isExplicitlyVerified ? validProfileEmail : null,
  };
}

export function createOAuthRoutes(deps: AppDeps) {
  const { db, kv } = deps;
  const fetchFn = deps.fetchFn ?? fetch;

  return new Hono<AppHonoEnv>()
    .get('/providers', (c) => {
      const configured = getConfiguredProviders(deps);
      return ok(c, {
        providers: [...configured.values()].map((p) => ({ id: p.id, label: p.label })),
      });
    })

    .get('/accounts', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const rows = await db
        .select({
          id: userOauthAccounts.id,
          provider: userOauthAccounts.provider,
          providerUsername: userOauthAccounts.providerUsername,
          providerEmail: userOauthAccounts.providerEmail,
          createdAt: userOauthAccounts.createdAt,
        })
        .from(userOauthAccounts)
        .where(eq(userOauthAccounts.userId, user.id));
      return ok(c, { accounts: rows });
    })

    .delete('/accounts/:id', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const id = c.req.param('id');
      const deleted = await db
        .delete(userOauthAccounts)
        .where(and(eq(userOauthAccounts.id, id), eq(userOauthAccounts.userId, user.id)))
        .returning({ id: userOauthAccounts.id });
      if (deleted.length === 0) {
        return fail(c, ERROR_CODES.NOT_FOUND, '未找到绑定记录', 404);
      }
      return ok(c, { unbound: true });
    })

    .get('/:provider/start', async (c) => {
      const providerId = c.req.param('provider') as OAuthProviderId;
      const provider = getConfiguredProviders(deps).get(providerId);
      if (!provider) {
        return fail(c, ERROR_CODES.NOT_FOUND, '该第三方登录渠道未启用', 404);
      }
      const user = c.get('user');
      const mode = c.req.query('mode') === 'bind' ? 'bind' : 'login';
      if (mode === 'bind' && !user) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '绑定账号前请先登录', 401);
      }

      const state = randomToken();
      const codeVerifier = randomToken();
      const stateData: OAuthStatePayload = {
        provider: providerId,
        codeVerifier,
        bindUserId: mode === 'bind' && user ? user.id : null,
        redirectTo: sanitizeSafeRedirect(c.req.query('redirect')),
        createdAt: deps.now ? deps.now() : Date.now(),
      };
      await kv.put(`oauth:state:${state}`, JSON.stringify(stateData), {
        expirationTtl: OAUTH_STATE_TTL_SEC,
      });

      const isSecure = c.get('isSecure') ?? false;
      c.header('Set-Cookie', makeOauthStateCookie(state, isSecure), { append: true });

      const authUrl = new URL(provider.authUrl);
      authUrl.searchParams.set('client_id', provider.clientId);
      authUrl.searchParams.set('redirect_uri', resolveCallbackUrl(deps, c.req.url, providerId));
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('scope', provider.scope);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', pkceChallenge(codeVerifier));
      authUrl.searchParams.set('code_challenge_method', 'S256');

      return c.redirect(authUrl.toString(), 302);
    })

    .get('/:provider/callback', async (c) => {
      const providerId = c.req.param('provider') as OAuthProviderId;
      const provider = getConfiguredProviders(deps).get(providerId);
      if (!provider) {
        return fail(c, ERROR_CODES.NOT_FOUND, '该第三方登录渠道未启用', 404);
      }

      const isSecure = c.get('isSecure') ?? false;
      c.header('Set-Cookie', clearOauthStateCookie(isSecure), { append: true });

      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'oauth_callback', clientIp, 30, 60_000, nowMs);
      if (!rl.allowed) return fail(c, ERROR_CODES.RATE_LIMITED, '登录请求过于频繁', 429);

      const code = (c.req.query('code') || '').trim();
      const state = (c.req.query('state') || '').trim();
      if (!code || !state) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '缺少授权码或状态参数', 400);
      }

      /* 校验浏览器 HttpOnly state Cookie，防止 Login CSRF 攻击 */
      const rawCookie = c.req.header('cookie') || '';
      if (countCookieOccurrences(rawCookie, OAUTH_STATE_COOKIE) !== 1) {
        return fail(c, ERROR_CODES.FORBIDDEN, '授权状态校验失败，请重新发起登录', 403);
      }
      const cookieState = parseCookies(rawCookie)[OAUTH_STATE_COOKIE] || '';
      if (!cookieState || !safeTokenEqual(cookieState, state)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '授权状态校验失败，请重新发起登录', 403);
      }

      const rawState = await kv.get(`oauth:state:${state}`);
      await kv.delete(`oauth:state:${state}`).catch(() => {});
      if (!rawState) {
        return fail(c, ERROR_CODES.FORBIDDEN, '授权状态无效或已过期，请重试', 403);
      }

      let stateObj: OAuthStatePayload;
      try {
        stateObj = JSON.parse(rawState) as OAuthStatePayload;
      } catch {
        return fail(c, ERROR_CODES.FORBIDDEN, '授权状态损坏', 403);
      }
      if (stateObj.provider !== providerId) {
        return fail(c, ERROR_CODES.FORBIDDEN, '授权渠道不匹配', 403);
      }

      let tokenRes: Response;
      try {
        tokenRes = await fetchFn(provider.tokenUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            client_id: provider.clientId,
            client_secret: provider.clientSecret,
            code,
            redirect_uri: resolveCallbackUrl(deps, c.req.url, providerId),
            grant_type: 'authorization_code',
            code_verifier: stateObj.codeVerifier,
          }).toString(),
          signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        });
      } catch {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '连接第三方登录服务超时，请稍后重试', 502);
      }
      if (!tokenRes.ok) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '换取第三方访问令牌失败', 401);
      }
      const tokenJson = (await tokenRes.json()) as Record<string, unknown>;
      const accessToken = String(tokenJson.access_token || '');
      if (!accessToken) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '未获取到访问令牌', 401);
      }

      let userinfoRes: Response;
      try {
        userinfoRes = await fetchFn(provider.userinfoUrl, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/json',
            'User-Agent': 'Cardien-OAuth',
          },
          signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
        });
      } catch {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '获取第三方用户信息超时，请稍后重试', 502);
      }
      if (!userinfoRes.ok) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '获取第三方用户信息失败', 401);
      }
      const profile = (await userinfoRes.json()) as Record<string, unknown>;
      const providerUserId = String(profile.sub ?? profile.id ?? '').trim();
      if (!providerUserId) {
        return fail(c, ERROR_CODES.UNAUTHORIZED, '第三方用户标识缺失', 401);
      }
      const providerUsername = String(
        profile.login ?? profile.preferred_username ?? profile.name ?? `${providerId}_${providerUserId}`
      ).slice(0, 128);
      const { providerEmail, verifiedEmail } = await resolveVerifiedOauthEmail(
        providerId,
        profile,
        accessToken,
        fetchFn,
      );

      const now = new Date(nowMs);
      if (stateObj.bindUserId) {
        const caller = c.get('user');
        if (!caller || caller.id !== stateObj.bindUserId) {
          return fail(c, ERROR_CODES.UNAUTHORIZED, '绑定会话已失效，请重新登录', 401);
        }
        const conflict = await db
          .select({ userId: userOauthAccounts.userId })
          .from(userOauthAccounts)
          .where(
            and(
              eq(userOauthAccounts.provider, providerId),
              eq(userOauthAccounts.providerUserId, providerUserId),
            ),
          )
          .limit(1);
        if (conflict.length > 0 && conflict[0]!.userId !== caller.id) {
          return fail(c, ERROR_CODES.CONFLICT, '该第三方账号已绑定其他用户', 409);
        }
        if (conflict.length === 0) {
          await db.insert(userOauthAccounts).values({
            id: randomId('oauth'),
            userId: caller.id,
            provider: providerId,
            providerUserId,
            providerUsername,
            providerEmail,
            createdAt: now,
          });
        }
        return c.redirect(stateObj.redirectTo || '/me', 302);
      }

      const [existingLink] = await db
        .select({ userId: userOauthAccounts.userId })
        .from(userOauthAccounts)
        .where(
          and(
            eq(userOauthAccounts.provider, providerId),
            eq(userOauthAccounts.providerUserId, providerUserId),
          ),
        )
        .limit(1);

      let targetUser: typeof users.$inferSelect | undefined;
      if (existingLink) {
        const [u] = await db.select().from(users).where(eq(users.id, existingLink.userId)).limit(1);
        targetUser = u;
      }

      if (!targetUser) {
        const { initialized, config } = await getCachedSiteConfigRow(db, kv);
        if (!initialized) {
          return fail(c, ERROR_CODES.NOT_INITIALIZED, '站点尚未初始化', 403);
        }
        if (config.requireInviteCode) {
          return fail(c, ERROR_CODES.INVALID_INVITE_CODE, '当前站点开启了邀请码注册，请先用邀请码注册后再绑定第三方账号', 403);
        }

        const forbiddenRules = await loadEnabledForbiddenWords(db, kv);
        const displayName = resolveSafeOauthNickname(
          profile.name ?? providerUsername,
          providerUsername,
          forbiddenRules,
        );
        const uid = randomId('u');
        const handle = await allocateOauthHandle(db, providerUsername, forbiddenRules);
        const pwdHash = await hashPassword(randomToken());
        const nameColor = computeNameColor('user', 1);

        let emailToSet: string | null = null;
        if (verifiedEmail) {
          const emailDup = await db.select({ id: users.id }).from(users).where(eq(users.email, verifiedEmail)).limit(1);
          if (emailDup.length === 0) emailToSet = verifiedEmail;
        }

        targetUser = await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(users)
            .values({
              id: uid,
              username: handle,
              email: emailToSet,
              emailVerified: Boolean(emailToSet),
              name: displayName,
              passwordHash: pwdHash,
              role: 'user',
              level: 1,
              exp: 0,
              nameColor,
              permissions: DEFAULT_USER_PERMISSIONS,
              isBanned: false,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          await tx.insert(userOauthAccounts).values({
            id: randomId('oauth'),
            userId: uid,
            provider: providerId,
            providerUserId,
            providerUsername,
            providerEmail,
            createdAt: now,
          });

          await writeAudit(
            tx,
            { id: uid, name: displayName },
            'oauth_register',
            'user',
            uid,
            { message: `通过 ${provider.label} 登录注册：${displayName} (@${handle})`, provider: providerId },
            now,
          );
          return inserted!;
        });
      }

      if (isEffectivelyBanned(targetUser.isBanned, targetUser.bannedUntil, nowMs)) {
        return fail(c, ERROR_CODES.USER_BANNED, '该账号已被限制登录', 403);
      }
      if (targetUser.isBanned) {
        await db
          .update(users)
          .set({ isBanned: false, bannedUntil: null, updatedAt: now })
          .where(eq(users.id, targetUser.id));
        targetUser.isBanned = false;
        targetUser.bannedUntil = null;
      }

      const sessToken = randomToken();
      const sessTokenHash = hashSessionToken(sessToken);
      const maxAge = SESSION_REMEMBER_MAX_AGE_SEC;
      const expiresAt = new Date(nowMs + maxAge * 1000);
      const userId = targetUser.id;
      const userAgent = (c.req.header('user-agent') || '').slice(0, 500);

      await db.transaction(async (tx) => {
        await tx
          .delete(sessions)
          .where(and(eq(sessions.userId, userId), lte(sessions.expiresAt, now)));

        await tx.insert(sessions).values({
          id: randomId('sess'),
          tokenHash: sessTokenHash,
          userId,
          ipAddress: clientIp,
          userAgent,
          expiresAt,
          createdAt: now,
        });

        await tx.execute(sql`
          WITH keep_sessions AS (
            SELECT id FROM ${sessions}
            WHERE user_id = ${userId}
            ORDER BY created_at DESC, id DESC
            LIMIT ${MAX_SESSIONS_PER_USER}
          )
          DELETE FROM ${sessions}
          WHERE user_id = ${userId}
            AND id NOT IN (SELECT id FROM keep_sessions)
        `);
      });

      c.header('Set-Cookie', buildSessionCookie(sessToken, maxAge, isSecure, true), { append: true });
      return c.redirect(stateObj.redirectTo || '/', 302);
    });
}
