/* ==========================================================================
   DB Queries · Cursor-Paginated Recommend Feed (Drizzle + PostgreSQL)
   Formula:
     score = like * w_like + comment * w_comment + follow * w_follow
           + block * w_block + time_decay * w_time + stableHashUnit(id) * w_random
           + typeBonus
   ========================================================================== */

import { and, desc, eq, inArray, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { BLOCK_PERM, canManageAllBlocks, isSiteOwner } from '@shared/permissions';
import type { DbExecutor } from '../client.js';
import type { KvStore } from '../../services/cache-kv.js';
import {
  blockMembers,
  blocks,
  bookmarks,
  follows,
  postLikes,
  postVisibilityAllow,
  posts,
  users,
} from '../schema.js';
import { getCachedSiteConfigRow } from './config.js';
import { loadCustomTitlesForUsers } from './custom-titles.js';
import {
  canUserSeePost,
  chunkIds,
  listActivePinned,
  loadViewableBlockIds,
  preloadUserPollVotes,
  preloadVisibilityContext,
  serializePostItem,
  type AuthUserContext,
  type PinnedFeedItem,
  type SerializedPostItem,
} from './pinned.js';

const FETCH_LIMIT = 300;
const CURSOR_WINDOW_MS = 3_600_000;

export interface RecommendOptions {
  cursor?: string | null;
  limit?: number | string | null;
  blockSlug?: string | null;
  includePinned?: boolean;
  kv?: KvStore | null;
}

export interface RecommendResult {
  pinned: PinnedFeedItem[];
  items: SerializedPostItem[];
  nextCursor: string | null;
}

/**
 * Deterministic FNV-1a hash mapped to [0, 1) so cursor pagination scores never drift.
 */
export function stableHashUnit(id: string): number {
  const s = String(id || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

interface ParsedCursor {
  pinned: boolean | null;
  nowMs: number | null;
  score: number | null;
  id: string | null;
}

function parseRecommendCursor(rawCursor: string | null | undefined, isBlockFiltered: boolean): ParsedCursor {
  const empty: ParsedCursor = { pinned: null, nowMs: null, score: null, id: null };
  if (!rawCursor || typeof rawCursor !== 'string' || !rawCursor.includes(':')) {
    return empty;
  }

  const parts = rawCursor.split(':');
  if (isBlockFiltered && parts.length >= 4 && (parts[0] === '0' || parts[0] === '1') && /^\d{12,}$/.test(parts[1])) {
    const ts = Number(parts[1]);
    const sc = Number(parts[2]);
    const cid = parts.slice(3).join(':');
    if (Number.isFinite(ts) && Number.isFinite(sc) && cid) {
      return { pinned: parts[0] === '1', nowMs: ts, score: sc, id: cid };
    }
  } else if (isBlockFiltered && parts.length >= 3 && (parts[0] === '0' || parts[0] === '1')) {
    const sc = Number(parts[1]);
    const cid = parts.slice(2).join(':');
    if (Number.isFinite(sc) && cid) {
      return { pinned: parts[0] === '1', nowMs: null, score: sc, id: cid };
    }
  } else if (!isBlockFiltered && parts.length >= 3 && /^\d{12,}$/.test(parts[0])) {
    const ts = Number(parts[0]);
    const sc = Number(parts[1]);
    const cid = parts.slice(2).join(':');
    if (Number.isFinite(ts) && Number.isFinite(sc) && cid) {
      return { pinned: null, nowMs: ts, score: sc, id: cid };
    }
  } else {
    const idx = rawCursor.indexOf(':');
    const sc = Number(rawCursor.slice(0, idx));
    const cid = rawCursor.slice(idx + 1);
    if (Number.isFinite(sc) && cid) {
      return { pinned: null, nowMs: null, score: sc, id: cid };
    }
  }

  return empty;
}

export async function listRecommendations(
  db: DbExecutor,
  user: AuthUserContext | null | undefined,
  opts: RecommendOptions = {},
): Promise<RecommendResult> {
  const { config } = await getCachedSiteConfigRow(db, opts.kv);
  const w = config.recommendWeights;
  const bonus = config.recommendTypeBonus;
  const includePinned = opts.includePinned !== false;

  const hasLimit = opts.limit !== undefined && opts.limit !== null && String(opts.limit).trim() !== '';
  const rawLimit = hasLimit ? Number(opts.limit) : Number.NaN;
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : Math.max(1, Math.min(50, Number(config.perPage) || 20));

  const blockFilter = String(opts.blockSlug ?? '').trim();
  const isBlockFiltered = Boolean(blockFilter && blockFilter !== 'all');
  const revealAnonymousAuthor = Boolean(user && isSiteOwner(user.role));

  const cursor = parseRecommendCursor(opts.cursor, isBlockFiltered);
  const currentMs = Date.now();
  /* 按 30 秒时间槽对齐推荐分基准时间，确保无变更时 ETag 稳定命中 304 Not Modified */
  const bucketedNowMs = Math.floor(currentMs / 30_000) * 30_000;
  const nowMs =
    cursor.nowMs !== null && cursor.nowMs >= currentMs - CURSOR_WINDOW_MS && cursor.nowMs <= currentMs + 60_000
      ? cursor.nowMs
      : bucketedNowMs;

  /* 1. Candidate pool query using PostgreSQL native BIGINT & EXISTS subqueries */
  const conditions: SQL[] = [
    isNull(posts.parentId),
    eq(posts.isDeleted, false),
    eq(posts.isArchived, false),
    eq(posts.status, 'published'),
    or(isNull(users.isBanned), eq(users.isBanned, false))!,
  ];

  if (!user) {
    conditions.push(eq(posts.visibility, 'public'));
    conditions.push(or(isNull(blocks.isPrivate), eq(blocks.isPrivate, false))!);
  } else {
    conditions.push(
      or(
        eq(posts.visibility, 'public'),
        eq(posts.authorId, user.id),
        and(
          eq(posts.visibility, 'selected'),
          sql`EXISTS (
            SELECT 1 FROM ${postVisibilityAllow} pva
            WHERE pva.post_id = ${posts.id} AND pva.user_id = ${user.id}
          )`,
        ),
      )!,
    );

    if (!canManageAllBlocks(user.permissions, user.role)) {
      const viewBit = Number(BLOCK_PERM.VIEW);
      conditions.push(
        or(
          isNull(blocks.isPrivate),
          eq(blocks.isPrivate, false),
          sql`EXISTS (
            SELECT 1 FROM ${blockMembers} bm
            WHERE bm.block_id = ${blocks.id}
              AND bm.user_id = ${user.id}
              AND (bm.permissions & CAST(${viewBit} AS BIGINT)) = CAST(${viewBit} AS BIGINT)
          )`,
        )!,
      );
    }
  }

  if (isBlockFiltered) {
    conditions.push(eq(blocks.slug, blockFilter));
  }

  const candidateQuery = db
    .select({
      id: posts.id,
      authorId: posts.authorId,
      blockId: posts.blockId,
      parentId: posts.parentId,
      title: posts.title,
      content: sql<string>`SUBSTRING(${posts.content} FROM 1 FOR 601)`,
      mediaIds: posts.mediaIds,
      pollJson: posts.pollJson,
      isAnonymous: posts.isAnonymous,
      visibility: posts.visibility,
      isPinned: posts.isPinned,
      status: posts.status,
      reviewReason: posts.reviewReason,
      likeCount: posts.likeCount,
      commentCount: posts.commentCount,
      viewCount: posts.viewCount,
      reportCount: posts.reportCount,
      isDeleted: posts.isDeleted,
      isArchived: posts.isArchived,
      createdAt: posts.createdAt,
      updatedAt: posts.updatedAt,
      authorName: users.name,
      authorColor: users.nameColor,
      authorAvatarUrl: users.avatarUrl,
      authorBadge: users.badge,
      authorLevel: users.level,
      authorRole: users.role,
      authorSpecialTitle: users.specialTitle,
      authorIsBanned: users.isBanned,
      blockName: blocks.name,
      blockSlug: blocks.slug,
      blockIsPrivate: blocks.isPrivate,
    })
    .from(posts)
    .leftJoin(users, eq(users.id, posts.authorId))
    .leftJoin(blocks, eq(blocks.id, posts.blockId))
    .where(and(...conditions))
    .orderBy(...(isBlockFiltered ? [desc(posts.isPinned), desc(posts.createdAt)] : [desc(posts.createdAt)]))
    .limit(FETCH_LIMIT);

  const [postRows, myBlockSet] = await Promise.all([
    candidateQuery,
    user ? loadViewableBlockIds(db, user.id) : Promise.resolve(new Set<string>()),
  ]);

  /* 2. Pinned items on home page 1 (when requested); on page 2+ only collect pinned IDs to exclude */
  let pinned: PinnedFeedItem[] = [];
  const excludeRefs = new Set<string>();

  if (!isBlockFiltered && includePinned) {
    if (cursor.score === null) {
      pinned = await listActivePinned(db, user, myBlockSet, {
        excerptLimit: 600,
        revealAnonymousAuthor,
      });
      for (const p of pinned) {
        excludeRefs.add(`${p.targetType}:${p.targetId}`);
      }
    } else {
      const pinnedRows = await db
        .select({
          id: posts.id,
          authorId: posts.authorId,
          blockId: posts.blockId,
          visibility: posts.visibility,
          status: posts.status,
          isDeleted: posts.isDeleted,
          isArchived: posts.isArchived,
          blockIsPrivate: blocks.isPrivate,
        })
        .from(posts)
        .leftJoin(users, eq(users.id, posts.authorId))
        .leftJoin(blocks, eq(blocks.id, posts.blockId))
        .where(
          and(
            eq(posts.isPinned, true),
            isNull(posts.parentId),
            eq(posts.isDeleted, false),
            eq(posts.isArchived, false),
            eq(posts.status, 'published'),
            ne(posts.visibility, 'private'),
            or(isNull(users.isBanned), eq(users.isBanned, false)),
          ),
        )
        .orderBy(desc(posts.createdAt))
        .limit(100);

      const pinnedVisCtx = await preloadVisibilityContext(db, pinnedRows, user, myBlockSet);
      let visibleCount = 0;
      for (const r of pinnedRows) {
        if (!(await canUserSeePost(db, r, user, pinnedVisCtx))) continue;
        excludeRefs.add(`post:${r.id}`);
        visibleCount += 1;
        if (visibleCount >= 30) break;
      }
    }
  }

  /* 3. Batch-fetch follow state & visibility context in parallel (defer like/bookmark/customTitles to final page items) */
  const followedSet = new Set<string>();
  const likedSet = new Set<string>();
  const bookmarkedSet = new Set<string>();

  const followPromise =
    user && w.follow > 0
      ? (async () => {
          const candidateAuthorIds = postRows.filter((r) => !r.isAnonymous && r.authorId).map((r) => r.authorId);
          for (const chunk of chunkIds(candidateAuthorIds)) {
            const rows = await db
              .select({ followingId: follows.followingId })
              .from(follows)
              .where(and(eq(follows.followerId, user.id), inArray(follows.followingId, chunk)));
            for (const r of rows) followedSet.add(r.followingId);
          }
        })()
      : Promise.resolve();

  /* 4. Score & sort candidates */
  const [visCtx] = await Promise.all([
    preloadVisibilityContext(db, postRows, user, myBlockSet),
    followPromise,
  ]);
  const scored: SerializedPostItem[] = [];

  for (const row of postRows) {
    if (!isBlockFiltered && excludeRefs.has(`post:${row.id}`)) continue;
    if (!(await canUserSeePost(db, row, user, visCtx))) continue;

    const createdMs = row.createdAt instanceof Date ? row.createdAt.getTime() : Date.parse(String(row.createdAt));
    const safeCreatedMs = Number.isFinite(createdMs) ? createdMs : nowMs;
    const hours = Math.max(0, (nowMs - safeCreatedMs) / 3_600_000);
    const timeDecay = 1 / (1 + hours / 24);
    const isFollowed = !row.isAnonymous && followedSet.has(row.authorId) ? 1 : 0;
    const isSameBlock = row.blockId && myBlockSet.has(row.blockId) ? 1 : 0;

    let typeBonus = bonus.post;
    if (row.pollJson) {
      typeBonus = bonus.vote;
    } else if (row.blockSlug === 'confession') {
      typeBonus = bonus.confession;
    }

    const rawScore =
      Number(row.likeCount ?? 0) * w.like +
      Number(row.commentCount ?? 0) * w.comment +
      isFollowed * w.follow +
      isSameBlock * w.block +
      timeDecay * w.time +
      stableHashUnit(row.id) * w.random +
      typeBonus;

    const score = Math.round(rawScore * 1e6) / 1e6;
    const item = serializePostItem(
      row,
      {
        liked: likedSet.has(row.id),
        bookmarked: bookmarkedSet.has(row.id),
      },
      { excerptLimit: 600, revealAnonymousAuthor },
    );
    item.score = score;
    scored.push(item);
  }

  const cmpId = (a: SerializedPostItem, b: SerializedPostItem) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  if (isBlockFiltered) {
    scored.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      const sb = b.score ?? 0;
      const sa = a.score ?? 0;
      if (sb !== sa) return sb - sa;
      return cmpId(a, b);
    });
  } else {
    scored.sort((a, b) => {
      const sb = b.score ?? 0;
      const sa = a.score ?? 0;
      if (sb !== sa) return sb - sa;
      return cmpId(a, b);
    });
  }

  /* 5. Apply keyset cursor filter */
  let filtered = scored;
  if (cursor.score !== null && cursor.id !== null) {
    const cScore = cursor.score;
    const cId = cursor.id;
    if (isBlockFiltered && cursor.pinned !== null) {
      const cPin = cursor.pinned ? 1 : 0;
      filtered = scored.filter((it) => {
        const itPin = it.isPinned ? 1 : 0;
        if (itPin !== cPin) return itPin < cPin;
        const sc = it.score ?? 0;
        return sc < cScore || (sc === cScore && it.id > cId);
      });
    } else {
      filtered = scored.filter((it) => {
        const sc = it.score ?? 0;
        return sc < cScore || (sc === cScore && it.id > cId);
      });
    }
  }

  const pageItems = filtered.slice(0, limit);
  const last = pageItems[pageItems.length - 1];
  let nextCursor: string | null = null;
  if (filtered.length > limit && last) {
    nextCursor = isBlockFiltered
      ? `${last.isPinned ? 1 : 0}:${nowMs}:${last.score ?? 0}:${last.id}`
      : `${nowMs}:${last.score ?? 0}:${last.id}`;
  }

  /* 6. Batch-fetch custom titles & user flags ONLY for the final returned page + pinned posts (saves ~15x DB work) */
  const pageAuthorIds = pageItems
    .filter((it) => !it.author.isAnonymous && it.author.id)
    .map((it) => it.author.id!);
  const customTitlePromise = loadCustomTitlesForUsers(db, pageAuthorIds);

  if (user) {
    const finalPostIds = [
      ...pageItems.map((it) => it.id),
      ...pinned.filter((p): p is SerializedPostItem => p.type === 'post').map((p) => p.id),
    ];
    const pollVoteMap = new Map<string, number>();
    const [customTitleMap] = await Promise.all([
      customTitlePromise,
      finalPostIds.length > 0
        ? Promise.all([
            (async () => {
              for (const chunk of chunkIds(finalPostIds)) {
                const rows = await db
                  .select({ targetId: postLikes.targetId })
                  .from(postLikes)
                  .where(
                    and(
                      eq(postLikes.userId, user.id),
                      eq(postLikes.targetType, 'post'),
                      inArray(postLikes.targetId, chunk),
                    ),
                  );
                for (const r of rows) likedSet.add(r.targetId);
              }
            })(),
            (async () => {
              for (const chunk of chunkIds(finalPostIds)) {
                const rows = await db
                  .select({ postId: bookmarks.postId })
                  .from(bookmarks)
                  .where(and(eq(bookmarks.userId, user.id), inArray(bookmarks.postId, chunk)));
                for (const r of rows) bookmarkedSet.add(r.postId);
              }
            })(),
            (async () => {
              const voted = await preloadUserPollVotes(
                db,
                [
                  ...pageItems.map((it) => ({ id: it.id, pollJson: it.poll })),
                  ...pinned
                    .filter((p): p is SerializedPostItem => p.type === 'post')
                    .map((p) => ({ id: p.id, pollJson: p.poll })),
                ],
                user.id,
              );
              for (const [postId, optionIndex] of voted) pollVoteMap.set(postId, optionIndex);
            })(),
          ])
        : Promise.resolve(),
    ]);

    for (const it of pageItems) {
      if (!it.author.isAnonymous && it.author.id) {
        it.author.customTitles = customTitleMap.get(it.author.id) ?? [];
      }
      it.liked = likedSet.has(it.id);
      it.bookmarked = bookmarkedSet.has(it.id);
      it.votedIndex = pollVoteMap.get(it.id) ?? null;
      it.hasVoted = it.votedIndex !== null;
    }
    for (const p of pinned) {
      if (p.type === 'post') {
        p.liked = likedSet.has(p.id);
        p.bookmarked = bookmarkedSet.has(p.id);
        p.votedIndex = pollVoteMap.get(p.id) ?? null;
        p.hasVoted = p.votedIndex !== null;
      }
    }
  } else {
    const customTitleMap = await customTitlePromise;
    for (const it of pageItems) {
      if (!it.author.isAnonymous && it.author.id) {
        it.author.customTitles = customTitleMap.get(it.author.id) ?? [];
      }
    }
  }

  return { pinned, items: pageItems, nextCursor };
}
