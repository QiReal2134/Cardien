/* ==========================================================================
   Blog Helpers · Tags Sync, Post Revisions & Scheduled Post Publisher
   ========================================================================== */

import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { MAX_TAGS_PER_POST } from '../../shared/constants';
import type { DbClient, DbExecutor } from '../db/client';
import { invalidateBlocksCache } from '../routes/context';
import { deliverPublication, recordFirstPublication, type PublicationOptions } from './publication';
import {
  blocks,
  mediaAssets,
  postRevisions,
  posts,
  postTags,
  tags,
  users,
} from '../db/schema';
import { isNotEffectivelyBannedSql } from '../routes/ban-filter';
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
  return clean.slice(0, 48) || 'tag-' + tagSuffix(raw);
}

function tagSuffix(name: string) {
  return createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 10);
}

// A slug is a URL component, not the identity of the label. A concurrent
// insert may win either candidate, so check its name before reusing it.
export async function resolvePostTag(tx: DbExecutor, name: string) {
  const [existing] = await tx.select().from(tags)
    .where(sql`LOWER(${tags.name}) = LOWER(${name})`).limit(1);
  if (existing) return existing;
  const base = slugifyTag(name);
  const suffix = tagSuffix(name);
  for (let attempt = 0; ; attempt++) {
    const tail = attempt === 0 ? '' : '-' + suffix + (attempt > 1 ? '-' + attempt : '');
    const slug = base.slice(0, 48 - tail.length) + tail;
    const [created] = await tx.insert(tags).values({ id: randomId('tag'), name, slug })
      .onConflictDoNothing({ target: tags.slug }).returning();
    if (created) return created;
    const [winner] = await tx.select().from(tags).where(eq(tags.slug, slug)).limit(1);
    if (winner?.name.toLowerCase() === name.toLowerCase()) return winner;
  }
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
    const { id, slug, name: label, color } = await resolvePostTag(tx, name);
    await tx.insert(postTags).values({ postId, tagId: id }).onConflictDoNothing();
    affectedTagIds.add(id);
    resolvedTags.push({ id, slug, name: label, color });
  }

  await refreshPostTagCounts(tx, postId, [...affectedTagIds]);
  return resolvedTags;
}

export async function refreshPostTagCounts(
  tx: DbExecutor,
  postId: string,
  affectedIds?: string[],
  now: Date = new Date(),
) {
  const ids = affectedIds ?? (await tx.select({ id: postTags.tagId }).from(postTags)
    .where(eq(postTags.postId, postId))).map(t => t.id);
  await refreshTagCounts(tx, ids, now);
}

export async function refreshTagCounts(tx: DbExecutor, affected: string[], now: Date = new Date()) {
  // A board may have many tags. Keep SQL parameters bounded and take locks in
  // the same order across batches, including when two boards share tags.
  const unique = [...new Set(affected)].sort();
  for (let start = 0; start < unique.length; start += 500) {
    const ids = unique.slice(start, start + 500);
    // FK inserts already hold KEY SHARE. Serialize recounts without upgrading
    // those locks to exclusive key locks across simultaneous post creations.
    await tx.select({ id: tags.id }).from(tags).where(inArray(tags.id, ids)).orderBy(asc(tags.id)).for('no key update');
    const counts = await tx
      .select({
        tagId: postTags.tagId,
        cnt: sql<number>`COUNT(*)::int`,
      })
      .from(postTags)
      .innerJoin(posts, eq(posts.id, postTags.postId))
      .innerJoin(users, eq(users.id, posts.authorId))
      .leftJoin(blocks, eq(blocks.id, posts.blockId))
      .where(
        and(
          inArray(postTags.tagId, ids),
          isNull(posts.parentId),
          eq(posts.isDeleted, false),
          eq(posts.isArchived, false),
          eq(posts.status, 'published'),
          eq(posts.visibility, 'public'),
          or(isNull(posts.blockId), eq(blocks.isPrivate, false)),
          isNotEffectivelyBannedSql(now),
        ),
      )
      .groupBy(postTags.tagId);
    const countMap = new Map(counts.map(r => [r.tagId, r.cnt]));
    const values = ids.map(id => sql`(${id}::varchar, ${countMap.get(id) ?? 0}::integer)`);
    await tx.execute(sql`UPDATE tags AS t SET post_count = v.n
      FROM (VALUES ${sql.join(values, sql`, `)}) AS v(id, n)
      WHERE t.id = v.id AND t.post_count IS DISTINCT FROM v.n`);
  }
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

export async function publishDueScheduledPosts(db: DbClient, opts: PublicationOptions & { deferDelivery?: boolean } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  const due = and(
    isNull(posts.parentId), eq(posts.isDeleted, false), eq(posts.isArchived, false),
    eq(posts.status, 'scheduled'), lte(posts.scheduledAt, now),
  );
  const batch = await db.select({ id: posts.id }).from(posts).where(due)
    .orderBy(asc(posts.scheduledAt), asc(posts.id)).limit(20);
  let count = 0;
  for (const { id } of batch) {
    const published = await db.transaction(async tx => {
      const [live] = await tx.select({ mediaIds: posts.mediaIds }).from(posts)
        .where(and(eq(posts.id, id), due)).for('update', { skipLocked: true });
      if (!live) return false;
      if (live.mediaIds.length) {
        const approved = await tx.select({ id: mediaAssets.id }).from(mediaAssets)
          .where(and(inArray(mediaAssets.id, live.mediaIds), eq(mediaAssets.status, 'approved'))).for('share');
        if (approved.length !== live.mediaIds.length) {
          await tx.update(posts).set({ status: 'pending', reviewReason: '附件待审核', updatedAt: now })
            .where(eq(posts.id, id));
          return false;
        }
      }
      const [row] = await tx.update(posts)
        .set({ status: 'published', scheduledAt: null, updatedAt: now })
        .where(and(eq(posts.id, id), due)).returning({ id: posts.id });
      if (!row) return false;
      await refreshPostTagCounts(tx, row.id, undefined, now);
      await recordFirstPublication(tx, row.id, now);
      return true;
    });
    if (published) {
      count++;
      if (!opts.deferDelivery) await deliverPublication(db, id, opts);
    }
  }
  if (count) await invalidateBlocksCache(opts.kv);
  return count;
}

export async function getPublicationBacklog(db: DbClient, now = new Date()) {
  const [pending] = await db.select({
    count: sql<number>`count(*)::int`,
    oldest: sql<number>`coalesce(extract(epoch from min(${posts.scheduledAt})), 0)::float8`,
  }).from(posts).where(and(
    eq(posts.status, 'scheduled'), isNull(posts.parentId), eq(posts.isDeleted, false),
    eq(posts.isArchived, false), lte(posts.scheduledAt, now),
  ));
  return { count: pending?.count ?? 0, oldestDelayMs: pending?.oldest ? now.getTime() - pending.oldest * 1000 : 0 };
}
