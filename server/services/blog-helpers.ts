/* ==========================================================================
   Blog Helpers · Tags Sync, Post Revisions & Scheduled Post Publisher
   ========================================================================== */

import { and, desc, eq, inArray, isNull, lte, sql } from 'drizzle-orm';
import { MAX_TAGS_PER_POST, type SiteConfig } from '../../shared/constants';
import { extractPlainExcerpt } from '../../shared/excerpt';
import { isPluginEnabled } from '../../shared/plugins';
import { POST_EXP_REWARD } from '../../shared/levels';
import type { DbClient, DbExecutor } from '../db/client';
import { bumpUserExp } from '../db/queries/exp';
import { getCachedSiteConfigRow } from '../db/queries/config';
import {
  postRevisions,
  posts,
  postTags,
  tags,
} from '../db/schema';
import type { KvStore } from './cache-kv';
import { dispatchRuntimeWebhooks, notifyNewsletterSubscribers } from './extensions';
import type { MailSender } from './mailer';
import { randomId } from './password';

export function slugifyTag(raw: string): string {
  const clean = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s/\\]+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return clean.slice(0, 48) || `tag-${randomId('').slice(0, 6)}`;
}

export async function syncPostTags(
  tx: DbExecutor,
  postId: string,
  rawTagNames: readonly string[],
): Promise<Array<{ id: string; slug: string; name: string; color: string }>> {
  const uniqueNames = [
    ...new Map(
      rawTagNames
        .map((s) => String(s || '').trim())
        .filter(Boolean)
        .map((s) => [s.toLowerCase(), s]),
    ).values(),
  ].slice(0, MAX_TAGS_PER_POST);

  const oldLinks = await tx
    .select({ tagId: postTags.tagId })
    .from(postTags)
    .where(eq(postTags.postId, postId));
  const affectedTagIds = new Set(oldLinks.map((r) => r.tagId));

  await tx.delete(postTags).where(eq(postTags.postId, postId));

  const resolvedTags: Array<{ id: string; slug: string; name: string; color: string }> = [];
  for (const name of uniqueNames) {
    const baseSlug = slugifyTag(name);
    let [tag] = await tx
      .select({ id: tags.id, slug: tags.slug, name: tags.name, color: tags.color })
      .from(tags)
      .where(eq(tags.slug, baseSlug))
      .limit(1);

    if (!tag) {
      const [byName] = await tx
        .select({ id: tags.id, slug: tags.slug, name: tags.name, color: tags.color })
        .from(tags)
        .where(sql`LOWER(${tags.name}) = LOWER(${name})`)
        .limit(1);
      tag = byName;
    }

    if (!tag) {
      const tid = randomId('tag');
      const [created] = await tx
        .insert(tags)
        .values({
          id: tid,
          slug: baseSlug,
          name: name.slice(0, 64),
          description: '',
          color: '#376bb3',
          postCount: 0,
        })
        .onConflictDoNothing()
        .returning({ id: tags.id, slug: tags.slug, name: tags.name, color: tags.color });

      if (created) {
        tag = created;
      } else {
        const [retried] = await tx
          .select({ id: tags.id, slug: tags.slug, name: tags.name, color: tags.color })
          .from(tags)
          .where(eq(tags.slug, baseSlug))
          .limit(1);
        tag = retried;
      }
    }

    if (tag) {
      await tx.insert(postTags).values({ postId, tagId: tag.id }).onConflictDoNothing();
      affectedTagIds.add(tag.id);
      resolvedTags.push(tag);
    }
  }

  if (affectedTagIds.size > 0) {
    const ids = [...affectedTagIds];
    const counts = await tx
      .select({
        tagId: postTags.tagId,
        cnt: sql<number>`COUNT(*)::int`,
      })
      .from(postTags)
      .innerJoin(posts, eq(posts.id, postTags.postId))
      .where(
        and(
          inArray(postTags.tagId, ids),
          isNull(posts.parentId),
          eq(posts.isDeleted, false),
          eq(posts.isArchived, false),
          eq(posts.status, 'published'),
          eq(posts.visibility, 'public'),
        ),
      )
      .groupBy(postTags.tagId);
    const countMap = new Map(counts.map((r) => [r.tagId, Number(r.cnt ?? 0)]));
    for (const tid of ids) {
      await tx.update(tags).set({ postCount: countMap.get(tid) ?? 0 }).where(eq(tags.id, tid));
    }
  }

  return resolvedTags;
}

export async function loadPostTagsMap(
  db: DbExecutor,
  postIds: readonly string[],
): Promise<Map<string, Array<{ id: string; slug: string; name: string; color: string }>>> {
  const map = new Map<string, Array<{ id: string; slug: string; name: string; color: string }>>();
  const unique = [...new Set(postIds.filter(Boolean))];
  if (unique.length === 0) return map;

  const rows = await db
    .select({
      postId: postTags.postId,
      id: tags.id,
      slug: tags.slug,
      name: tags.name,
      color: tags.color,
    })
    .from(postTags)
    .innerJoin(tags, eq(tags.id, postTags.tagId))
    .where(inArray(postTags.postId, unique));

  for (const r of rows) {
    const list = map.get(r.postId) ?? [];
    list.push({ id: r.id, slug: r.slug, name: r.name, color: r.color });
    map.set(r.postId, list);
  }
  return map;
}

export async function savePostRevision(
  tx: DbExecutor,
  input: {
    postId: string;
    editorId: string | null;
    title: string;
    content: string;
    summary?: string;
    now?: Date;
  },
): Promise<number> {
  const [latest] = await tx
    .select({ version: postRevisions.version })
    .from(postRevisions)
    .where(eq(postRevisions.postId, input.postId))
    .orderBy(desc(postRevisions.version))
    .limit(1);

  const nextVersion = Number(latest?.version ?? 0) + 1;
  await tx.insert(postRevisions).values({
    id: randomId('rev'),
    postId: input.postId,
    editorId: input.editorId,
    version: nextVersion,
    title: input.title.slice(0, 255),
    content: input.content,
    summary: (input.summary || '').slice(0, 240),
    createdAt: input.now ?? new Date(),
  });
  return nextVersion;
}

export async function publishDueScheduledPosts(
  db: DbClient,
  opts: {
    kv?: KvStore | null;
    mailSender?: MailSender;
    siteOrigin?: string;
    fetchFn?: typeof fetch;
    now?: Date;
  } = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const dueRows = await db
    .select({
      id: posts.id,
      slug: posts.slug,
      authorId: posts.authorId,
      title: posts.title,
      content: posts.content,
      visibility: posts.visibility,
      isAnonymous: posts.isAnonymous,
    })
    .from(posts)
    .where(
      and(
        isNull(posts.parentId),
        eq(posts.isDeleted, false),
        eq(posts.status, 'scheduled'),
        lte(posts.scheduledAt, now),
      ),
    )
    .limit(20);

  if (dueRows.length === 0) return 0;

  let publishedCount = 0;
  const { config }: { config: SiteConfig } = await getCachedSiteConfigRow(db, opts.kv);

  for (const row of dueRows) {
    const updated = await db.transaction(async (tx) => {
      const res = await tx
        .update(posts)
        .set({
          status: 'published',
          publishedAt: now,
          updatedAt: now,
        })
        .where(and(eq(posts.id, row.id), eq(posts.status, 'scheduled')))
        .returning({ id: posts.id });

      if (res.length === 0) return false;

      await bumpUserExp(tx, row.authorId, POST_EXP_REWARD, {
        now,
        levelsEnabled: isPluginEnabled(config, 'levels'),
      });
      return true;
    });

    if (updated) {
      publishedCount += 1;
      const postPath = `/post/${row.slug || row.id}`;
      const postUrl = opts.siteOrigin ? `${opts.siteOrigin.replace(/\/+$/, '')}${postPath}` : postPath;
      if (row.visibility === 'public') {
        void dispatchRuntimeWebhooks(
          db,
          'post.published',
          { postId: row.id, slug: row.slug, title: row.title, url: postUrl },
          { fetchFn: opts.fetchFn },
        ).catch(() => {});
        void notifyNewsletterSubscribers(db, opts.mailSender, {
          siteName: config.siteName,
          siteOrigin: opts.siteOrigin || '',
          postTitle: row.title,
          postUrl,
          excerpt: extractPlainExcerpt(row.content, 180),
        }).catch(() => {});
      }
    }
  }

  return publishedCount;
}
