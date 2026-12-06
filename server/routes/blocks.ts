/* ==========================================================================
   Block Routes · 板块列表与私密板块权限过滤
   ========================================================================== */

import { Hono } from 'hono';
import { eq, or } from 'drizzle-orm';
import { ERROR_CODES } from '../../shared/constants';
import { BLOCK_PERM, PERM, canManageAllBlocks, hasBlockPerm, hasPerm } from '../../shared/permissions';
import { getBlockQuerySchema } from '../../shared/schemas/post';
import { canUserViewPrivateBlock } from '../db/queries/pinned';
import { blockMembers, blocks } from '../db/schema';
import { fail, loadBlocksWithPostCounts, ok, parseQuery, type AppDeps, type AppHonoEnv } from './context';

export function createBlockRoutes(deps: AppDeps) {
  const { db, kv } = deps;

  return new Hono<AppHonoEnv>()
    .get('/block/list', async (c) => {
      const user = c.get('user');
      const canManageAll = Boolean(user && canManageAllBlocks(user.permissions, user.role));
      const canGlobalPost = Boolean(user && hasPerm(user.permissions, PERM.CREATE_POST));
      const memberPermsByBlock = new Map<string, bigint>();

      const [rows, bmRows] = await Promise.all([
        loadBlocksWithPostCounts(db, kv),
        user && !canManageAll
          ? db
              .select({ blockId: blockMembers.blockId, permissions: blockMembers.permissions })
              .from(blockMembers)
              .where(eq(blockMembers.userId, user.id))
          : Promise.resolve([]),
      ]);

      for (const r of bmRows) {
        memberPermsByBlock.set(r.blockId, r.permissions);
      }

      const visible = rows.filter(
        (b) =>
          !b.isPrivate ||
          canManageAll ||
          (user ? hasBlockPerm(memberPermsByBlock.get(b.id), BLOCK_PERM.VIEW) : false)
      );

      const enriched = visible.map((b) => ({
        id: b.id,
        slug: b.slug,
        name: b.name,
        description: b.description,
        isAnonymous: b.isAnonymous,
        isPrivate: b.isPrivate,
        sortOrder: b.sortOrder,
        postCount: Number(b.postCount || 0),
        createdAt: b.createdAt,
        canPost:
          canGlobalPost &&
          (!b.isPrivate ||
            canManageAll ||
            hasBlockPerm(memberPermsByBlock.get(b.id), BLOCK_PERM.POST)),
      }));

      return ok(c, { blocks: enriched });
    })

    .get('/block', async (c) => {
      const user = c.get('user');
      const parsed = parseQuery(c, getBlockQuerySchema);
      if (!parsed.ok) return parsed.response;
      const key = (parsed.data.id || parsed.data.slug || '').trim();

      const rows = await db
        .select()
        .from(blocks)
        .where(or(eq(blocks.id, key), eq(blocks.slug, key)))
        .limit(1);

      const row = rows[0];
      if (!row) return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);

      if (row.isPrivate) {
        if (!user) return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);
        if (!canManageAllBlocks(user.permissions, user.role)) {
          const canView = await canUserViewPrivateBlock(db, row.id, user.id);
          if (!canView) return fail(c, ERROR_CODES.NOT_FOUND, '板块不存在', 404);
        }
      }

      const dto = {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        isAnonymous: row.isAnonymous,
        isPrivate: row.isPrivate,
        sortOrder: row.sortOrder,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      };

      return ok(c, { ...dto, block: dto });
    });
}
