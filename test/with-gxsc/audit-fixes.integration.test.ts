import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import {
  auditLogs,
  blocks,
  customTitles,
  posts,
  sessions,
  users,
} from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import { POST_EXP_REWARD } from '@shared/levels';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS, PERM } from '@shared/permissions';
import { adminUpdateConfigSchema } from '@shared/schemas/admin';
import { createFeedbackSchema } from '@shared/schemas/feedback';
import {
  castVoteSchema,
  createPostSchema,
  updatePostSchema,
  updatePostVisibilitySchema,
} from '@shared/schemas/post';

const ORIGIN = 'https://audit-fixes.school.test';
const SETUP_TOKEN = 'b'.repeat(48);

describe('Audit Fixes Regression Suite', () => {
  let handle: PgliteDbHandle;
  let storage: MemoryStorageService;
  let app: ReturnType<typeof createApp>;
  let clockMs = Date.UTC(2026, 11, 8, 4, 0, 0);

  let ownerCookie = '';
  let adminCookie = '';
  let aliceCookie = '';
  let bobCookie = '';
  let charlieCookie = '';

  const ownerId = 'af_owner_1';
  const adminId = 'af_admin_1';
  const aliceId = 'af_alice';
  const bobId = 'af_bob';
  const charlieId = 'af_charlie';

  async function addUser(opts: {
    id: string;
    username: string;
    name: string;
    role?: 'user' | 'admin' | 'super_admin';
    permissions?: bigint;
    exp?: number;
  }) {
    await handle.db.insert(users).values({
      id: opts.id,
      username: opts.username,
      name: opts.name,
      passwordHash: 'unused',
      role: opts.role ?? 'user',
      permissions: opts.permissions ?? DEFAULT_USER_PERMISSIONS,
      level: 3,
      exp: opts.exp ?? 200,
    });
    const token = randomToken();
    await handle.db.insert(sessions).values({
      id: randomId('s'),
      tokenHash: sha256Hex(token),
      userId: opts.id,
      expiresAt: new Date(clockMs + 86_400_000),
      createdAt: new Date(clockMs),
    });
    return `cardien_session=${token}`;
  }

  async function req(
    path: string,
    opts: {
      method?: string;
      cookie?: string;
      body?: unknown;
      ip?: string;
      headers?: Record<string, string>;
    } = {},
  ) {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const headers: Record<string, string> = {
      'EO-Connecting-IP': opts.ip ?? '203.0.113.88',
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(method !== 'GET' && method !== 'HEAD'
        ? { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' }
        : {}),
      ...(opts.headers ?? {}),
    };
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: res.status, headers: res.headers, body };
  }

  beforeAll(async () => {
    handle = await createPgliteDb({ applySchema: true });
    storage = new MemoryStorageService();
    app = createApp({
      db: handle.db,
      storage,
      kv: new MemoryKvStore({ now: () => clockMs }),
      now: () => clockMs,
      env: {
        NODE_ENV: 'production',
        SETUP_TOKEN,
        SITE_ORIGIN: ORIGIN,
        IP_RATE_LIMIT: 5000,
      },
    });

    const init = await req('/api/setup/initialize', {
      method: 'POST',
      headers: { 'x-setup-token': SETUP_TOKEN },
      body: {
        siteName: 'Audit Fixes Test',
        adminUsername: 'root_af',
        adminPassword: 'OwnerPwd123!',
        loginWall: 'none',
      },
    });
    expect(init.status).toBe(200);

    ownerCookie = await addUser({
      id: ownerId,
      username: 'af_owner',
      name: '站长',
      role: 'super_admin',
      permissions: ALL_PERMISSIONS,
    });

    const cfgInit = await req('/api/admin/config', {
      method: 'POST',
      cookie: ownerCookie,
      body: { moderationMode: 'normal' },
    });
    expect(cfgInit.status).toBe(200);
    adminCookie = await addUser({
      id: adminId,
      username: 'af_admin',
      name: '管理员',
      role: 'admin',
      permissions: ADMIN_PERMISSIONS | PERM.PIN_POST,
    });
    aliceCookie = await addUser({
      id: aliceId,
      username: 'af_alice',
      name: 'Alice',
      exp: 200,
    });
    bobCookie = await addUser({
      id: bobId,
      username: 'af_bob',
      name: 'Bob',
      exp: 200,
    });
    charlieCookie = await addUser({
      id: charlieId,
      username: 'af_charlie',
      name: 'Charlie',
      exp: 200,
    });

    await handle.db
      .insert(blocks)
      .values({
        id: 'blk_af_public',
        slug: 'public-af',
        name: '综合讨论',
        description: '测试板块',
        isAnonymous: false,
        isPrivate: false,
        sortOrder: 1,
      })
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await handle.close();
  });

  describe('1. Double EXP award on edited auto-published posts', () => {
    it('does not award POST_EXP_REWARD twice when an auto-published post is edited to pending and approved', async () => {
      const [beforeAlice] = await handle.db
        .select({ exp: users.exp })
        .from(users)
        .where(eq(users.id, aliceId))
        .limit(1);
      const startExp = beforeAlice!.exp;

      const created = await req('/api/post', {
        method: 'POST',
        cookie: aliceCookie,
        body: {
          blockId: 'blk_af_public',
          title: 'Normal auto-published post',
          content: 'Clean initial content for auto-publish.',
        },
      });
      expect(created.status).toBe(200);
      expect(created.body.data.status).toBe('published');
      const postId = created.body.data.post.id as string;

      const [afterCreate] = await handle.db
        .select({ exp: users.exp })
        .from(users)
        .where(eq(users.id, aliceId))
        .limit(1);
      expect(afterCreate!.exp).toBe(startExp + POST_EXP_REWARD);

      // Add a review-triggering forbidden word via admin API so cache is invalidated
      const fwRes = await req('/api/admin/forbidden-words', {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          word: 'reviewtriggerword',
          category: 'spam',
          action: 'review',
          enabled: true,
        },
      });
      expect(fwRes.status).toBe(200);

      const edited = await req('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        body: {
          id: postId,
          title: 'Edited post now pending',
          content: 'Contains reviewtriggerword to enter pending review.',
        },
      });
      expect(edited.status).toBe(200);
      expect(edited.body.data.status).toBe('pending');

      const approved = await req('/api/admin/post-status', {
        method: 'POST',
        cookie: adminCookie,
        body: {
          id: postId,
          action: 'approve',
        },
      });
      expect(approved.status).toBe(200);

      const [afterApprove] = await handle.db
        .select({ exp: users.exp })
        .from(users)
        .where(eq(users.id, aliceId))
        .limit(1);
      expect(afterApprove!.exp).toBe(startExp + POST_EXP_REWARD);

      // Positive control: a post created directly as pending gets EXP once upon first approval
      const pendingCreated = await req('/api/post', {
        method: 'POST',
        cookie: bobCookie,
        body: {
          blockId: 'blk_af_public',
          title: 'Initially pending post',
          content: 'Contains reviewtriggerword from the start.',
        },
      });
      expect(pendingCreated.status).toBe(200);
      expect(pendingCreated.body.data.status).toBe('pending');
      const pendingPostId = pendingCreated.body.data.post.id as string;

      const [bobBeforeApprove] = await handle.db
        .select({ exp: users.exp })
        .from(users)
        .where(eq(users.id, bobId))
        .limit(1);
      expect(bobBeforeApprove!.exp).toBe(200);

      const pendingApproved = await req('/api/admin/post-status', {
        method: 'POST',
        cookie: adminCookie,
        body: {
          id: pendingPostId,
          action: 'approve',
        },
      });
      expect(pendingApproved.status).toBe(200);

      const [bobAfterApprove] = await handle.db
        .select({ exp: users.exp })
        .from(users)
        .where(eq(users.id, bobId))
        .limit(1);
      expect(bobAfterApprove!.exp).toBe(200 + POST_EXP_REWARD);
    });

    it('prevents PATCH /api/post from bypassing rejected, folded, or admin-held pending status', async () => {
      const pRes = await req('/api/post', {
        method: 'POST',
        cookie: aliceCookie,
        body: {
          blockId: 'blk_af_public',
          title: 'Moderation bypass regression test',
          content: 'Clean initial content.',
        },
      });
      expect(pRes.status).toBe(200);
      const pid = pRes.body.data.post.id as string;

      // 1. Force-hidden (pending) post stays pending after clean edit
      await req('/api/admin/post-status', {
        method: 'POST',
        cookie: adminCookie,
        body: { id: pid, action: 'hide', reason: 'Needs review' },
      });
      const editPending = await req('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        body: { id: pid, content: 'Clean edited content while pending.' },
      });
      expect(editPending.status).toBe(200);
      expect(editPending.body.data.status).toBe('pending');

      // 2. Folded post stays folded after clean edit
      await handle.db.update(posts).set({ status: 'folded' }).where(eq(posts.id, pid));
      const editFolded = await req('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        body: { id: pid, content: 'Clean edited content while folded.' },
      });
      expect(editFolded.status).toBe(200);
      expect(editFolded.body.data.status).toBe('folded');

      // 3. Rejected post cannot be edited (403)
      await req('/api/admin/post-status', {
        method: 'POST',
        cookie: adminCookie,
        body: { id: pid, action: 'reject', reason: 'Rejected' },
      });
      const editRejected = await req('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        body: { id: pid, content: 'Trying to edit rejected post.' },
      });
      expect(editRejected.status).toBe(403);
    });
  });

  describe('2. visibility: selected schema validation & GET /api/post round-trip', () => {
    it('enforces allowedUserIds presence for selected visibility and rejects it otherwise', () => {
      expect(
        createPostSchema.safeParse({
          title: 't',
          content: 'c',
          visibility: 'selected',
        }).success,
      ).toBe(false);
      expect(
        createPostSchema.safeParse({
          title: 't',
          content: 'c',
          visibility: 'selected',
          allowedUserIds: [],
        }).success,
      ).toBe(false);
      expect(
        createPostSchema.safeParse({
          title: 't',
          content: 'c',
          visibility: 'public',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(false);
      expect(
        createPostSchema.safeParse({
          title: 't',
          content: 'c',
          visibility: 'selected',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(true);

      expect(
        updatePostVisibilitySchema.safeParse({
          id: '123456',
          visibility: 'selected',
          allowedUserIds: [],
        }).success,
      ).toBe(false);
      expect(
        updatePostVisibilitySchema.safeParse({
          id: '123456',
          visibility: 'private',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(false);
      expect(
        updatePostVisibilitySchema.safeParse({
          id: '123456',
          visibility: 'selected',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(true);

      expect(
        updatePostSchema.safeParse({
          id: '123456',
          visibility: 'selected',
          allowedUserIds: [],
        }).success,
      ).toBe(false);
      expect(
        updatePostSchema.safeParse({
          id: '123456',
          visibility: 'public',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(false);
      expect(
        updatePostSchema.safeParse({
          id: '123456',
          visibility: 'selected',
          allowedUserIds: [bobId],
        }).success,
      ).toBe(true);
    });

    it('returns allowedUserIds only to the post author on GET /api/post', async () => {
      const created = await req('/api/post', {
        method: 'POST',
        cookie: aliceCookie,
        body: {
          blockId: 'blk_af_public',
          title: 'Selected visibility post',
          content: 'Visible only to Bob.',
          visibility: 'selected',
          allowedUserIds: [bobId],
        },
      });
      expect(created.status).toBe(200);
      const postId = created.body.data.post.id as string;

      const asAuthor = await req(`/api/post?id=${postId}`, { cookie: aliceCookie });
      expect(asAuthor.status).toBe(200);
      expect(asAuthor.body.data.isOwner).toBe(true);
      expect(asAuthor.body.data.post.allowedUserIds).toEqual([bobId]);
      expect(asAuthor.body.data.allowedUserIds).toEqual([bobId]);

      const asAllowed = await req(`/api/post?id=${postId}`, { cookie: bobCookie });
      expect(asAllowed.status).toBe(200);
      expect(asAllowed.body.data.isOwner).toBe(false);
      expect(asAllowed.body.data.post.allowedUserIds).toBeUndefined();
      expect(asAllowed.body.data.allowedUserIds).toBeUndefined();

      const asOutsider = await req(`/api/post?id=${postId}`, { cookie: charlieCookie });
      expect(asOutsider.status).toBe(404);

      const badPatch = await req('/api/post', {
        method: 'PATCH',
        cookie: aliceCookie,
        body: {
          id: postId,
          visibility: 'selected',
          allowedUserIds: [],
        },
      });
      expect(badPatch.status).toBe(400);
    });
  });

  describe('3. castVoteSchema duplicate & mutual exclusion checks', () => {
    it('rejects duplicate optionIndices and simultaneous optionIndex + optionIndices', () => {
      expect(
        castVoteSchema.safeParse({
          postId: '123456',
          optionIndices: [0, 0],
        }).success,
      ).toBe(false);
      expect(
        castVoteSchema.safeParse({
          postId: '123456',
          optionIndex: 0,
          optionIndices: [1],
        }).success,
      ).toBe(false);
      expect(
        castVoteSchema.safeParse({
          postId: '123456',
          optionIndex: 0,
        }).success,
      ).toBe(true);
      expect(
        castVoteSchema.safeParse({
          postId: '123456',
          optionIndices: [0, 1],
        }).success,
      ).toBe(true);
    });

    it('rejects invalid vote payloads at POST /api/vote/cast', async () => {
      const pollPost = await req('/api/post', {
        method: 'POST',
        cookie: aliceCookie,
        body: {
          blockId: 'blk_af_public',
          title: 'Poll test',
          content: 'Pick options',
          pollOptions: ['Option A', 'Option B'],
          pollMultiple: true,
        },
      });
      expect(pollPost.status).toBe(200);
      const postId = pollPost.body.data.post.id as string;

      const dupRes = await req('/api/vote/cast', {
        method: 'POST',
        cookie: bobCookie,
        body: { postId, optionIndices: [0, 0] },
      });
      expect(dupRes.status).toBe(400);

      const bothRes = await req('/api/vote/cast', {
        method: 'POST',
        cookie: bobCookie,
        body: { postId, optionIndex: 0, optionIndices: [1] },
      });
      expect(bothRes.status).toBe(400);
    });
  });

  describe('4. Safe URL validation in adminUpdateConfigSchema & createFeedbackSchema', () => {
    it('rejects unsafe schemes in posterUrl, posterLink, and pageUrl', () => {
      expect(
        adminUpdateConfigSchema.safeParse({ posterUrl: 'javascript:alert(1)' }).success,
      ).toBe(false);
      expect(
        adminUpdateConfigSchema.safeParse({ posterLink: '//evil.example/phish' }).success,
      ).toBe(false);
      expect(
        adminUpdateConfigSchema.safeParse({ posterUrl: 'data:text/html,<script>1</script>' }).success,
      ).toBe(false);
      expect(
        adminUpdateConfigSchema.safeParse({
          posterUrl: '/assets/banner.png',
          posterLink: 'https://audit-fixes.school.test/about',
        }).success,
      ).toBe(true);

      expect(
        createFeedbackSchema.safeParse({
          category: 'bug',
          title: 'Page bug title',
          content: 'Detailed feedback description here.',
          pageUrl: 'javascript:alert(1)',
        }).success,
      ).toBe(false);
      expect(
        createFeedbackSchema.safeParse({
          category: 'bug',
          title: 'Page bug title',
          content: 'Detailed feedback description here.',
          pageUrl: '//evil.example/steal',
        }).success,
      ).toBe(false);
      expect(
        createFeedbackSchema.safeParse({
          category: 'bug',
          title: 'Page bug title',
          content: 'Detailed feedback description here.',
          pageUrl: '/post/123456',
        }).success,
      ).toBe(true);
    });

    it('rejects unsafe URLs at /api/admin/config and /api/feedback', async () => {
      const cfgRes = await req('/api/admin/config', {
        method: 'POST',
        cookie: ownerCookie,
        body: { posterUrl: 'javascript:alert(1)' },
      });
      expect(cfgRes.status).toBe(400);

      const fbRes = await req('/api/feedback', {
        method: 'POST',
        cookie: aliceCookie,
        body: {
          category: 'bug',
          title: 'Feedback title',
          content: 'Feedback content with enough characters.',
          pageUrl: 'javascript:alert(1)',
        },
      });
      expect(fbRes.status).toBe(400);
    });
  });

  describe('5 & 6. Admin title DELETE audit log & transaction', () => {
    it('writes delete_title audit log atomically when deleting a custom title', async () => {
      const titleId = randomId('ttl');
      await handle.db.insert(customTitles).values({
        id: titleId,
        name: '临时测试称号',
        color: '#3B82F6',
        createdBy: ownerId,
      });

      const delRes = await req('/api/admin/titles', {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { id: titleId },
      });
      expect(delRes.status).toBe(200);

      const audits = await handle.db
        .select({ action: auditLogs.action, targetId: auditLogs.targetId })
        .from(auditLogs)
        .where(eq(auditLogs.targetId, titleId));
      expect(audits).toEqual([{ action: 'delete_title', targetId: titleId }]);
    });
  });
});
