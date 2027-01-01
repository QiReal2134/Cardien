/* ==========================================================================
   Blog IA & Extensions Routes
   Tags, Archives, Series, Custom Pages, Revisions, Link Preview & Runtime Extensions
   ========================================================================== */

import { Hono } from 'hono';
import { and, asc, desc, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm';
import { ERROR_CODES, isValidPostId, type PostStatus } from '../../shared/constants';
import { canAdminCap, PERM, hasPerm, isSiteOwner } from '../../shared/permissions';
import {
  createTagSchema,
  upsertCustomPageSchema,
  upsertRuntimeExtensionSchema,
} from '../../shared/schemas/blog';
import { z } from 'zod';
import { publicationTime } from '../db/queries/public-post';
import { getCachedSiteConfigRow } from '../db/queries/config';
import { canUserSeePost } from '../db/queries/pinned';
import {
  blocks,
  customPages,
  moderationLogs,
  pinnedItems,
  postRevisions,
  posts,
  runtimeExtensions,
  tags,
  users,
} from '../db/schema';
import { checkRouteRateLimit } from '../middleware/rate-limit';
import { sanitizeTextInput } from '../middleware/security';
import {
  deliverWebhookToExtension,
  isSafeExternalUrl,
  resolveAndValidateExternalUrl,
} from '../services/extensions';
import { randomId } from '../services/password';
import { refreshPostTagCounts, savePostRevision, resolvePostTag } from '../services/blog-helpers';
import { isNotEffectivelyBannedOrNullSql } from './ban-filter';
import {
  fail,
  hasExecutionCtx,
  invalidateBlocksCache,
  loadEnabledForbiddenWords,
  ok,
  parseJsonBody,
  resolveAdminUrl,
  resolveOwnSiteHostname,
  scheduleBackground,
  writeAudit,
  type AppDeps,
  type AppHonoEnv,
} from './context';

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function extractMetaTag(html: string, attrName: string, attrValue: string): string {
  const re = new RegExp(
    `<meta[^>]+${attrName}=["']${attrValue}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+${attrName}=["']${attrValue}["']`,
    'i',
  );
  const m = re.exec(html);
  return m ? decodeBasicEntities((m[1] || m[2] || '').trim()) : '';
}

// Use the database timestamp including microseconds, then the id as a tie-breaker.
const publicationCursor = sql<string>`(${publicationTime})::text`;

function parsePage(query: Record<string, string>) {
  const limit = Number(query.limit ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return null;
  if (!query.cursor) return { limit, cursor: null };
  if (query.cursor.length > 256) return null;
  try {
    const parsed = z.tuple([z.string().max(50).refine(s => Number.isFinite(Date.parse(s))), z.string().min(1).max(64)])
      .safeParse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')));
    return parsed.success ? { limit, cursor: parsed.data } : null;
  } catch { return null; }
}

function nextPage(rows: Array<{ id: string; pubTime: string }>, limit: number) {
  const last = rows[limit - 1];
  return rows.length > limit && last
    ? Buffer.from(JSON.stringify([last.pubTime, last.id])).toString('base64url') : null;
}

const LINK_PREVIEW_MAX_BYTES = 65_536;

async function readLimitedUtf8(res: Response, maxBytes = LINK_PREVIEW_MAX_BYTES): Promise<string> {
  if (!res.body) {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let totalBytes = 0;
  let out = '';
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength <= remaining) {
        out += decoder.decode(value, { stream: true });
        totalBytes += value.byteLength;
      } else {
        out += decoder.decode(value.subarray(0, remaining), { stream: false });
        totalBytes = maxBytes;
        await reader.cancel().catch(() => {});
        return out;
      }
    }
    out += decoder.decode();
    await reader.cancel().catch(() => {});
    return out;
  } finally {
    reader.releaseLock();
  }
}

export function createBlogRoutes(deps: AppDeps) {
  const { db, kv, env, moderation } = deps;

  return new Hono<AppHonoEnv>()
    /* ---------- 标签 ---------- */
    .get('/tags', async (c) => {
      const rows = await db
        .select({
          id: tags.id,
          slug: tags.slug,
          name: tags.name,
          description: tags.description,
          color: tags.color,
          postCount: tags.postCount,
          createdAt: tags.createdAt,
        })
        .from(tags)
        .where(gt(tags.postCount, 0))
        .orderBy(desc(tags.postCount), asc(tags.name))
        .limit(200);
      return ok(c, { tags: rows });
    })

    .post('/tags', async (c) => {
      const user = c.get('user');
      if (!user || (!canAdminCap(user.permissions, 'manageBlocks', user.role) && !canAdminCap(user.permissions, 'manageConfig', user.role))) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权管理标签', 403);
      }
      const parsed = await parseJsonBody(c, createTagSchema);
      if (!parsed.ok) return parsed.response;
      const { name, description, color } = parsed.data;
      const slug = parsed.data.slug;
      if (!slug) {
        const tag = await db.transaction(async tx => {
          const resolved = await resolvePostTag(tx, name);
          const [updated] = await tx.update(tags).set({ name, description, color })
            .where(eq(tags.id, resolved.id)).returning();
          return updated;
        });
        return ok(c, { tag });
      }
      const [existing] = await db.select().from(tags).where(eq(tags.slug, slug)).limit(1);
      if (existing) {
        const [updated] = await db
          .update(tags)
          .set({ name, description, color })
          .where(eq(tags.id, existing.id))
          .returning();
        return ok(c, { tag: updated });
      }
      const [created] = await db
        .insert(tags)
        .values({
          id: randomId('tag'),
          slug,
          name,
          description,
          color,
          postCount: 0,
        })
        .returning();
      return ok(c, { tag: created });
    })

    .delete('/tags/:id', async (c) => {
      const user = c.get('user');
      if (!user || (!canAdminCap(user.permissions, 'manageBlocks', user.role) && !canAdminCap(user.permissions, 'manageConfig', user.role))) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权删除标签', 403);
      }
      const id = c.req.param('id');
      await db.delete(tags).where(eq(tags.id, id));
      return ok(c, { deleted: true });
    })

    /* ---------- 归档（按年月聚合） ---------- */
    .get('/archives', async (c) => {
      const { config } = await getCachedSiteConfigRow(db, kv);
      const now = new Date(deps.now ? deps.now() : Date.now());
      const page = parsePage(c.req.query());
      if (!page) return fail(c, ERROR_CODES.VALIDATION_ERROR, '分页参数无效', 400);
      const base = and(
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        eq(posts.visibility, 'public'),
        sql`(${blocks.isPrivate} IS NULL OR ${blocks.isPrivate} = FALSE)`,
        isNotEffectivelyBannedOrNullSql(now),
        config.siteMode === 'blog' ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
      );

      const [total] = await db.select({ count: sql<number>`COUNT(*)::int` })
        .from(posts).leftJoin(users, eq(users.id, posts.authorId)).leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(base);
      const rows = await db
        .select({
          id: posts.id,
          slug: posts.slug,
          pubTime: publicationCursor,
          title: posts.title,
          seriesName: posts.seriesName,
          publishedAt: posts.publishedAt,
          createdAt: posts.createdAt,
          viewCount: posts.viewCount,
          likeCount: posts.likeCount,
          commentCount: posts.commentCount,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(base, page.cursor
          ? sql`(${publicationTime}, ${posts.id}) < (${page.cursor[0]}::timestamptz, ${page.cursor[1]})`
          : undefined))
        .orderBy(desc(publicationTime), desc(posts.id))
        .limit(page.limit + 1);

      const groups = new Map<string, { year: number; month: number; key: string; items: Array<Record<string, unknown>> }>();
      for (const r of rows.slice(0, page.limit)) {
        const dt = r.publishedAt ?? r.createdAt;
        const d = dt instanceof Date ? dt : new Date(String(dt));
        const year = d.getUTCFullYear();
        const month = d.getUTCMonth() + 1;
        const key = `${year}-${String(month).padStart(2, '0')}`;
        const bucket = groups.get(key) ?? { year, month, key, items: [] };
        bucket.items.push({
          id: r.id,
          slug: r.slug,
          title: r.title || '无标题',
          seriesName: r.seriesName,
          createdAt: (r.publishedAt ?? r.createdAt).toISOString(),
          viewCount: r.viewCount,
          likeCount: r.likeCount,
          commentCount: r.commentCount,
        });
        groups.set(key, bucket);
      }

      return ok(c, {
        totalPosts: total?.count ?? 0,
        nextCursor: nextPage(rows, page.limit),
        archives: [...groups.values()],
      });
    })

    /* ---------- 专题合集 ---------- */
    .get('/series', async (c) => {
      const { config } = await getCachedSiteConfigRow(db, kv);
      const now = new Date(deps.now ? deps.now() : Date.now());
      const page = parsePage(c.req.query());
      if (!page) return fail(c, ERROR_CODES.VALIDATION_ERROR, '分页参数无效', 400);
      const base = and(
        isNull(posts.parentId),
        isNotNull(posts.seriesName),
        eq(posts.isDeleted, false),
        eq(posts.isArchived, false),
        eq(posts.status, 'published'),
        eq(posts.visibility, 'public'),
        sql`(${blocks.isPrivate} IS NULL OR ${blocks.isPrivate} = FALSE)`,
        isNotEffectivelyBannedOrNullSql(now),
        config.siteMode === 'blog' ? and(eq(users.role, 'super_admin'), eq(posts.isAnonymous, false)) : undefined,
      );

      const counts = await db.select({ name: posts.seriesName, count: sql<number>`COUNT(*)::int` })
        .from(posts).leftJoin(users, eq(users.id, posts.authorId)).leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(base).groupBy(posts.seriesName);
      const totals = new Map(counts.map(item => [item.name, item.count]));
      const rows = await db
        .select({
          id: posts.id,
          slug: posts.slug,
          pubTime: publicationCursor,
          title: posts.title,
          seriesName: posts.seriesName,
          publishedAt: posts.publishedAt,
          createdAt: posts.createdAt,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(base, page.cursor
          ? sql`(${publicationTime}, ${posts.id}) > (${page.cursor[0]}::timestamptz, ${page.cursor[1]})`
          : undefined))
        .orderBy(asc(publicationTime), asc(posts.id))
        .limit(page.limit + 1);

      const map = new Map<string, { name: string; count: number; items: Array<Record<string, unknown>> }>();
      for (const r of rows.slice(0, page.limit)) {
        const name = (r.seriesName || '').trim();
        if (!name) continue;
        const entry = map.get(name) ?? { name, count: 0, items: [] };
        entry.count = totals.get(name) ?? 0;
        entry.items.push({
          id: r.id,
          slug: r.slug,
          title: r.title || '无标题',
          createdAt: (r.publishedAt ?? r.createdAt).toISOString(),
        });
        map.set(name, entry);
      }

      return ok(c, { series: [...map.values()], nextCursor: nextPage(rows, page.limit) });
    })

    /* ---------- 独立自定义页面 ---------- */
    .get('/pages', async (c) => {
      const rows = await db
        .select({
          id: customPages.id,
          slug: customPages.slug,
          title: customPages.title,
          summary: customPages.summary,
          showInNav: customPages.showInNav,
          sortOrder: customPages.sortOrder,
          updatedAt: customPages.updatedAt,
        })
        .from(customPages)
        .where(eq(customPages.isPublished, true))
        .orderBy(asc(customPages.sortOrder), asc(customPages.createdAt));
      return ok(c, { pages: rows });
    })

    .get('/pages/:slug', async (c) => {
      const slug = c.req.param('slug').trim().toLowerCase();
      const [page] = await db
        .select()
        .from(customPages)
        .where(and(eq(customPages.slug, slug), eq(customPages.isPublished, true)))
        .limit(1);
      if (!page) return fail(c, ERROR_CODES.NOT_FOUND, '页面不存在', 404);
      return ok(c, { page });
    })

    .get('/admin/pages', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权管理自定义页面', 403);
      }
      const rows = await db
        .select()
        .from(customPages)
        .orderBy(asc(customPages.sortOrder), desc(customPages.updatedAt));
      return ok(c, { pages: rows });
    })

    .post('/admin/pages', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权管理自定义页面', 403);
      }
      const parsed = await parseJsonBody(c, upsertCustomPageSchema);
      if (!parsed.ok) return parsed.response;
      const d = parsed.data;
      const now = new Date(deps.now ? deps.now() : Date.now());

      const [slugOwner] = await db
        .select({ id: customPages.id })
        .from(customPages)
        .where(eq(customPages.slug, d.slug))
        .limit(1);
      if (slugOwner && slugOwner.id !== d.id) {
        return fail(c, ERROR_CODES.CONFLICT, `页面路径 /page/${d.slug} 已被占用`, 409);
      }

      if (d.id) {
        const [updated] = await db
          .update(customPages)
          .set({
            slug: d.slug,
            title: d.title,
            content: d.content,
            summary: d.summary,
            isPublished: d.isPublished,
            showInNav: d.showInNav,
            sortOrder: d.sortOrder,
            updatedAt: now,
          })
          .where(eq(customPages.id, d.id))
          .returning();
        if (!updated) return fail(c, ERROR_CODES.NOT_FOUND, '页面不存在', 404);
        await writeAudit(db, { id: user.id, name: user.name }, 'update_custom_page', 'custom_page', updated.id, { slug: d.slug }, now);
        return ok(c, { page: updated });
      }

      const [created] = await db
        .insert(customPages)
        .values({
          id: randomId('page'),
          slug: d.slug,
          title: d.title,
          content: d.content,
          summary: d.summary,
          isPublished: d.isPublished,
          showInNav: d.showInNav,
          sortOrder: d.sortOrder,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await writeAudit(db, { id: user.id, name: user.name }, 'create_custom_page', 'custom_page', created!.id, { slug: d.slug }, now);
      return ok(c, { page: created });
    })

    .delete('/admin/pages/:id', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权删除自定义页面', 403);
      }
      const id = c.req.param('id');
      await db.delete(customPages).where(eq(customPages.id, id));
      return ok(c, { deleted: true });
    })

    /* ---------- 帖子修订历史与回滚 ---------- */
    .get('/post/revisions', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      const postId = (c.req.query('postId') || '').trim();
      if (!isValidPostId(postId)) return fail(c, ERROR_CODES.INVALID_ID, '无效的帖子 ID', 400);

      const [postRow] = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          isAnonymous: posts.isAnonymous,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          blockId: posts.blockId,
          blockIsPrivate: blocks.isPrivate,
        })
        .from(posts)
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(posts.id, postId), isNull(posts.parentId), eq(posts.isDeleted, false)))
        .limit(1);
      if (!postRow) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在', 404);

      if (postRow.authorId !== user.id) {
        const canSee =
          postRow.status !== 'draft' &&
          postRow.status !== 'scheduled' &&
          (await canUserSeePost(db, postRow, {
            id: user.id,
            permissions: user.permissions,
            role: user.role,
          }));
        if (!canSee) {
          return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在或无权查看', 404);
        }
        if (!hasPerm(user.permissions, PERM.MODERATE_POST)) {
          return fail(c, ERROR_CODES.FORBIDDEN, '无权查看该帖编辑历史', 403);
        }
      }

      const rows = await db
        .select({
          id: postRevisions.id,
          version: postRevisions.version,
          title: postRevisions.title,
          content: postRevisions.content,
          summary: postRevisions.summary,
          editorId: postRevisions.editorId,
          editorName: users.name,
          createdAt: postRevisions.createdAt,
        })
        .from(postRevisions)
        .leftJoin(users, eq(users.id, postRevisions.editorId))
        .where(eq(postRevisions.postId, postId))
        .orderBy(desc(postRevisions.version))
        .limit(50);

      const redactEditor = postRow.isAnonymous && !isSiteOwner(user.role);
      const revisions = redactEditor
        ? rows.map((r) => ({ ...r, editorId: null, editorName: '匿名用户' }))
        : rows;

      return ok(c, { revisions });
    })

    .post('/post/revisions/rollback', async (c) => {
      const user = c.get('user');
      if (!user) return fail(c, ERROR_CODES.UNAUTHORIZED, '请先登录', 401);
      if (!hasPerm(user.permissions, PERM.CREATE_POST)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '当前账号已被禁言，无法回滚帖子内容', 403);
      }

      const nowMs = deps.now ? deps.now() : Date.now();
      const rl = await checkRouteRateLimit(kv, 'rollback_post', user.id, 20, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '操作过于频繁，请稍后再试', 429);
      }

      const parsed = await parseJsonBody(
        c,
        z.object({
          postId: z.string().trim().regex(/^[1-9][0-9]{0,23}$/),
          revisionId: z.string().trim().min(1).max(64),
        }),
      );
      if (!parsed.ok) return parsed.response;
      const { postId, revisionId } = parsed.data;

      const [postRow] = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          mediaIds: posts.mediaIds,
          visibility: posts.visibility,
          status: posts.status,
          reviewReason: posts.reviewReason,
          isAnonymous: posts.isAnonymous,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          updatedAt: posts.updatedAt,
          blockIsPrivate: blocks.isPrivate,
          blockIsAnonymous: blocks.isAnonymous,
        })
        .from(posts)
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(and(eq(posts.id, postId), isNull(posts.parentId), eq(posts.isDeleted, false)))
        .limit(1);
      if (!postRow) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在', 404);
      if (postRow.authorId !== user.id) {
        const canSee = await canUserSeePost(db, postRow, {
          id: user.id,
          permissions: user.permissions,
          role: user.role,
        });
        if (!canSee) return fail(c, ERROR_CODES.NOT_FOUND, '帖子不存在', 404);
        return fail(c, ERROR_CODES.FORBIDDEN, '仅作者可回滚自己的文章版本', 403);
      }
      if (postRow.isArchived) {
        return fail(c, ERROR_CODES.FORBIDDEN, '已归档的帖子不可回滚', 403);
      }
      if (postRow.status === 'rejected') {
        return fail(c, ERROR_CODES.FORBIDDEN, '已拒绝的帖子不可回滚', 403);
      }
      if (postRow.status === 'folded') {
        return fail(c, ERROR_CODES.FORBIDDEN, '已折叠待审的帖子不可回滚', 403);
      }

      const [rev] = await db
        .select()
        .from(postRevisions)
        .where(and(eq(postRevisions.id, revisionId), eq(postRevisions.postId, postId)))
        .limit(1);
      if (!rev) return fail(c, ERROR_CODES.NOT_FOUND, '未找到对应历史版本', 404);

      const rawTitle = sanitizeTextInput(rev.title, { singleLine: true });
      const rawContent = sanitizeTextInput(rev.content);
      if (!rawTitle || !rawContent) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '历史版本标题或正文为空，无法回滚', 400);
      }

      const now = new Date(nowMs);
      const auditActor = postRow.isAnonymous
        ? { id: null, name: '匿名用户' }
        : { id: user.id, name: user.name };

      const [{ config }, rules, userPostCountRows] = await Promise.all([
        getCachedSiteConfigRow(db, kv),
        loadEnabledForbiddenWords(db, kv),
        db
          .select({ c: sql<number>`COUNT(*)::int` })
          .from(posts)
          .where(
            and(
              eq(posts.authorId, user.id),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.status, 'published')
            )
          ),
      ]);

      const modResult = await moderation.moderateContent({
        targetType: 'post',
        title: rawTitle,
        content: rawContent,
        skipDuplicateCheck: true,
        userId: user.id,
        isAnonymous: postRow.isAnonymous,
        userPostCount: Number(userPostCountRows[0]?.c ?? 0),
        hasImages: Array.isArray(postRow.mediaIds) && postRow.mediaIds.length > 0,
        isSensitiveBlock: Boolean(postRow.blockIsAnonymous),
        nightGuardOnlyAnonAndSensitive: true,
        bypassModeHold: hasPerm(user.permissions, PERM.MODERATE_POST),
        mode: config.moderationMode,
        nightGuardWindow: config.nightGuardWindow,
        ownSiteHostname: resolveOwnSiteHostname(env, c.req.url),
        forbiddenWords: rules,
        now,
      });

      if (modResult.decision === 'block') {
        await db.transaction(async (tx) => {
          await tx.insert(moderationLogs).values({
            id: randomId('mod'),
            targetType: 'post',
            targetId: postId,
            stage:
              modResult.internalDetail.stages[modResult.internalDetail.stages.length - 1]?.stage ??
              'local_ac',
            decision: 'block',
            riskTags: modResult.internalDetail.riskTags,
            rawSnapshot: `${rawTitle}\n${rawContent}`.slice(0, 2000),
            detail: modResult.internalDetail as unknown as Record<string, unknown>,
            operatorId: null,
            createdAt: now,
          });
          await writeAudit(
            tx,
            auditActor,
            'block_forbidden_post_rollback',
            'post',
            postId,
            {
              message: '回滚历史版本触发内容安全拦截',
              fromRevisionId: rev.id,
              fromVersion: rev.version,
              reasonSummary: modResult.internalDetail.reasonSummary,
              riskTags: modResult.internalDetail.riskTags,
            },
            now
          );
        });
        if (modResult.shouldAlertAdmin) {
          const alertPromise = moderation.notifyHighRisk({
            result: modResult,
            targetType: 'post',
            targetId: postId,
            adminUrl: resolveAdminUrl(env, '/admin/review'),
          });
          if (hasExecutionCtx(c) || deps.waitUntil) {
            scheduleBackground(c, deps, alertPromise);
          } else {
            await alertPromise.catch((err) => console.error('[webhook]', err));
          }
        }
        return fail(
          c,
          ERROR_CODES.CONTENT_BLOCKED,
          modResult.userMessage || '历史版本内容不符合社区规范，暂无法回滚',
          400,
          modResult.careNotice ? { careNotice: modResult.careNotice } : undefined
        );
      }

      const finalTitle = modResult.sanitizedTitle.trim();
      const finalContent = modResult.sanitizedContent.trim();
      if (!finalTitle || !finalContent) {
        return fail(c, ERROR_CODES.CONTENT_BLOCKED, '历史版本内容不符合社区规范，暂无法回滚', 400);
      }

      let nextStatus: PostStatus = postRow.status;
      let nextReviewReason: string | null = postRow.reviewReason ?? null;
      if (postRow.status === 'pending') {
        nextStatus = 'pending';
        nextReviewReason = modResult.internalDetail.reasonSummary || postRow.reviewReason || '待人工审核';
      } else if (postRow.status === 'draft') {
        nextStatus = 'draft';
        nextReviewReason =
          modResult.postStatus === 'pending'
            ? modResult.internalDetail.reasonSummary || postRow.reviewReason
            : postRow.reviewReason;
      } else if (modResult.postStatus === 'pending') {
        nextStatus = 'pending';
        nextReviewReason = modResult.internalDetail.reasonSummary || '回滚内容触发人工审核';
      } else {
        nextReviewReason = null;
      }

      const shouldUnpin = nextStatus !== 'published';
      const txResult = await db.transaction(async (tx) => {
        const updated = await tx
          .update(posts)
          .set({
            title: finalTitle,
            content: finalContent,
            status: nextStatus,
            reviewReason: nextReviewReason,
            ...(shouldUnpin ? { isPinned: false } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(posts.id, postId),
              eq(posts.authorId, user.id),
              isNull(posts.parentId),
              eq(posts.isDeleted, false),
              eq(posts.isArchived, false),
              eq(posts.status, postRow.status),
              sql`date_trunc('milliseconds', ${posts.updatedAt}) = ${postRow.updatedAt.toISOString()}::timestamptz`
            )
          )
          .returning({ id: posts.id });

        if (updated.length === 0) return null;

        if (shouldUnpin) {
          await tx
            .delete(pinnedItems)
            .where(and(eq(pinnedItems.targetType, 'post'), eq(pinnedItems.targetId, postId)));
        }
        if (nextStatus !== postRow.status) {
          await refreshPostTagCounts(tx, postId, undefined, now);
        }

        const nextVer = await savePostRevision(tx, {
          postId,
          editorId: user.id,
          title: finalTitle,
          content: finalContent,
          summary: `回滚到 v${rev.version}`,
          now,
        });

        await tx.insert(moderationLogs).values({
          id: randomId('mod'),
          targetType: 'post',
          targetId: postId,
          stage:
            modResult.internalDetail.stages[modResult.internalDetail.stages.length - 1]?.stage ??
            'local_ac',
          decision: modResult.decision,
          riskTags: modResult.internalDetail.riskTags,
          rawSnapshot: nextStatus === 'pending' ? `${rawTitle}\n${rawContent}`.slice(0, 2000) : null,
          detail: modResult.internalDetail as unknown as Record<string, unknown>,
          operatorId: null,
          createdAt: now,
        });

        await writeAudit(
          tx,
          auditActor,
          'rollback_post_revision',
          'post',
          postId,
          {
            message: `回滚帖子《${finalTitle.slice(0, 24)}》至历史版本 v${rev.version}`,
            fromRevisionId: rev.id,
            fromVersion: rev.version,
            toVersion: nextVer,
            status: nextStatus,
          },
          now
        );

        return nextVer;
      });

      if (txResult === null) {
        return fail(c, ERROR_CODES.CONFLICT, '帖子状态已变更，请刷新后重试', 409);
      }

      if (modResult.shouldAlertAdmin) {
        const alertPromise = moderation.notifyHighRisk({
          result: modResult,
          targetType: 'post',
          targetId: postId,
          adminUrl: resolveAdminUrl(env, '/admin/review'),
        });
        if (hasExecutionCtx(c) || deps.waitUntil) {
          scheduleBackground(c, deps, alertPromise);
        } else {
          await alertPromise.catch((err) => console.error('[webhook]', err));
        }
      }
      if (nextStatus !== postRow.status) {
        await invalidateBlocksCache(kv);
      }

      return ok(c, {
        rolledBack: true,
        version: txResult,
        title: finalTitle,
        content: finalContent,
        status: nextStatus,
        needsReview: nextStatus === 'pending',
        sanitized: modResult.decision === 'replace',
      });
    })

    /* ---------- 外链预览卡片解析（SSRF 隔离 + DNS 校验 + 64 KiB 流式上限 + KV 缓存） ---------- */
    .get('/link-preview', async (c) => {
      const rawUrl = (c.req.query('url') || '').trim();
      if (!rawUrl || rawUrl.length > 2048 || !isSafeExternalUrl(rawUrl, true)) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '仅支持安全的公网 http(s) 链接', 400);
      }

      const user = c.get('user');
      const clientIp = c.get('clientIp') || 'unknown';
      const nowMs = deps.now ? deps.now() : Date.now();
      const rlKey = user ? `u:${user.id}` : `ip:${clientIp}`;
      const rlLimit = user ? 30 : 20;
      const rl = await checkRouteRateLimit(kv, 'link_preview', rlKey, rlLimit, 60_000, nowMs);
      if (!rl.allowed) {
        c.header('Retry-After', String(rl.retryAfterSec));
        return fail(c, ERROR_CODES.RATE_LIMITED, '请求过于频繁', 429);
      }

      const cacheKey = `linkpreview:${rawUrl}`;
      const cached = await kv.get(cacheKey);
      if (cached) {
        try {
          return ok(c, JSON.parse(cached));
        } catch {
          /* ignore */
        }
      }

      const urlCheck = await resolveAndValidateExternalUrl(rawUrl, {
        allowHttp: true,
        lookupFn: deps.dnsLookup,
        skipDnsLookup: Boolean(deps.fetchFn && !deps.dnsLookup),
      });
      if (!urlCheck.ok) {
        return fail(c, ERROR_CODES.VALIDATION_ERROR, '仅支持安全的公网 http(s) 链接', 400);
      }

      const parsedUrl = urlCheck.url;
      const fetchFn = deps.fetchFn ?? fetch;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      try {
        const res = await fetchFn(parsedUrl.toString(), {
          headers: { 'User-Agent': 'CardienLinkPreview/1.0', Accept: 'text/html' },
          signal: controller.signal,
          redirect: 'error',
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return fail(c, ERROR_CODES.NOT_FOUND, '无法获取目标链接预览', 404);
        }
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (!ct.includes('text/html') && !ct.includes('application/xhtml')) {
          await res.body?.cancel().catch(() => {});
          return ok(c, { url: rawUrl, hostname: parsedUrl.hostname, title: parsedUrl.hostname, description: '', image: '' });
        }
        const html = await readLimitedUtf8(res, LINK_PREVIEW_MAX_BYTES);
        const titleMatch = /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html);
        const title =
          extractMetaTag(html, 'property', 'og:title') ||
          (titleMatch ? decodeBasicEntities(titleMatch[1]!.trim()) : '') ||
          parsedUrl.hostname;
        const description =
          extractMetaTag(html, 'property', 'og:description') ||
          extractMetaTag(html, 'name', 'description');
        const rawImage = extractMetaTag(html, 'property', 'og:image');
        const image = rawImage && isSafeExternalUrl(rawImage, true) ? rawImage : '';
        const payload = {
          url: rawUrl,
          hostname: parsedUrl.hostname,
          title: title.slice(0, 120),
          description: description.slice(0, 240),
          image,
        };
        await kv.put(cacheKey, JSON.stringify(payload), { expirationTtl: 3600 });
        return ok(c, payload);
      } catch {
        return ok(c, { url: rawUrl, hostname: parsedUrl.hostname, title: parsedUrl.hostname, description: '', image: '' });
      } finally {
        clearTimeout(timer);
      }
    })

    /* ---------- 运行时动态扩展（Webhooks & 声明式 Widgets） ---------- */
    .get('/extensions/widgets', async (c) => {
      const rows = await db
        .select({
          id: runtimeExtensions.id,
          name: runtimeExtensions.name,
          configJson: runtimeExtensions.configJson,
        })
        .from(runtimeExtensions)
        .where(and(eq(runtimeExtensions.kind, 'widget'), eq(runtimeExtensions.enabled, true)))
        .orderBy(asc(runtimeExtensions.createdAt));

      const widgets = rows.map((r) => {
        const cfg = (r.configJson ?? {}) as Record<string, unknown>;
        return {
          id: r.id,
          name: r.name,
          slot: typeof cfg.slot === 'string' ? cfg.slot : 'sidebar',
          title: typeof cfg.title === 'string' ? cfg.title : r.name,
          content: typeof cfg.content === 'string' ? cfg.content : '',
        };
      });
      return ok(c, { widgets });
    })

    .get('/admin/extensions', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权管理运行时扩展', 403);
      }
      const rows = await db
        .select()
        .from(runtimeExtensions)
        .orderBy(asc(runtimeExtensions.kind), desc(runtimeExtensions.updatedAt));
      return ok(c, { extensions: rows });
    })

    .post('/admin/extensions', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权管理运行时扩展', 403);
      }
      const parsed = await parseJsonBody(c, upsertRuntimeExtensionSchema);
      if (!parsed.ok) return parsed.response;
      const d = parsed.data;
      if (d.kind === 'webhook') {
        const url = typeof d.config.url === 'string' ? d.config.url.trim() : '';
        const urlCheck = url
          ? await resolveAndValidateExternalUrl(url, {
              allowHttp: true,
              lookupFn: deps.dnsLookup,
              skipDnsLookup: Boolean(deps.fetchFn && !deps.dnsLookup),
            })
          : { ok: false as const, reason: 'empty' };
        if (!urlCheck.ok) {
          return fail(c, ERROR_CODES.VALIDATION_ERROR, 'Webhook URL 须为合法公网 http(s) 地址', 400);
        }
      }
      const now = new Date(deps.now ? deps.now() : Date.now());
      if (d.id) {
        const [updated] = await db
          .update(runtimeExtensions)
          .set({
            name: d.name,
            kind: d.kind,
            enabled: d.enabled,
            configJson: d.config,
            updatedAt: now,
          })
          .where(eq(runtimeExtensions.id, d.id))
          .returning();
        if (!updated) return fail(c, ERROR_CODES.NOT_FOUND, '扩展不存在', 404);
        return ok(c, { extension: updated });
      }
      const [created] = await db
        .insert(runtimeExtensions)
        .values({
          id: randomId('ext'),
          name: d.name,
          kind: d.kind,
          enabled: d.enabled,
          configJson: d.config,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return ok(c, { extension: created });
    })

    .delete('/admin/extensions/:id', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权删除运行时扩展', 403);
      }
      await db.delete(runtimeExtensions).where(eq(runtimeExtensions.id, c.req.param('id')));
      return ok(c, { deleted: true });
    })

    .post('/admin/extensions/:id/test', async (c) => {
      const user = c.get('user');
      if (!user || !canAdminCap(user.permissions, 'manageConfig', user.role)) {
        return fail(c, ERROR_CODES.FORBIDDEN, '无权测试扩展', 403);
      }
      const id = c.req.param('id');
      const [ext] = await db
        .select()
        .from(runtimeExtensions)
        .where(eq(runtimeExtensions.id, id))
        .limit(1);
      if (!ext || ext.kind !== 'webhook') {
        return fail(c, ERROR_CODES.NOT_FOUND, 'Webhook 扩展不存在', 404);
      }
      await deliverWebhookToExtension(
        db,
        ext,
        'post.published',
        { test: true, extensionId: ext.id, triggeredBy: user.username },
        { fetchFn: deps.fetchFn, lookupFn: deps.dnsLookup, ignoreEventFilter: true },
      );
      const [refreshed] = await db.select().from(runtimeExtensions).where(eq(runtimeExtensions.id, id)).limit(1);
      return ok(c, { extension: refreshed });
    });
}
