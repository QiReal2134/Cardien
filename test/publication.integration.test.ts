import { afterEach, describe, expect, it } from 'vitest';
import { GXSC_INSTALLED } from '@shared/plugins';
import { eq } from 'drizzle-orm';
import { createApp } from '@server/app';
import { createPgliteDb, type PgliteDbHandle } from '@server/db/client';
import { mediaAssets, posts, publicationOutbox, users } from '@server/db/schema';
import { getPublicationBacklog, publishDueScheduledPosts } from '@server/services/blog-helpers';
import { retryPublications } from '@server/services/publication';
import { MemoryMailSender } from '@server/services/mailer';
import { MemoryStorageService } from '@server/services/storage-r2';

const origin = 'https://demo.example.test';
const setup = 'a'.repeat(48);
let handle: PgliteDbHandle;
afterEach(async () => { await handle?.close(); });

async function fixture() {
  handle = await createPgliteDb({ applySchema: true });
  const { db } = handle;
  let now = Date.UTC(2026, 5, 2, 10);
  const mailSender = new MemoryMailSender();
  let cookie = '';
  const received: string[] = [];
  const jobs: Promise<unknown>[] = [];
  const fetchFn: typeof fetch = async (_, init) => {
    received.push(JSON.parse(String(init?.body)).event);
    return new Response('ok');
  };
  const app = createApp({
    db, storage: new MemoryStorageService(), mailSender, schedulerEnabled: true, fetchFn,
    waitUntil: task => jobs.push(task), now: () => now,
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, SETUP_TOKEN: setup, IP_RATE_LIMIT: 500 },
  });
  async function request(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
    const res = await app.request(origin + '/api/' + path, {
      method,
      headers: {
        Origin: origin, Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json',
        'EO-Connecting-IP': '203.0.113.88', 'x-setup-token': setup,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (path === 'auth/login') cookie = res.headers.get('set-cookie')?.split(';')[0] || '';
    const data = await res.json();
    expect(res.status, JSON.stringify(data?.error)).toBe(200);
    await Promise.all(jobs.splice(0));
    return data.data;
  }
  await request('setup/initialize', {
    siteMode: 'forum', siteName: 'Demo', adminUsername: 'owner', adminPassword: 'DemoOwner42!',
  });
  await request('auth/login', { account: 'owner', password: 'DemoOwner42!' });
  await request('admin/config', { moderationMode: 'normal' }, 'PUT');
  await request('admin/blocks', { slug: 'tech', name: 'Tech' });
  await request('admin/extensions', {
    name: 'Hook', kind: 'webhook', enabled: true,
    config: { url: 'https://hooks.example.test/events', events: ['post.published', 'report.created'] },
  });
  await request('admin/forbidden-words', { word: 'reviewtrigger', category: 'spam', action: 'review', enabled: true });
  const create = (title: string, fields = {}) => request('post', {
    block: 'tech', title, content: 'Content ' + title, tags: ['sample'], ...fields,
  });
  const patch = (id: string, fields: object) => request('post', { id, ...fields }, 'PATCH');
  const approve = (id: string) => request('admin/post-status', { id, action: 'approve' });
  const schedule = () => ({ status: 'scheduled', scheduledAt: new Date(now + 60_000).toISOString() });
  const opts = () => ({ now: new Date(now), siteOrigin: origin, mailSender, fetchFn });
  const tick = () => publishDueScheduledPosts(db, opts());
  const advance = (ms = 120_000) => { now += ms; };
  return { request, create, patch, approve, schedule, advance, tick, db, received, opts, mailSender };
}

describe('Publication lifecycle', () => {
  it('preserves the latest metadata and mixed media across a title-only PATCH', async () => {
    const { create, patch, request, db } = await fixture();
    const [owner] = await db.select({ id: users.id }).from(users);
    const mediaIds = ['audio-first', 'image-second'];
    await db.insert(mediaAssets).values(mediaIds.map((id, i) => ({
      id, uploaderId: owner!.id, status: 'approved' as const, r2Key: 'public/' + id,
      sha256: String(i).repeat(64), sizeBytes: 100,
      mediaKind: i === 0 ? 'audio' as const : 'image' as const,
      mimeType: i === 0 ? 'audio/mpeg' : 'image/png',
    })));
    const article = await create('Initial title');
    const customSeo = { canonicalUrl: 'https://example.test/original', metaTitle: 'New metadata' };
    await patch(article.id, { customSeo, tags: ['Machine Learning'], mediaIds });
    await patch(article.id, { title: 'Revised title' });
    const { post } = await request('post?id=' + article.id);
    expect(post).toMatchObject({ title: 'Revised title', customSeo, mediaIds });
    expect(post.tags).toHaveLength(1);
    expect(post.tags[0].name).toBe('Machine Learning');
  });

  it('publishes once per article across direct, draft, scheduled and moderator paths', async () => {
    const { request, create, patch, approve, schedule, advance, tick, db, received, opts, mailSender } = await fixture();
    await handle.client.exec("insert into email_subscriptions(id,email,unsubscribe_token) values ('a','a@example.test','a')");
    const draft = await create('Cloud draft', { status: 'draft' });
    expect((await patch(draft.id, { title: 'Still a draft' })).status).toBe('draft');
    expect((await patch(draft.id, { status: 'published' })).status).toBe('published');
    expect((await patch(draft.id, { title: 'Still a draft' })).status).toBe('published');
    expect((await patch(draft.id, { status: 'draft' })).status).toBe('draft');
    expect((await patch(draft.id, { status: 'published' })).status).toBe('published');
    const direct = await create('Direct release');
    expect(direct.status).toBe('published');
    const timed = await create('Due soon', schedule());
    expect((await patch(timed.id, { title: 'Changed schedule title' })).status).toBe('scheduled');
    const held = await create('reviewtrigger one', schedule());
    const late = await create('reviewtrigger two', schedule());
    expect(held.status).toBe('pending');
    expect((await approve(held.id)).status).toBe('scheduled');
    const cancelled = await create('Cancelled', schedule());
    await patch(cancelled.id, { status: 'draft' });
    advance();
    await request('post');
    expect((await getPublicationBacklog(db, opts().now)).count).toBe(2);
    expect(await tick()).toBe(2);
    expect(await tick()).toBe(0);
    expect((await approve(late.id)).status).toBe('published');
    expect((await request('post?id=' + late.id)).post.scheduledAt).toBeNull();
    expect((await request('post?id=' + timed.id)).post.scheduledAt).toBeNull();
    expect((await request('tags')).tags[0].postCount).toBe(5);
    await retryPublications(db, opts());
    expect(received).toEqual(Array(5).fill('post.published'));
    expect(mailSender.sent).toHaveLength(5);
    expect((await db.select().from(publicationOutbox)).filter(j => j.completedAt)).toHaveLength(5);
    await request('post', { id: direct.id }, 'DELETE');
    expect((await request('tags')).tags[0].postCount).toBe(4);
    await db.insert(users).values({ id: 'other', username: 'other', name: 'Other', passwordHash: 'unused' });
    await db.insert(posts).values({ id: '123456789012', authorId: 'other', content: 'Other article' });
    await request('report', { targetId: '123456789012', targetType: 'post', reasonCode: 'spam' });
    expect(received.at(-1)).toBe('report.created');
  });

  it('retains a media hold, ignores deleted, archived and postponed posts, retries only failed recipients', async () => {
    const { create, db, patch, advance, schedule, tick, opts, received, mailSender } = await fixture();
    const [owner] = await db.select({ id: users.id }).from(users);
    await db.insert(mediaAssets).values({
      id: 'asset', uploaderId: owner!.id, status: 'review', r2Key: 'quarantine/a', sha256: 'a'.repeat(64),
      sizeBytes: 100, mimeType: 'image/png',
    });
    const media = await create('Media', { ...schedule(), mediaIds: ['asset'] });
    expect(media.status).toBe('pending');
    const later = await create('Later', schedule());
    const deleted = await create('Deleted', schedule());
    const archived = await create('Archived', schedule());
    await db.update(posts).set({ isDeleted: true }).where(eq(posts.id, deleted.id));
    await db.update(posts).set({ isArchived: true }).where(eq(posts.id, archived.id));
    advance();
    await patch(later.id, schedule());
    expect(await tick()).toBe(0);
    await handle.client.exec("insert into email_subscriptions(id,email,unsubscribe_token) values ('a','a@example.test','a'),('b','b@example.test','b')");
    const send = mailSender.send.bind(mailSender);
    mailSender.send = async msg => {
      if (msg.to === 'a@example.test') throw new Error('Test failure');
      return send(msg);
    };
    advance();
    expect(await tick()).toBe(1);
    mailSender.send = send;
    advance();
    await retryPublications(db, opts());
    expect(received).toEqual(['post.published']);
    expect(mailSender.sent.map(m => m.to)).toEqual(['b@example.test', 'a@example.test']);
  });

  it('paginates 501 tied timestamps and sends beyond the first 500 subscribers', async () => {
    const { create, request, mailSender } = await fixture();
    await handle.client.exec(`
      insert into email_subscriptions(id,email,unsubscribe_token)
        select i::text, i::text||'@example.test', i::text from generate_series(1,501) i;
      insert into posts(id,author_id,title,content,series_name)
        select i::text,(select id from users limit 1),'title '||i,'content '||i,'Series' from generate_series(1,501) i;
    `);
    for (const route of ['series', 'archives']) {
      const first = await request(route + '?limit=500');
      const last = await request(route + '?cursor=' + first.nextCursor);
      expect(first.totalPosts ?? first.series[0].count).toBe(501);
      expect(last.nextCursor).toBeNull();
      const ids = [...first[route][0].items, ...last[route][0].items].map(item => item.id);
      expect(new Set(ids).size).toBe(501);
    }
    // Only the trimmed name appears on this page. Its count still uses all exact matches.
    await handle.client.exec(`UPDATE posts SET series_name =
      CASE id WHEN '1' THEN ' Series ' WHEN '10' THEN ' ' WHEN '100' THEN 'Other' ELSE 'Series' END`);
    const page = await request('series?limit=2');
    expect(page.series).toMatchObject([{ name: 'Series', count: 498, items: [{ id: '1' }] }]);
    expect(page.nextCursor).toBeTruthy();
    await create('Distribution');
    expect(new Set(mailSender.sent.map(m => m.to)).size).toBe(501);
  });
});

it('uses publication time for latest and keeps colliding tags independent across board changes', async () => {
  const { create, patch, request, advance } = await fixture();
  const draft = await create('Old draft', { status: 'draft', tags: ['C++'] });
  advance();
  const immediate = await create('Immediate', { tags: ['C#'] });
  advance();
  await patch(draft.id, { status: 'published' });
  const feed = (await request('post?sort=latest')).items;
  expect(feed.map((p: { id: string }) => p.id)).toEqual([draft.id, immediate.id]);
  expect(feed[0].publishedAt).toBe((await request('archives')).archives[0].items[0].createdAt);
  const post = (await request('post?id=' + immediate.id)).post;
  expect(post.tags[0].name).toBe('C#');
  expect(post.tags[0].slug).not.toBe(feed[0].tags[0].slug);
  const named = await request('tags', { name: 'C#', description: 'language' });
  expect(named.tag.id).toBe(post.tags[0].id);
  for (const isPrivate of [true, false]) {
    await request('admin/blocks', { id: post.blockId, isPrivate }, 'PATCH');
    const counts = (await request('tags')).tags.map((tag: { postCount: number }) => tag.postCount);
    expect(counts).toEqual(isPrivate ? [] : [1, 1]);
  }
});

it('keeps sub-millisecond message cursors exact in both directions', async () => {
  const { request, db } = await fixture();
  const [owner] = await db.select().from(users);
  await db.insert(users).values({ id: 'peer', username: 'peer', name: 'Peer', passwordHash: 'unused' });
  await handle.client.query(`insert into direct_messages(id,sender_id,recipient_id,content,created_at) values
    ('message01','peer',$1,'earlier','2026-05-01T00:00:00.123400Z'),
    ('message02','peer',$1,'later','2026-05-01T00:00:00.123800Z')`, [owner!.id]);
  const { items } = await request('messages/with/peer');
  const anchor = items[1];
  const after = await request(`messages/with/peer?after=${anchor.createdAt}&afterId=${anchor.id}`);
  const before = await request(`messages/with/peer?before=${anchor.createdAt}&beforeId=${anchor.id}`);
  expect(after.items).toEqual([]);
  expect(before.items).toMatchObject([{ id: 'message01' }]);
});

if (GXSC_INSTALLED) {
  it('reverses an actual first award on deletion even after withdrawal, only once', async () => {
    const { create, patch, request, db } = await fixture();
    const exp = async () => (await db.select({ exp: users.exp }).from(users))[0]!.exp;
    const start = await exp();
    const p = await create('Withdraw first');
    expect(await exp()).toBeGreaterThan(start);
    await patch(p.id, { status: 'draft' });
    for (const id of [p.id, p.id, (await create('Never published', { status: 'draft' })).id]) {
      await request('post', { id }, 'DELETE');
      expect(await exp()).toBe(start);
    }
  });

  it('starts poll durations once at actual publication, including old scheduled clients', async () => {
    const { create, request, tick, advance, opts, patch } = await fixture();
    const day = 86400000;
    const now = opts().now.getTime();
    const pollOptions = ['morning', 'evening'];
    const p = await create('When to meet', { status: 'scheduled', scheduledAt: new Date(now + 2 * day).toISOString(),
      pollOptions, pollExpiresAt: new Date(now + day).toISOString() });
    const draft = await create('Draft poll', { status: 'draft', pollOptions, pollDurationHours: 24 });
    advance(3 * day);
    await tick();
    await patch(draft.id, { status: 'published' });
    const deadline = new Date(opts().now.getTime() + day).toISOString();
    for (const id of [p.id, draft.id]) expect((await request('post?id=' + id)).post.poll.expiresAt).toBe(deadline);
    advance();
    await patch(draft.id, { status: 'draft' });
    await patch(draft.id, { status: 'published' });
    expect((await request('post?id=' + draft.id)).post.poll.expiresAt).toBe(deadline);
  });
}
