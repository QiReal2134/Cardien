/* ==========================================================================
   Feedback Routes · 快捷问题反馈 -> 统一私信通知所有 dev 标签用户 + 多层防 DoS 限流
   ========================================================================== */

import { Hono } from 'hono';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import {
  ERROR_CODES,
  FEEDBACK_LIMITS,
} from '../../shared/constants';
import { resolveUserTitles } from '../../shared/levels';
import { feedbackPage } from '../../shared/feedback-page';
import { PERM, hasPerm } from '../../shared/permissions';
import { createFeedbackSchema } from '../../shared/schemas/feedback';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { directMessages, notifications, users } from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import { randomId, sha256Hex } from '../services/password';
import { isNotEffectivelyBannedSql } from './ban-filter';
import {
  fail,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';
import { evaluateForbiddenWords } from '../services/moderation';

export function createFeedbackRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  return new Hono<AppHonoEnv>().post('/feedback', async (c) => {
    const user = c.get('user');
    if (!user) {
      return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录后再提交反馈', 401);
    }
    if (!hasPerm(user.permissions, PERM.CREATE_COMMENT)) {
      return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，暂无法提交反馈', 403);
    }

    const nowMs = deps.now ? deps.now() : Date.now();
    const clientIp = c.get('clientIp') || 'unknown';

    /* 1. IP 维度短窗与日限流（防止多账号脚本刷爆接口） */
    const ipBurst = await checkRouteRateLimit(
      kv,
      'feedback_ip_10m',
      clientIp,
      FEEDBACK_LIMITS.IP_10M_MAX,
      10 * 60_000,
      nowMs,
    );
    if (!ipBurst.allowed) {
      c.header('Retry-After', String(ipBurst.retryAfterSec));
      return fail(c, ERROR_CODES.RATE_LIMITED, '当前网络提交反馈过于频繁，请稍后再试', 429);
    }

    const ipDaily = await checkRouteRateLimit(
      kv,
      'feedback_ip_day',
      clientIp,
      FEEDBACK_LIMITS.IP_DAILY_MAX,
      86_400_000,
      nowMs,
    );
    if (!ipDaily.allowed) {
      c.header('Retry-After', String(ipDaily.retryAfterSec));
      return fail(c, ERROR_CODES.RATE_LIMITED, '当前网络今日反馈次数已达上限，请明天再试', 429);
    }

    /* 2. 校验与清洗请求体 */
    const parsed = await parseJsonBody(c, createFeedbackSchema);
    if (!parsed.ok) return parsed.response;

    const category = parsed.data.category;
    const title = sanitizeTextInput(parsed.data.title).slice(0, FEEDBACK_LIMITS.TITLE_MAX);
    const content = sanitizeTextInput(parsed.data.content).slice(0, FEEDBACK_LIMITS.CONTENT_MAX);
    const pageUrl = feedbackPage(parsed.data.pageUrl);
    const contact = parsed.data.contact
      ? sanitizeTextInput(parsed.data.contact).slice(0, FEEDBACK_LIMITS.CONTACT_MAX)
      : '';

    if (title.length < FEEDBACK_LIMITS.TITLE_MIN) {
      return fail(c, ERROR_CODES.VALIDATION_ERROR, `标题至少 ${FEEDBACK_LIMITS.TITLE_MIN} 个有效字符`, 400);
    }
    if (content.length < FEEDBACK_LIMITS.CONTENT_MIN) {
      return fail(c, ERROR_CODES.VALIDATION_ERROR, `问题描述至少 ${FEEDBACK_LIMITS.CONTENT_MIN} 个有效字符`, 400);
    }

    /* 2.5 Layer 1 本地违禁词检查（防止滥用反馈渠道向开发团队群发违禁/辱骂私信） */
    const forbiddenRules = await loadEnabledForbiddenWords(db, kv);
    const feedbackMod = evaluateForbiddenWords(
      forbiddenRules,
      { title, content: [content, contact].filter(Boolean).join('\n') },
      { collapseNewlines: true },
    );
    if (feedbackMod.decision === 'block' || feedbackMod.decision === 'review') {
      return fail(c, ERROR_CODES.CONTENT_BLOCKED, '反馈内容疑似包含不当信息，请修改后重试', 400);
    }
    const safeTitle = feedbackMod.sanitizedTitle.trim() || title;
    const safeContent =
      evaluateForbiddenWords(forbiddenRules, { content }, { collapseNewlines: true }).sanitizedContent.trim() ||
      content;
    const safeContact = contact
      ? evaluateForbiddenWords(forbiddenRules, { content: contact }, { collapseNewlines: true }).sanitizedContent.trim()
      : '';

    /* 3. 重复内容去重（同一用户短时间内不可重复提交相同 issue） */
    const dupDigest = sha256Hex(`${user.id}:${category}:${title}:${content}`);
    const dupKey = `feedback:dup:${dupDigest}`;
    const alreadySubmitted = await kv.get(dupKey);
    if (alreadySubmitted) {
      return fail(c, ERROR_CODES.DUPLICATE_SPAM, '请勿重复提交相同的反馈内容', 429);
    }

    /* 4. 先确认收件人，未送达时不扣用户配额。 */
    const candidateDevs = await db
      .select({
        id: users.id,
        name: users.name,
        role: users.role,
        level: users.level,
        specialTitle: users.specialTitle,
        badge: users.badge,
      })
      .from(users)
      .where(
        and(
          isNotEffectivelyBannedSql(new Date(nowMs)),
          or(
            inArray(users.specialTitle, ['dev', 'Dev', 'Ownner', 'Owner', 'ownner', 'owner']),
            eq(users.role, 'super_admin'),
            inArray(users.badge, ['dev', 'Dev', 'Ownner', 'Owner', 'ownner', 'owner']),
          ),
        ),
      )
      .orderBy(asc(users.createdAt), asc(users.id))
      .limit(FEEDBACK_LIMITS.MAX_DEV_RECIPIENTS * 2);

    const devRecipients = candidateDevs
      .filter(
        (u) =>
          u.id !== user.id &&
          resolveUserTitles({
            level: u.level,
            role: u.role,
            specialTitle: u.specialTitle,
            badge: u.badge,
          }).specialTitle === 'dev',
      )
      .slice(0, FEEDBACK_LIMITS.MAX_DEV_RECIPIENTS);

    if (!devRecipients.length) {
      return fail(c, ERROR_CODES.FEEDBACK_UNAVAILABLE, '暂无反馈接收人，反馈未送达', 503);
    }

    /* 5. 用户维度冷却期 + 每日配额 */
    const userCooldown = await checkRouteRateLimit(
      kv,
      'feedback_user_cd',
      user.id,
      1,
      FEEDBACK_LIMITS.USER_COOLDOWN_MS,
      nowMs,
    );
    if (!userCooldown.allowed) {
      c.header('Retry-After', String(userCooldown.retryAfterSec));
      return fail(
        c,
        ERROR_CODES.RATE_LIMITED,
        `反馈提交过于频繁，请 ${userCooldown.retryAfterSec} 秒后再试`,
        429,
      );
    }

    const userDaily = await checkRouteRateLimit(
      kv,
      'feedback_user_day',
      user.id,
      FEEDBACK_LIMITS.USER_DAILY_MAX,
      86_400_000,
      nowMs,
    );
    if (!userDaily.allowed) {
      c.header('Retry-After', String(userDaily.retryAfterSec));
      return fail(
        c,
        ERROR_CODES.RATE_LIMITED,
        `今日反馈次数已达上限（${FEEDBACK_LIMITS.USER_DAILY_MAX} 次），请明天再试`,
        429,
      );
    }

    const issueId = randomId('fb');
    const { config } = await getCachedSiteConfigRow(db, kv);
    const categoryLabel = config.feedbackCategoryLabels[category] ?? category;
    const now = new Date(nowMs);

    const dmLines = [
      `【问题反馈 #${issueId}】`,
      `类型：${categoryLabel}`,
      `标题：${safeTitle}`,
    ];
    if (pageUrl) dmLines.push(`页面：${pageUrl}`);
    if (safeContact) dmLines.push(`联系：${safeContact}`);
    dmLines.push(`详情：\n${safeContent}`);
    const dmContent = dmLines.join('\n').slice(0, 2000);

    await db.transaction(async (tx) => {
      await tx.insert(directMessages).values(
        devRecipients.map((devUser) => ({
          id: randomId('dm'),
          senderId: user.id,
          recipientId: devUser.id,
          content: dmContent,
          isRead: false,
          createdAt: now,
        })),
      );

      await tx.insert(notifications).values(
        devRecipients.map((devUser) => ({
          id: randomId('ntf'),
          userId: devUser.id,
          actorId: user.id,
          type: 'feedback',
          title: `[Issue反馈] ${user.name}：${safeTitle.slice(0, 60)}`,
          body: `${categoryLabel} · ${safeContent.slice(0, 100)}`,
          link: `/messages?peer=${encodeURIComponent(user.id)}`,
          isRead: false,
          createdAt: now,
        })),
      );

      await writeAudit(
        tx,
        user,
        'feedback_submit',
        'feedback',
        issueId,
        {
          category,
          title: safeTitle,
          pageUrl: pageUrl || null,
          recipientCount: devRecipients.length,
        },
        now,
      );
    });

    await kv.put(dupKey, '1', { expirationTtl: FEEDBACK_LIMITS.DUPLICATE_WINDOW_SEC });

    return ok(
      c,
      {
        issueId,
        deliveredCount: devRecipients.length,
        message: '反馈已发送至开发团队私信，感谢你的反馈！',
      },
      201,
    );
  });
}
