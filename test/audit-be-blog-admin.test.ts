import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import dns from 'node:dns/promises';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import {
  auditLogs,
  blockMembers,
  blocks,
  forbiddenWords,
  mediaAssets,
  moderationLogs,
  postRevisions,
  posts,
  runtimeExtensions,
  sessions,
  tags,
  users,
} from '@server/db/schema';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryMailSender } from '@server/services/mailer';
import { randomId, randomToken, sha256Hex } from '@server/services/password';
import { MemoryStorageService } from '@server/services/storage-r2';
import {
  dispatchRuntimeWebhooks,
  isPrivateOrReservedIp,
  isSafeExternalUrl,
  resolveAndValidateExternalUrl,
} from '@server/services/extensions';
import { clearExpiredBans } from '@server/services/ban-counts';
import { refreshTagCounts, syncPostTags } from '@server/services/blog-helpers';
import { loadBlocksWithPostCounts, recountParentComments } from '@server/routes/context';
import {
  ADMIN_PERMISSIONS,
  DEFAULT_USER_PERMISSIONS,
  MUTE_STRIP_PERMS,
} from '@shared/permissions';

const ORIGIN = 'https://audit-blog-admin.example.test';
const SETUP_TOKEN = 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a';
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const MP4_BYTES = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
]);

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

async function createHarness(opts: {
  fetchFn?: typeof fetch;
  nowMs?: number;
} = {}) {
  const handle: PgliteDbHandle = await createPgliteDb({ applySchema: true });
  let clockMs = opts.nowMs ?? Date.UTC(2026, 6, 1, 12, 0, 0);
  const kv = new MemoryKvStore({ now: () => clockMs });
  const storage = new MemoryStorageService({ publicCdnOrigin: 'https://cdn.example.test' });
  const mailSender = new MemoryMailSender();
  const bgJobs: Promise<unknown>[] = [];

  const app = createApp({
    db: handle.db,
    kv,
    storage,
    mailSender,
    fetchFn: opts.fetchFn,
    schedulerEnabled: true,
    now: () => clockMs,
    waitUntil: (p) => {
      bgJobs.push(p);
    },
    env: {
      NODE_ENV: 'production',
      SITE_ORIGIN: ORIGIN,
      SETUP_TOKEN,
      IP_RATE_LIMIT: 1000,
    },
  });

  cleanups.push(async () => {
    while (bgJobs.length) await Promise.allSettled(bgJobs.splice(0));
    await handle.close();
  });

  const flushBg = async () => {
    while (bgJobs.length) {
      await Promise.allSettled(bgJobs.splice(0));
    }
  };

  async function req(
    path: string,
    options: { method?: string; body?: unknown; cookie?: string; ip?: string; headers?: Record<string, string> } = {},
  ) {
    const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        Origin: ORIGIN,
        'Sec-Fetch-Site': 'same-origin',
        'EO-Connecting-IP': options.ip ?? '203.0.113.42',
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(path === '/api/setup/initialize' ? { 'x-setup-token': SETUP_TOKEN } : {}),
        ...(options.headers ?? {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* non-json */
    }
    await flushBg();
    return {
      status: res.status,
      res,
      text,
      body: json,
      data: json?.data,
      error: json?.error,
      cookie: res.headers.get('set-cookie')?.split(';')[0] ?? '',
    };
  }

  // Initialize site and configure normal moderation mode + public & private blocks
  const init = await req('/api/setup/initialize', {
    body: {
      siteMode: 'forum',
      siteName: 'Audit Lab',
      adminUsername: 'owner',
      adminPassword: 'OwnerPassword123!',
    },
  });
  expect(init.status).toBe(200);
  const ownerLogin = await req('/api/auth/login', {
    body: { account: 'owner', password: 'OwnerPassword123!' },
  });
  expect(ownerLogin.status).toBe(200);
  const ownerCookie = ownerLogin.cookie;
  const [ownerRow] = await handle.db.select().from(users).where(eq(users.username, 'owner')).limit(1);

  expect(
    (await req('/api/admin/config', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { moderationMode: 'normal', allowAnonymous: true },
    })).status,
  ).toBe(200);

  await handle.db.insert(blocks).values([
    { id: 'blk_pub', slug: 'public-board', name: '公开板块', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
    { id: 'blk_priv', slug: 'private-board', name: '私密板块', description: '', isAnonymous: false, isPrivate: true, sortOrder: 2 },
  ]);

  async function addUser(
    id: string,
    extra: Partial<typeof users.$inferInsert> = {},
  ) {
    const username = extra.username ?? id.replace(/[^a-z0-9_]/gi, '_').slice(0, 32);
    await handle.db.insert(users).values({
      id,
      username,
      name: extra.name ?? id,
      passwordHash: 'unused',
      role: extra.role ?? 'user',
      permissions: extra.permissions ?? DEFAULT_USER_PERMISSIONS,
      level: extra.level ?? 1,
      exp: extra.exp ?? 0,
      email: extra.email ?? null,
      emailVerified: extra.emailVerified ?? false,
      emailNotifyReply: extra.emailNotifyReply ?? true,
      isBanned: extra.isBanned ?? false,
      bannedUntil: extra.bannedUntil ?? null,
      avatarUrl: extra.avatarUrl ?? null,
    });
    const token = randomToken();
    await handle.db.insert(sessions).values({
      id: randomId('s'),
      tokenHash: sha256Hex(token),
      userId: id,
      expiresAt: new Date(clockMs + 86_400_000),
      createdAt: new Date(clockMs),
    });
    return { id, cookie: `cardien_session=${token}` };
  }

  return {
    db: handle.db,
    kv,
    storage,
    mailSender,
    app,
    req,
    flushBg,
    ownerId: ownerRow!.id,
    ownerCookie,
    addUser,
    nowMs: () => clockMs,
    advanceMs: (delta: number) => {
      clockMs += delta;
    },
  };
}

describe('BCT-3: SSRF consolidation, redirect protection, DNS resolution & 64 KiB streaming cap', () => {
  it('blocks IPv4-mapped IPv6, trailing-dot localhost, fe80::/10, ULA, CGNAT, and internal single-label hosts', () => {
    const blockedUrls = [
      'http://[::ffff:127.0.0.1]:8788/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[::ffff:10.0.0.1]/',
      'http://[0:0:0:0:0:ffff:127.0.0.1]/',
      'http://[::127.0.0.1]/',
      'http://localhost.:8788/',
      'http://sub.localhost./admin',
      'http://[fe80::1]/',
      'http://[fe81::1]/',
      'http://[febf::1]/',
      'http://[fc00::1]/',
      'http://[fd12:3456::1]/',
      'http://0.0.0.0/',
      'http://100.64.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata/computeMetadata/v1/',
      'http://user:pass@example.com/',
      'ftp://example.com/file',
    ];
    for (const u of blockedUrls) {
      expect(isSafeExternalUrl(u, true), `expected blocked: ${u}`).toBe(false);
    }

    expect(isPrivateOrReservedIp('localhost.')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:7f00:1')).toBe(true);
    expect(isPrivateOrReservedIp('fe81::1')).toBe(true);
    expect(isPrivateOrReservedIp('0177.0.0.1')).toBe(true);

    expect(isSafeExternalUrl('https://docs.example.com/guide', true)).toBe(true);
    expect(isSafeExternalUrl('https://93.184.216.34/page', true)).toBe(true);
    expect(isSafeExternalUrl('https://[2606:4700:4700::1111]/', true)).toBe(true);
  });

  it('validates every DNS-resolved IP and rejects empty/failing/rebinding resolutions', async () => {
    const resPrivate = await resolveAndValidateExternalUrl('https://rebind.example.com/hook', {
      lookupFn: async () => [{ address: '93.184.216.34' }, { address: '127.0.0.1' }],
    });
    expect(resPrivate.ok).toBe(false);

    const resMapped = await resolveAndValidateExternalUrl('https://mapped.example.com/hook', {
      lookupFn: async () => [{ address: '::ffff:169.254.169.254' }],
    });
    expect(resMapped.ok).toBe(false);

    const resLinkLocal = await resolveAndValidateExternalUrl('https://ll.example.com/hook', {
      lookupFn: async () => [{ address: 'fe81::1' }],
    });
    expect(resLinkLocal.ok).toBe(false);

    const resEmpty = await resolveAndValidateExternalUrl('https://empty.example.com/hook', {
      lookupFn: async () => [],
    });
    expect(resEmpty.ok).toBe(false);

    const resFail = await resolveAndValidateExternalUrl('https://nxdomain.example.com/hook', {
      lookupFn: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    expect(resFail.ok).toBe(false);

    const resPublic = await resolveAndValidateExternalUrl('https://ok.example.com/hook', {
      lookupFn: async () => [{ address: '93.184.216.34' }, { address: '2606:4700:4700::1111' }],
    });
    expect(resPublic.ok).toBe(true);
  });

  it('enforces redirect:error and DNS resolution in dispatchRuntimeWebhooks', async () => {
    const h = await createHarness();
    await h.db.insert(runtimeExtensions).values([
      {
        id: 'ext_dns_bad',
        name: 'DNS Bad',
        kind: 'webhook',
        enabled: true,
        configJson: { url: 'https://127.0.0.1.nip.io/hook', events: ['post.published'] },
      },
      {
        id: 'ext_good',
        name: 'Good Hook',
        kind: 'webhook',
        enabled: true,
        configJson: { url: 'https://public.example.com/hook', events: ['post.published'] },
      },
    ]);

    const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    await dispatchRuntimeWebhooks(
      h.db,
      'post.published',
      { postId: '101' },
      {
        lookupFn: async (hostname) =>
          hostname.includes('nip.io') ? [{ address: '127.0.0.1' }] : [{ address: '93.184.216.34' }],
        fetchFn: async (input, init) => {
          calls.push({ url: String(input), redirect: init?.redirect });
          return new Response('ok', { status: 200 });
        },
      },
    );

    expect(calls).toEqual([{ url: 'https://public.example.com/hook', redirect: 'error' }]);
    const [badRow] = await h.db.select().from(runtimeExtensions).where(eq(runtimeExtensions.id, 'ext_dns_bad'));
    expect(badRow?.lastStatus).toBe('blocked');
  });

  it('streams at most 64 KiB in GET /api/link-preview, blocks SSRF & DNS-rebinding, and hides upstream HTTP status', async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    let capturedRedirect: RequestRedirect | undefined;

    const fetchFn: typeof fetch = async (input, init) => {
      const u = String(input);
      capturedRedirect = init?.redirect;
      if (u === 'https://huge.example.test/page') {
        const prefix = Buffer.from('<html><head><title>Streamed Title</title></head><body>');
        const chunk = Buffer.alloc(16 * 1024, 0x61); // 16 KiB per chunk
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            if (chunksPulled === 1) {
              controller.enqueue(prefix);
            } else if (chunksPulled <= 500) {
              // 500 * 16 KiB = 8 MiB if not capped!
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (u === 'https://err502.example.test/internal') {
        return new Response('upstream secret', { status: 502 });
      }
      return new Response('ok', { status: 200 });
    };

    const h = await createHarness({ fetchFn });

    // SSRF bypass vectors rejected before fetch
    for (const bad of [
      'http://[::ffff:127.0.0.1]:8788/',
      'http://localhost.:8788/',
      'http://[fe81::1]/',
    ]) {
      const res = await h.req('/api/link-preview?url=' + encodeURIComponent(bad));
      expect(res.status).toBe(400);
    }

    // 64 KiB streaming cap cancels reader early (never reads all 500 chunks)
    const huge = await h.req('/api/link-preview?url=' + encodeURIComponent('https://huge.example.test/page'));
    expect(huge.status).toBe(200);
    expect(huge.data.title).toBe('Streamed Title');
    expect(capturedRedirect).toBe('error');
    expect(streamCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(8);

    // Non-ok upstream does NOT leak raw status code 502
    const errRes = await h.req('/api/link-preview?url=' + encodeURIComponent('https://err502.example.test/internal'));
    expect(errRes.status).toBe(404);
    expect(String(errRes.error?.message ?? '')).not.toContain('502');

    // DNS lookup guard when real fetch path is used (no mock fetchFn)
    const hRealDns = await createHarness();
    const lookupSpy = vi.spyOn(dns, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as any);
    const dnsBlocked = await hRealDns.req('/api/link-preview?url=' + encodeURIComponent('http://127.0.0.1.nip.io:8788/'));
    expect(dnsBlocked.status).toBe(400);
    expect(lookupSpy).toHaveBeenCalledWith('127.0.0.1.nip.io', { all: true });

    // Rate limit enforced on GET /api/link-preview (20/min for unauthenticated IP)
    let hit429 = false;
    for (let i = 0; i < 25; i++) {
      const rlRes = await h.req('/api/link-preview?url=' + encodeURIComponent(`https://ok${i}.example.test/page`), {
        ip: '203.0.113.200',
      });
      if (rlRes.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });
});

describe('BCT-4: GET /api/post/revisions visibility and anonymity enforcement', () => {
  it('redacts anonymous editor for non-owner moderators and denies private/draft/scheduled/private-block posts', async () => {
    const h = await createHarness();
    const author = await h.addUser('rev_author', { name: 'RealAlice' });
    const mod = await h.addUser('rev_mod', { role: 'admin', permissions: ADMIN_PERMISSIONS });
    const privMemberMod = await h.addUser('rev_priv_mod', { role: 'admin', permissions: ADMIN_PERMISSIONS });
    await h.db.insert(blockMembers).values({
      blockId: 'blk_priv',
      userId: privMemberMod.id,
      permissions: 1n, // BLOCK_PERM.VIEW
    });

    await h.db.insert(posts).values([
      { id: '200001', authorId: author.id, blockId: 'blk_pub', title: 'Anon', content: 'body', isAnonymous: true, visibility: 'public', status: 'published' },
      { id: '200002', authorId: author.id, blockId: 'blk_pub', title: 'Priv', content: 'secret', visibility: 'private', status: 'published' },
      { id: '200003', authorId: author.id, blockId: 'blk_pub', title: 'Draft', content: 'draft', visibility: 'public', status: 'draft' },
      { id: '200004', authorId: author.id, blockId: 'blk_pub', title: 'Sched', content: 'sched', visibility: 'public', status: 'scheduled', scheduledAt: new Date(h.nowMs() + 3600_000) },
      { id: '200005', authorId: author.id, blockId: 'blk_priv', title: 'PrivBlk', content: 'club', visibility: 'public', status: 'published' },
    ]);
    await h.db.insert(postRevisions).values([
      { id: 'r1', postId: '200001', editorId: author.id, version: 1, title: 'Anon', content: 'body', summary: 'init' },
      { id: 'r2', postId: '200002', editorId: author.id, version: 1, title: 'Priv', content: 'secret', summary: 'init' },
      { id: 'r3', postId: '200003', editorId: author.id, version: 1, title: 'Draft', content: 'draft', summary: 'init' },
      { id: 'r4', postId: '200004', editorId: author.id, version: 1, title: 'Sched', content: 'sched', summary: 'init' },
      { id: 'r5', postId: '200005', editorId: author.id, version: 1, title: 'PrivBlk', content: 'club', summary: 'init' },
    ]);

    // Non-owner moderator: anonymous post editor is redacted
    const modAnon = await h.req('/api/post/revisions?postId=200001', { cookie: mod.cookie });
    expect(modAnon.status).toBe(200);
    expect(modAnon.data.revisions[0]).toMatchObject({ editorId: null, editorName: '匿名用户' });

    // Site owner sees real editor on anonymous post
    const ownerAnon = await h.req('/api/post/revisions?postId=200001', { cookie: h.ownerCookie });
    expect(ownerAnon.status).toBe(200);
    expect(ownerAnon.data.revisions[0]).toMatchObject({ editorId: author.id, editorName: 'RealAlice' });

    // Non-owner moderator denied private, draft, scheduled, and non-member private block posts
    for (const pid of ['200002', '200003', '200004', '200005']) {
      const denied = await h.req(`/api/post/revisions?postId=${pid}`, { cookie: mod.cookie });
      expect(denied.status).toBe(404);
    }

    // Even super_admin cannot read another user's private or draft post revisions
    expect((await h.req('/api/post/revisions?postId=200002', { cookie: h.ownerCookie })).status).toBe(404);
    expect((await h.req('/api/post/revisions?postId=200003', { cookie: h.ownerCookie })).status).toBe(404);

    // Moderator who IS a member of private block can read public post in that block
    expect((await h.req('/api/post/revisions?postId=200005', { cookie: privMemberMod.cookie })).status).toBe(200);

    // Author can always read their own private & draft revisions
    expect((await h.req('/api/post/revisions?postId=200002', { cookie: author.cookie })).status).toBe(200);
    expect((await h.req('/api/post/revisions?postId=200003', { cookie: author.cookie })).status).toBe(200);
  });
});

describe('BCT-5: POST /api/post/revisions/rollback mute, archive/folded guards & full moderation', () => {
  it('enforces CREATE_POST, rejects archived/folded/rejected, moderates block/replace/review, and logs audit+mod', async () => {
    const h = await createHarness();
    const author = await h.addUser('rb_author', { permissions: DEFAULT_USER_PERMISSIONS });
    const muted = await h.addUser('rb_muted', { permissions: DEFAULT_USER_PERMISSIONS & ~MUTE_STRIP_PERMS });

    await h.db.insert(forbiddenWords).values([
      { id: 'fw_blk', word: 'evilblockword', category: 'abuse', action: 'block', isEnabled: true },
      { id: 'fw_rep', word: 'mildreplaceword', category: 'general', action: 'replace', isEnabled: true },
      { id: 'fw_rev', word: 'needsreviewword', category: 'spam', action: 'review', isEnabled: true },
    ]);

    await h.db.insert(posts).values([
      { id: '300001', authorId: muted.id, blockId: 'blk_pub', title: 'M', content: 'ok', status: 'published' },
      { id: '300002', authorId: author.id, blockId: 'blk_pub', title: 'Arch', content: 'ok', status: 'published', isArchived: true },
      { id: '300003', authorId: author.id, blockId: 'blk_pub', title: 'Fold', content: 'ok', status: 'folded' },
      { id: '300004', authorId: author.id, blockId: 'blk_pub', title: 'Rej', content: 'ok', status: 'rejected' },
      { id: '300005', authorId: author.id, blockId: 'blk_pub', title: 'Clean', content: 'clean now', status: 'published' },
    ]);
    await h.db.insert(postRevisions).values([
      { id: 'rev_m', postId: '300001', editorId: muted.id, version: 1, title: 'M', content: 'old' },
      { id: 'rev_arch', postId: '300002', editorId: author.id, version: 1, title: 'Arch', content: 'old' },
      { id: 'rev_fold', postId: '300003', editorId: author.id, version: 1, title: 'Fold', content: 'old' },
      { id: 'rev_rej', postId: '300004', editorId: author.id, version: 1, title: 'Rej', content: 'old' },
      { id: 'rev_blk', postId: '300005', editorId: author.id, version: 1, title: 'Old', content: 'contains evilblockword here' },
      { id: 'rev_rep', postId: '300005', editorId: author.id, version: 2, title: 'OldRep', content: 'contains mildreplaceword here' },
      { id: 'rev_rev', postId: '300005', editorId: author.id, version: 3, title: 'OldRev', content: 'contains needsreviewword here' },
    ]);

    expect((await h.req('/api/post/revisions/rollback', { cookie: muted.cookie, body: { postId: '300001', revisionId: 'rev_m' } })).status).toBe(403);
    expect((await h.req('/api/post/revisions/rollback', { cookie: author.cookie, body: { postId: '300002', revisionId: 'rev_arch' } })).status).toBe(403);
    expect((await h.req('/api/post/revisions/rollback', { cookie: author.cookie, body: { postId: '300003', revisionId: 'rev_fold' } })).status).toBe(403);
    expect((await h.req('/api/post/revisions/rollback', { cookie: author.cookie, body: { postId: '300004', revisionId: 'rev_rej' } })).status).toBe(403);

    // Block word -> 400 + mod & audit logs + post unchanged
    const blocked = await h.req('/api/post/revisions/rollback', {
      cookie: author.cookie,
      body: { postId: '300005', revisionId: 'rev_blk' },
    });
    expect(blocked.status).toBe(400);
    expect(blocked.error?.code).toBe('CONTENT_BLOCKED');
    const [afterBlk] = await h.db.select().from(posts).where(eq(posts.id, '300005'));
    expect(afterBlk?.content).toBe('clean now');

    // Replace word -> 200 + sanitized content
    const replaced = await h.req('/api/post/revisions/rollback', {
      cookie: author.cookie,
      body: { postId: '300005', revisionId: 'rev_rep' },
    });
    expect(replaced.status).toBe(200);
    expect(replaced.data.sanitized).toBe(true);
    expect(replaced.data.content).not.toContain('mildreplaceword');

    // Review word -> 200 + status moves to pending + logs recorded
    const reviewed = await h.req('/api/post/revisions/rollback', {
      cookie: author.cookie,
      body: { postId: '300005', revisionId: 'rev_rev' },
    });
    expect(reviewed.status).toBe(200);
    expect(reviewed.data.status).toBe('pending');
    expect(reviewed.data.needsReview).toBe(true);

    const modRows = await h.db.select().from(moderationLogs).where(eq(moderationLogs.targetId, '300005'));
    expect(modRows.length).toBeGreaterThanOrEqual(3);
    const auditRows = await h.db.select().from(auditLogs).where(eq(auditLogs.targetId, '300005'));
    expect(auditRows.map((a) => a.action)).toEqual(
      expect.arrayContaining(['block_forbidden_post_rollback', 'rollback_post_revision']),
    );
  });
});

describe('BCT-6 & FEA-5: Admin review-queue/overview private/draft exclusion and media metadata', () => {
  it('counts pending comments on the dashboard and keeps rejected comments in review history', async () => {
    const h = await createHarness();
    const cookie = h.ownerCookie;
    const id = 'c_00000000000000000015';
    await h.db.insert(posts).values([
      { id: '410000', authorId: h.ownerId, blockId: 'blk_pub', title: 'Thread', content: 'parent', status: 'published' },
      { id, parentId: '410000', authorId: h.ownerId, blockId: 'blk_pub', title: '', content: 'review', status: 'pending' },
    ]);
    const before = await h.req('/api/admin/overview', { cookie });
    expect(before.data.kpi).toMatchObject({ totalPosts: 1, pendingReviews: 1 });
    expect((await h.req('/api/admin/post-status', { cookie, body: { id, action: 'reject' } })).status).toBe(200);
    const after = await h.req('/api/admin/overview', { cookie });
    expect(after.data.kpi).toMatchObject({ totalPosts: 1, pendingReviews: 0 });
    const rejected = await h.req('/api/admin/review-queue?status=rejected', { cookie });
    expect(rejected.data.items).toMatchObject([{ id, targetType: 'comment', status: 'rejected' }]);
  });

  it('paginates reviews within one millisecond without losing timestamp ties', async () => {
    const h = await createHarness();
    const ids = ['410002', '410001', '410003'];
    await h.db.insert(posts).values(ids.map((id, index) => ({
      id, authorId: h.ownerId, blockId: 'blk_pub', title: id, content: 'pending',
      status: 'pending' as const,
      createdAt: sql`${index < 2 ? '2026-07-01T00:00:00.456789Z' : '2026-07-01T00:00:00.456111Z'}::timestamptz`,
    })));
    const url = '/api/admin/review-queue?status=pending&limit=1';
    let cursor = '';
    for (const id of ids) {
      const page = await h.req(url + cursor, { cookie: h.ownerCookie });
      expect(page.status).toBe(200);
      expect(page.data.items.map((row: { id: string }) => row.id)).toEqual([id]);
      cursor = page.data.nextCursor ? '&cursor=' + encodeURIComponent(page.data.nextCursor) : '';
    }
    expect(cursor).toBe('');
    expect((await h.req(url + '&cursor=invalid', { cookie: h.ownerCookie })).status).toBe(400);
  });

  it('excludes drafts/scheduled/published-private posts, avoids private presigns, and returns mediaKind/originalName/sizeBytes', async () => {
    const h = await createHarness();
    const author = await h.addUser('q_author');
    const mod = await h.addUser('q_mod', { role: 'admin', permissions: ADMIN_PERMISSIONS });

    h.storage.putTestObject('approved/private/secret.png', PNG_BYTES, 'image/png');
    h.storage.putTestObject('approved/public/clip.mp4', MP4_BYTES, 'video/mp4');
    h.storage.putTestObject('approved/public/img.png', PNG_BYTES, 'image/png');

    await h.db.insert(mediaAssets).values([
      {
        id: 'm_priv_pubpost',
        uploaderId: author.id,
        r2Key: 'approved/private/secret.png',
        sha256: '1'.repeat(64),
        mimeType: 'image/png',
        mediaKind: 'image',
        originalName: 'secret.png',
        sizeBytes: 2048,
        visibility: 'private',
        status: 'approved',
      },
      {
        id: 'm_vid',
        uploaderId: author.id,
        r2Key: 'approved/public/clip.mp4',
        sha256: '2'.repeat(64),
        mimeType: 'video/mp4',
        mediaKind: 'video',
        originalName: 'lecture-clip.mp4',
        sizeBytes: 12_345_678,
        visibility: 'public',
        status: 'approved',
      },
      {
        id: 'm_img',
        uploaderId: author.id,
        r2Key: 'approved/public/img.png',
        sha256: '3'.repeat(64),
        mimeType: 'image/png',
        mediaKind: 'image',
        originalName: 'photo.png',
        sizeBytes: 1024,
        visibility: 'public',
        status: 'approved',
      },
    ]);

    await h.db.insert(posts).values([
      { id: '400001', authorId: author.id, blockId: 'blk_pub', title: 'Draft', content: 'd', visibility: 'public', status: 'draft' },
      { id: '400002', authorId: author.id, blockId: 'blk_pub', title: 'Sched', content: 's', visibility: 'public', status: 'scheduled', scheduledAt: new Date(h.nowMs() + 3600_000) },
      { id: '400003', authorId: author.id, blockId: 'blk_pub', title: 'PubPriv', content: 'p', visibility: 'private', status: 'published', mediaIds: ['m_priv_pubpost'] },
      { id: '400004', authorId: author.id, blockId: 'blk_pub', title: 'PubSel', content: 'sel', visibility: 'selected', status: 'published', mediaIds: ['m_priv_pubpost'] },
      { id: '400005', authorId: author.id, blockId: 'blk_pub', title: 'PendPriv', content: 'pp', visibility: 'private', status: 'pending' },
      { id: '400006', authorId: author.id, blockId: 'blk_pub', title: 'FoldPriv', content: 'fp', visibility: 'private', status: 'folded' },
      { id: '400007', authorId: author.id, blockId: 'blk_pub', title: 'PendAtt', content: 'pa', visibility: 'public', status: 'pending', mediaIds: ['m_img', 'm_vid'] },
      { id: '400008', authorId: author.id, blockId: 'blk_pub', title: 'PubOk', content: 'ok', visibility: 'public', status: 'published' },
    ]);

    const presignSpy = vi.spyOn(h.storage, 'createPresignedReadUrl');

    const queueAll = await h.req('/api/admin/review-queue?status=all', { cookie: mod.cookie });
    expect(queueAll.status).toBe(200);
    const ids = queueAll.data.items.map((it: any) => it.id);
    expect(ids).toEqual(expect.arrayContaining(['400005', '400006', '400007', '400008']));
    expect(ids).not.toContain('400001');
    expect(ids).not.toContain('400002');
    expect(ids).not.toContain('400003');
    expect(ids).not.toContain('400004');
    // Presigned read URL must NEVER be minted for published private/selected posts' private media
    expect(presignSpy.mock.calls.some(([k]) => k === 'approved/private/secret.png')).toBe(false);

    // FEA-5: media items carry mediaKind, originalName, sizeBytes
    const attRow = queueAll.data.items.find((it: any) => it.id === '400007');
    expect(attRow.media).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'm_img', mediaKind: 'image', originalName: 'photo.png', sizeBytes: 1024, mimeType: 'image/png' }),
        expect.objectContaining({ id: 'm_vid', mediaKind: 'video', originalName: 'lecture-clip.mp4', sizeBytes: 12_345_678, mimeType: 'video/mp4' }),
      ]),
    );

    const queuePub = await h.req('/api/admin/review-queue?status=published', { cookie: mod.cookie });
    const pubIds = queuePub.data.items.map((it: any) => it.id);
    expect(pubIds).toEqual(['400008']);

    const overview = await h.req('/api/admin/overview', { cookie: mod.cookie });
    const ovIds = overview.data.queue.map((q: any) => q.id);
    expect(ovIds).not.toContain('400001');
    expect(ovIds).not.toContain('400002');
    expect(ovIds).not.toContain('400003');
    expect(ovIds).not.toContain('400004');
    expect(ovIds).toEqual(expect.arrayContaining(['400005', '400006', '400007', '400008']));
  });
});

describe('BCT-7: PATCH /api/post combined edit+privatize and non-image safeMime preservation', () => {
  it('allows combined content edit + privatization and preserves video/mp4 Content-Type on moveApprovedObject', async () => {
    const h = await createHarness();
    const author = await h.addUser('bct7_author');

    const origKey = 'approved/public/2026/07/clip.mp4';
    h.storage.putTestObject(origKey, MP4_BYTES, 'video/mp4');
    await h.db.insert(mediaAssets).values({
      id: 'm_bct7_vid',
      uploaderId: author.id,
      r2Key: origKey,
      sha256: '4'.repeat(64),
      mimeType: 'video/mp4',
      mediaKind: 'video',
      originalName: 'clip.mp4',
      sizeBytes: MP4_BYTES.byteLength,
      visibility: 'public',
      status: 'approved',
    });
    await h.db.insert(posts).values({
      id: '500001',
      authorId: author.id,
      blockId: 'blk_pub',
      title: 'Public Video Post',
      content: 'Original body',
      mediaIds: ['m_bct7_vid'],
      visibility: 'public',
      status: 'published',
    });

    const moveSpy = vi.spyOn(h.storage, 'moveApprovedObject');
    const res = await h.req('/api/post', {
      method: 'PATCH',
      cookie: author.cookie,
      body: {
        id: '500001',
        title: 'Edited Private Video Post',
        content: 'Updated body while privatizing',
        visibility: 'private',
      },
    });
    expect(res.status).toBe(200);
    expect(res.data.visibility).toBe('private');
    expect(moveSpy).toHaveBeenCalledWith(origKey, 'private', 'video/mp4');

    const [movedAsset] = await h.db.select().from(mediaAssets).where(eq(mediaAssets.id, 'm_bct7_vid'));
    expect(movedAsset?.visibility).toBe('private');
    expect(movedAsset?.r2Key).toBe('approved/private/2026/07/clip.mp4');
    expect(h.storage.hasObject(origKey)).toBe(false);
    expect(h.storage.hasObject('approved/private/2026/07/clip.mp4')).toBe(true);

    // Attaching an unrelated public media to an already-private post is still rejected with 400
    h.storage.putTestObject('approved/public/2026/07/other.png', PNG_BYTES, 'image/png');
    await h.db.insert(mediaAssets).values({
      id: 'm_bct7_pub_new',
      uploaderId: author.id,
      r2Key: 'approved/public/2026/07/other.png',
      sha256: '5'.repeat(64),
      mimeType: 'image/png',
      mediaKind: 'image',
      sizeBytes: PNG_BYTES.byteLength,
      visibility: 'public',
      status: 'approved',
    });
    const badAttach = await h.req('/api/post', {
      method: 'PATCH',
      cookie: author.cookie,
      body: { id: '500001', mediaIds: ['m_bct7_vid', 'm_bct7_pub_new'] },
    });
    expect(badAttach.status).toBe(400);
  });
});

describe('BCT-8: Root comment deletion cascade & orphan reply exclusion', () => {
  it('updates cached board, tag and whole-thread counts on ban, manual unban and expiration', async () => {
    const h = await createHarness();
    const author = await h.addUser('ban_counts');
    const parentId = '601002';
    const rootId = 'c_00000000000000000013';
    const common = { blockId: 'blk_pub', title: '', status: 'published' as const, content: 'test' };
    await h.db.insert(posts).values([
      { ...common, id: parentId, authorId: h.ownerId, title: 'Thread', commentCount: 2 },
      { ...common, id: '601003', authorId: author.id, title: 'Tagged' },
      { ...common, id: rootId, authorId: author.id, parentId },
      { ...common, id: 'c_00000000000000000014', authorId: h.ownerId, parentId, replyToId: rootId, rootCommentId: rootId },
    ]);
    await syncPostTags(h.db, '601003', ['counted']);
    const checkCounts = async (visible: boolean) => {
      const board = (await h.req('/api/block/list')).data.blocks.find((b: { id: string }) => b.id === 'blk_pub');
      expect(board.postCount).toBe(visible ? 2 : 1);
      const [post] = await h.db.select().from(posts).where(eq(posts.id, parentId));
      expect(post?.commentCount).toBe(visible ? 2 : 0);
      const [tag] = await h.db.select().from(tags).where(eq(tags.slug, 'counted'));
      expect(tag?.postCount).toBe(visible ? 1 : 0);
    };
    const ban = async (isBanned: boolean) => {
      const res = await h.req('/api/admin/users', {
        method: 'PATCH', cookie: h.ownerCookie,
        body: { userId: author.id, isBanned, ...(isBanned ? { banDurationSeconds: 60 } : {}) },
      });
      expect(res.status).toBe(200);
      await checkCounts(!isBanned);
    };
    await checkCounts(true);
    await ban(true);
    await ban(false);
    await ban(true);
    h.advanceMs(61_000);
    await clearExpiredBans(h.db, new Date(h.nowMs()), h.kv);
    await checkCounts(true);
  });

  it('keeps nested replies on legacy threads and refuses replies after the root is hidden', async () => {
    const h = await createHarness();
    const parentId = '601001';
    const rootId = 'c_00000000000000000011';
    const replyToId = 'c_00000000000000000012';
    const common = { authorId: h.ownerId, blockId: 'blk_pub', title: '', status: 'published' as const };
    await h.db.insert(posts).values([
      { ...common, id: parentId, title: 'Thread', content: 'body', commentCount: 2 },
      { ...common, id: rootId, parentId, content: 'root' },
      { ...common, id: replyToId, parentId, replyToId: rootId, content: 'legacy' },
    ]);
    const reply = (content: string) => h.req('/api/post/comments', {
      cookie: h.ownerCookie, body: { postId: parentId, replyToId, content },
    });
    const sent = await reply('新的楼中楼回复');
    expect(sent.status).toBe(200);
    const list = await h.req('/api/post/comments?postId=' + parentId);
    expect(list.data.items[0].replies.map((r: { id: string }) => r.id)).toContain(sent.data.id);
    await h.db.update(posts).set({ status: 'folded' }).where(eq(posts.id, rootId));
    expect((await reply('另一条嵌套回复')).status).toBe(404);
  });

  it('cascades root comment delete to child replies and excludes hidden/folded/banned root replies from counts', async () => {
    const h = await createHarness();
    const u1 = await h.addUser('c_u1');
    const u2 = await h.addUser('c_u2');
    const r1 = await h.addUser('rep_1');
    const r2 = await h.addUser('rep_2');
    const r3 = await h.addUser('rep_3');

    const cRoot1 = 'c_00000000000000000001';
    const cRep1 = 'c_00000000000000000002';
    const cRep2 = 'c_00000000000000000003';
    const cRoot2 = 'c_00000000000000000004';
    const cRep3 = 'c_00000000000000000005';
    const cRoot3 = 'c_00000000000000000006';
    const cRep4 = 'c_00000000000000000007';
    const u3 = await h.addUser('c_u3');

    await h.db.insert(posts).values([
      { id: '600001', authorId: u1.id, blockId: 'blk_pub', title: 'Thread', content: 'body', status: 'published', commentCount: 7 },
      { id: cRoot1, authorId: u1.id, blockId: 'blk_pub', parentId: '600001', title: '', content: 'root 1', status: 'published' },
      { id: cRep1, authorId: u2.id, blockId: 'blk_pub', parentId: '600001', replyToId: cRoot1, rootCommentId: cRoot1, title: '', content: 'reply 1', status: 'published' },
      { id: cRep2, authorId: u1.id, blockId: 'blk_pub', parentId: '600001', replyToId: cRep1, rootCommentId: cRoot1, title: '', content: 'reply 2', status: 'published' },
      { id: cRoot2, authorId: u2.id, blockId: 'blk_pub', parentId: '600001', title: '', content: 'root 2', status: 'published' },
      { id: cRep3, authorId: u1.id, blockId: 'blk_pub', parentId: '600001', replyToId: cRoot2, rootCommentId: cRoot2, title: '', content: 'reply to root 2', status: 'published' },
      { id: cRoot3, authorId: u3.id, blockId: 'blk_pub', parentId: '600001', title: '', content: 'root 3', status: 'published' },
      { id: cRep4, authorId: u1.id, blockId: 'blk_pub', parentId: '600001', replyToId: cRoot3, rootCommentId: cRoot3, title: '', content: 'reply to root 3', status: 'published' },
    ]);

    // Ban root 3 author -> recount & GET /post/comments exclude both cRoot3 and its child cRep4
    await h.db.update(users).set({ isBanned: true, bannedUntil: null }).where(eq(users.id, u3.id));
    await recountParentComments(h.db, '600001', new Date(h.nowMs()));
    expect((await h.db.select().from(posts).where(eq(posts.id, '600001')))[0]?.commentCount).toBe(5);
    expect((await h.req('/api/post/comments?postId=600001')).data.total).toBe(5);

    // Hide root 1 -> commentCount and GET /post/comments total exclude cRoot1, cRep1, cRep2
    expect(
      (await h.req('/api/admin/post-status', { cookie: h.ownerCookie, body: { id: cRoot1, action: 'hide' } })).status,
    ).toBe(200);
    const [pAfterHide] = await h.db.select().from(posts).where(eq(posts.id, '600001'));
    expect(pAfterHide?.commentCount).toBe(2);
    const cListAfterHide = await h.req('/api/post/comments?postId=600001');
    expect(cListAfterHide.data.total).toBe(2);
    expect(cListAfterHide.data.items.map((x: any) => x.id)).toEqual([cRoot2]);

    // Auto-fold root 2 via 3 reports -> commentCount drops to 0 (excludes both cRoot2 and cRep3)
    for (const rep of [r1, r2, r3]) {
      expect(
        (await h.req('/api/report', { cookie: rep.cookie, body: { targetType: 'comment', targetId: cRoot2, reasonCode: 'spam' } })).status,
      ).toBe(200);
    }
    const [pAfterFold] = await h.db.select().from(posts).where(eq(posts.id, '600001'));
    expect(pAfterFold?.commentCount).toBe(0);
    const cListAfterFold = await h.req('/api/post/comments?postId=600001');
    expect(cListAfterFold.data.total).toBe(0);

    // Delete root 1 -> cascades isDeleted=true to cRep1 and cRep2
    expect(
      (await h.req('/api/admin/post-status', { cookie: h.ownerCookie, body: { id: cRoot1, action: 'delete' } })).status,
    ).toBe(200);
    const deletedChildren = await h.db.select({ id: posts.id, isDeleted: posts.isDeleted }).from(posts).where(inArray(posts.id, [cRep1, cRep2]));
    expect(deletedChildren.every((row) => row.isDeleted)).toBe(true);
  });
});

describe('BCT-9: invalid_upload modProvider on failed review media re-verification', () => {
  it('writes modProvider=invalid_upload (never human) so unverified client sha256 cannot poison blocklist', async () => {
    const h = await createHarness();
    const author = await h.addUser('bct9_author');
    const claimedSha = 'e'.repeat(64);
    const evilBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    h.storage.putTestObject('quarantine/poison.png', evilBytes, 'image/png');

    await h.db.insert(mediaAssets).values({
      id: 'm_poison',
      uploaderId: author.id,
      r2Key: 'quarantine/poison.png',
      sha256: claimedSha,
      mimeType: 'image/png',
      mediaKind: 'image',
      sizeBytes: evilBytes.byteLength,
      visibility: 'public',
      status: 'review',
      modProvider: 'object_read_failed',
    });
    await h.db.insert(posts).values({
      id: '700001',
      authorId: author.id,
      blockId: 'blk_pub',
      title: 'Poison test',
      content: 'body',
      mediaIds: ['m_poison'],
      status: 'pending',
    });

    const res = await h.req('/api/admin/post-status', {
      cookie: h.ownerCookie,
      body: { id: '700001', action: 'approve' },
    });
    expect(res.status).toBe(200);
    expect(res.data.status).toBe('pending');

    const [asset] = await h.db.select().from(mediaAssets).where(eq(mediaAssets.id, 'm_poison'));
    expect(asset?.status).toBe('blocked');
    expect(asset?.modProvider).toBe('invalid_upload');
  });
});

describe('BCT-10: Webhook privacy, pending comment approval hooks/mail, 0-count tags, banned tag counts & orphan media cleanup', () => {
  it('gates post.commented on public posts, fires on pending comment approval, hides 0-count tags & reclaims orphan media safely', async () => {
    const hookCalls: Array<{ event: string; data: any }> = [];
    const h = await createHarness({
      fetchFn: async (_input, init) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        hookCalls.push({ event: parsed.event, data: parsed.data });
        return new Response('ok', { status: 200 });
      },
    });

    await h.db.insert(runtimeExtensions).values({
      id: 'ext_cmt',
      name: 'Comment Hook',
      kind: 'webhook',
      enabled: true,
      configJson: { url: 'https://hooks.example.test/cmt', events: ['post.commented'] },
    });

    const author = await h.addUser('bct10_author', {
      name: 'Author10',
      email: 'author10@example.test',
      emailVerified: true,
      emailNotifyReply: true,
    });
    const commenter = await h.addUser('bct10_commenter', { name: 'Commenter10' });
    await h.db.insert(blockMembers).values([
      { blockId: 'blk_priv', userId: author.id, permissions: 3n },
      { blockId: 'blk_priv', userId: commenter.id, permissions: 3n },
    ]);

    await h.db.insert(posts).values([
      { id: '800001', authorId: author.id, blockId: 'blk_pub', title: 'Pub', content: 'pub', visibility: 'public', status: 'published' },
      { id: '800002', authorId: author.id, blockId: 'blk_pub', title: 'Priv', content: 'priv', visibility: 'private', status: 'published' },
      { id: '800003', authorId: author.id, blockId: 'blk_priv', title: 'PrivBlk', content: 'pb', visibility: 'public', status: 'published' },
    ]);

    // 1. Comment on private post & private block post must NOT trigger post.commented webhook
    expect((await h.req('/api/post/comments', { cookie: author.cookie, body: { postId: '800002', content: 'private note' } })).status).toBe(200);
    expect((await h.req('/api/post/comments', { cookie: commenter.cookie, body: { postId: '800003', content: 'priv block cmt' } })).status).toBe(200);
    expect(hookCalls).toHaveLength(0);

    // 2. Comment on public post DOES trigger post.commented webhook
    expect((await h.req('/api/post/comments', { cookie: commenter.cookie, body: { postId: '800001', content: 'public cmt' } })).status).toBe(200);
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]).toMatchObject({ event: 'post.commented', data: { postId: '800001' } });

    // 3. Approving a pending comment on public post fires post.commented + reply email; on private post skips webhook
    const cPendPub = 'c_10000000000000000001';
    const cPendPriv = 'c_10000000000000000002';
    await h.db.insert(posts).values([
      { id: cPendPub, authorId: commenter.id, blockId: 'blk_pub', parentId: '800001', title: '', content: 'pending pub reply', status: 'pending' },
      { id: cPendPriv, authorId: commenter.id, blockId: 'blk_priv', parentId: '800003', title: '', content: 'pending priv reply', status: 'pending' },
    ]);
    const mailBefore = h.mailSender.sent.length;
    expect((await h.req('/api/admin/post-status', { cookie: h.ownerCookie, body: { id: cPendPub, action: 'approve' } })).status).toBe(200);
    expect(hookCalls).toHaveLength(2);
    expect(hookCalls[1]).toMatchObject({ event: 'post.commented', data: { postId: '800001', commentId: cPendPub } });
    expect(h.mailSender.sent.length).toBe(mailBefore + 1);
    expect(h.mailSender.sent.at(-1)?.to).toBe('author10@example.test');

    expect((await h.req('/api/admin/post-status', { cookie: h.ownerCookie, body: { id: cPendPriv, action: 'approve' } })).status).toBe(200);
    expect(hookCalls).toHaveLength(2); // private-block comment does NOT trigger public webhook
    expect(h.mailSender.sent.length).toBe(mailBefore + 2);

    // 4. GET /api/tags filters gt(postCount, 0) & refreshTagCounts respects isNotEffectivelyBannedSql
    await h.req('/api/post', {
      cookie: author.cookie,
      body: { block: 'public-board', title: 'Draft Tagged', content: 'draft body', status: 'draft', tags: ['secret-draft-tag'] },
    });
    const pubTagged = await h.req('/api/post', {
      cookie: author.cookie,
      body: { block: 'public-board', title: 'Pub Tagged', content: 'pub body', status: 'published', tags: ['visible-tag'] },
    });
    expect(pubTagged.status).toBe(200);
    const tagsRes = await h.req('/api/tags');
    const tagSlugs = tagsRes.data.tags.map((t: any) => t.slug);
    expect(tagSlugs).toContain('visible-tag');
    expect(tagSlugs).not.toContain('secret-draft-tag');

    // Ban author -> refreshTagCounts drops visible-tag to 0 -> hidden from GET /api/tags
    await h.db.update(users).set({ isBanned: true, bannedUntil: new Date(h.nowMs() + 3600_000) }).where(eq(users.id, author.id));
    const [visTag] = await h.db.select().from(tags).where(eq(tags.slug, 'visible-tag'));
    await refreshTagCounts(h.db, [visTag!.id], new Date(h.nowMs()));
    expect((await h.req('/api/tags')).data.tags.map((t: any) => t.slug)).not.toContain('visible-tag');

    // Expire timed ban -> refreshTagCounts restores count to 1
    await refreshTagCounts(h.db, [visTag!.id], new Date(h.nowMs() + 7200_000));
    expect((await h.req('/api/tags')).data.tags.map((t: any) => t.slug)).toContain('visible-tag');

    // Unban author for deletion test
    await h.db.update(users).set({ isBanned: false, bannedUntil: null }).where(eq(users.id, author.id));

    // 5. Post deletion reclaims unreferenced approved media without breaking shared, avatar, or poster media
    const orphanKey = 'approved/public/orphan.png';
    const sharedKey = 'approved/public/shared.png';
    const avatarKey = 'approved/public/avatar.png';
    const posterKey = 'approved/public/poster.png';
    for (const k of [orphanKey, sharedKey, avatarKey, posterKey]) {
      h.storage.putTestObject(k, PNG_BYTES, 'image/png');
    }
    await h.db.insert(mediaAssets).values([
      { id: 'm_orphan', uploaderId: author.id, r2Key: orphanKey, sha256: 'a1'.repeat(32), mimeType: 'image/png', sizeBytes: 16, visibility: 'public', status: 'approved' },
      { id: 'm_shared', uploaderId: author.id, r2Key: sharedKey, sha256: 'a2'.repeat(32), mimeType: 'image/png', sizeBytes: 16, visibility: 'public', status: 'approved' },
      { id: 'm_avatar', uploaderId: author.id, r2Key: avatarKey, sha256: 'a3'.repeat(32), mimeType: 'image/png', sizeBytes: 16, visibility: 'public', status: 'approved' },
      { id: 'm_poster', uploaderId: author.id, r2Key: posterKey, sha256: 'a4'.repeat(32), mimeType: 'image/png', sizeBytes: 16, visibility: 'public', status: 'approved' },
    ]);
    await h.db.update(users).set({ avatarUrl: h.storage.getPublicUrl(avatarKey) }).where(eq(users.id, commenter.id));
    await h.req('/api/admin/config', {
      method: 'PUT',
      cookie: h.ownerCookie,
      body: { posterEnabled: true, posterSlides: [{ url: h.storage.getPublicUrl(posterKey)!, link: '' }] },
    });
    await h.db.insert(posts).values([
      {
        id: '800010',
        authorId: author.id,
        blockId: 'blk_pub',
        title: 'To Delete',
        content: 'bye',
        mediaIds: ['m_orphan', 'm_shared', 'm_avatar', 'm_poster'],
        status: 'published',
      },
      {
        id: '800011',
        authorId: author.id,
        blockId: 'blk_pub',
        title: 'Still Live',
        content: 'keep shared',
        mediaIds: ['m_shared'],
        status: 'published',
      },
    ]);

    expect((await h.req('/api/post', { method: 'DELETE', cookie: author.cookie, body: { id: '800010' } })).status).toBe(200);
    // Orphan deleted from both DB and storage
    expect((await h.db.select().from(mediaAssets).where(eq(mediaAssets.id, 'm_orphan')))).toHaveLength(0);
    expect(h.storage.hasObject(orphanKey)).toBe(false);
    // Shared, avatar, and poster media preserved in both DB and storage
    for (const [mid, key] of [['m_shared', sharedKey], ['m_avatar', avatarKey], ['m_poster', posterKey]] as const) {
      expect((await h.db.select().from(mediaAssets).where(eq(mediaAssets.id, mid)))).toHaveLength(1);
      expect(h.storage.hasObject(key)).toBe(true);
    }
  });
});

describe('BCT-11: POST /api/admin/extensions/:id/test delivers strictly to target :id', () => {
  it('delivers only to the targeted extension even when disabled or subscribed to another event', async () => {
    const calledUrls: string[] = [];
    const h = await createHarness({
      fetchFn: async (input) => {
        calledUrls.push(String(input));
        return new Response('ok', { status: 200 });
      },
    });

    await h.db.insert(runtimeExtensions).values([
      {
        id: 'ext_target',
        name: 'Target Disabled Report Hook',
        kind: 'webhook',
        enabled: false,
        configJson: { url: 'https://hooks.example.test/target', events: ['report.created'] },
      },
      {
        id: 'ext_other',
        name: 'Other Enabled Publish Hook',
        kind: 'webhook',
        enabled: true,
        configJson: { url: 'https://hooks.example.test/other', events: ['post.published'] },
      },
    ]);

    const res = await h.req('/api/admin/extensions/ext_target/test', {
      method: 'POST',
      cookie: h.ownerCookie,
      body: {},
    });
    expect(res.status).toBe(200);
    expect(calledUrls).toEqual(['https://hooks.example.test/target']);
    expect(res.data.extension.lastStatus).toBe('http_200');

    const [otherRow] = await h.db.select().from(runtimeExtensions).where(eq(runtimeExtensions.id, 'ext_other'));
    expect(otherRow?.lastTriggeredAt).toBeNull();
  });
});

describe('BC-8 (context.ts) & FC-6 (drafts search)', () => {
  it('counts expired timed-ban users in loadBlocksWithPostCounts and recountParentComments while excluding active bans', async () => {
    const h = await createHarness();
    const now = new Date(h.nowMs());
    const expiredUser = await h.addUser('u_ban_expired', {
      isBanned: true,
      bannedUntil: new Date(h.nowMs() - 60_000),
    });
    const activeBanUser = await h.addUser('u_ban_active', {
      isBanned: true,
      bannedUntil: new Date(h.nowMs() + 60_000),
    });

    await h.db.insert(posts).values([
      { id: '900001', authorId: expiredUser.id, blockId: 'blk_pub', title: 'Expired ban post', content: 'ok', status: 'published', visibility: 'public' },
      { id: '900002', authorId: activeBanUser.id, blockId: 'blk_pub', title: 'Active ban post', content: 'no', status: 'published', visibility: 'public' },
      { id: 'c_exp', authorId: expiredUser.id, blockId: 'blk_pub', parentId: '900001', title: '', content: 'c1', status: 'published' },
      { id: 'c_act', authorId: activeBanUser.id, blockId: 'blk_pub', parentId: '900001', title: '', content: 'c2', status: 'published' },
    ]);

    const blocksSummary = await loadBlocksWithPostCounts(h.db, null, now);
    const pubBlock = blocksSummary.find((b) => b.id === 'blk_pub');
    expect(pubBlock?.postCount).toBe(1);

    await recountParentComments(h.db, '900001', now);
    const [parent] = await h.db.select().from(posts).where(eq(posts.id, '900001'));
    expect(parent?.commentCount).toBe(1);
  });

  it('filters and sorts drafts before pagination', async () => {
    const h = await createHarness();
    const author = await h.addUser('fc6_author');

    await h.db.insert(posts).values([
      { id: '910001', authorId: author.id, blockId: 'blk_pub', title: 'Alpha Rust Draft', content: 'borrow checker notes', status: 'draft', viewCount: 11 },
      { id: '910002', authorId: author.id, blockId: 'blk_pub', title: 'Beta Python Draft', content: 'asyncio guide', status: 'draft', likeCount: 4 },
    ]);

    const res = await h.req('/api/post?drafts=1&q=Rust', { cookie: author.cookie });
    expect(res.status).toBe(200);
    expect(res.data.items.map((p: any) => p.id)).toEqual(['910001']);
    const firstDraft = async (sort: string) => (await h.req('/api/post?drafts=1&limit=1&sort=' + sort, {
      cookie: author.cookie,
    })).data.items[0].id;
    expect(await firstDraft('likes')).toBe('910002');
    expect(await firstDraft('views')).toBe('910001');
  });
});
