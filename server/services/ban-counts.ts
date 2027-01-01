import { and, asc, eq, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client';
import { posts, postTags, users } from '../db/schema';
import { isNotEffectivelyBannedSql } from '../routes/ban-filter';
import { hasLiveRootCommentSql, invalidateBlocksCache } from '../routes/context';
import { refreshTagCounts } from './blog-helpers';
import type { KvStore } from './cache-kv';

// Run after committing the user changes. Comment creation locks the parent before
// awarding EXP, so taking parent locks while holding a user lock can deadlock.
export async function refreshAuthorCounts(db: DbClient, authorIds: string[], now: Date, kv?: KvStore) {
  if (!authorIds.length) return;
  await invalidateBlocksCache(kv);
  await db.transaction(async tx => {
    const affected = tx.select({ id: posts.parentId }).from(posts).where(and(
      inArray(posts.authorId, authorIds), isNotNull(posts.parentId), eq(posts.isDeleted, false),
    ));
    const parents = await tx.select({ id: posts.id }).from(posts)
      .where(and(inArray(posts.id, affected), eq(posts.isDeleted, false), isNull(posts.parentId)))
      .orderBy(asc(posts.id)).for('no key update');
    for (let i = 0; i < parents.length; i += 500) {
      const ids = parents.slice(i, i + 500).map(row => row.id);
      // A hidden root hides even replies written by other users.
      await tx.execute(sql`UPDATE posts AS parent SET comment_count = (
        SELECT count(*)::int FROM posts INNER JOIN users ON users.id = posts.author_id
        WHERE posts.parent_id = parent.id AND posts.status = 'published'
          AND NOT posts.is_archived AND NOT posts.is_deleted
          AND ${isNotEffectivelyBannedSql(now)} AND ${hasLiveRootCommentSql(posts.parentId, now)}
      ) WHERE ${inArray(sql`parent.id`, ids)}`);
    }

    const links = await tx.selectDistinct({ id: postTags.tagId }).from(postTags)
      .innerJoin(posts, eq(posts.id, postTags.postId)).where(inArray(posts.authorId, authorIds));
    await refreshTagCounts(tx, links.map(row => row.id), now);
  });
}

export async function clearExpiredBans(db: DbClient, now: Date, kv?: KvStore, userId?: string) {
  const expired = and(eq(users.isBanned, true), lte(users.bannedUntil, now));
  const batch = db.select({ id: users.id }).from(users).where(expired)
    .orderBy(asc(users.bannedUntil), asc(users.id)).limit(50);
  const cleared = await db.update(users).set({ isBanned: false, bannedUntil: null, updatedAt: now })
    .where(and(expired, userId ? eq(users.id, userId) : inArray(users.id, batch)))
    .returning({ id: users.id });
  await refreshAuthorCounts(db, cleared.map(row => row.id), now, kv);
}
