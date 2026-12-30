import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { blocks, posts } from '../schema';
import { isNotEffectivelyBannedSql } from '../../routes/ban-filter';

export const publicationTime = sql`COALESCE(${posts.publishedAt}, ${posts.createdAt})`;

// Guest-facing content and outbound notifications must use the same predicate.
export function publicPostCondition(now: Date) {
  return and(
    isNull(posts.parentId), eq(posts.isDeleted, false), eq(posts.isArchived, false),
    eq(posts.status, 'published'), eq(posts.visibility, 'public'),
    or(isNull(posts.blockId), eq(blocks.isPrivate, false)),
    isNotEffectivelyBannedSql(now),
  )!;
}
