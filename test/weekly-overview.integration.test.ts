import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { createApp } from '@server/app';
import { createPgliteDb } from '@server/db/client';
import { SITE_CONFIG_KEY } from '@server/db/queries/config';
import { blocks, posts, sessions, siteConfig, users } from '@server/db/schema';
import { exportDatabaseBackup } from '@server/services/backup';
import { randomToken, sha256Hex } from '@server/services/password';
import { MemoryKvStore } from '@server/services/cache-kv';
import { MemoryStorageService } from '@server/services/storage-r2';
import { ADMIN_PERMISSIONS, ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS } from '@shared/permissions';
import { isKnownMigrationApplied } from '../scripts/migrate-runtime';

it('upgrades existing accounts without fabricating earlier visits', async () => {
  const h = await createPgliteDb({ applySchema: true });
  try {
    const tag = '0025_user_return_date';
    await h.client.exec(`ALTER TABLE users DROP COLUMN last_return_date;
      INSERT INTO users(id, name, username, password_hash) VALUES ('old', 'old', 'old', 'unused')`);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(false);
    const migration = readFileSync(`drizzle/${tag}.sql`, 'utf8');
    await h.client.exec(migration);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(true);
    expect((await h.db.select().from(users))[0].lastReturnDate).toBeNull();
    await h.db.update(users).set({ lastReturnDate: '2026-01-25' });
    await h.client.exec(migration);
    const backup = await exportDatabaseBackup(h.db, { id: 'old', name: 'old' });
    expect(backup.tables.users[0]).toMatchObject({ lastReturnDate: '2026-01-25' });
  } finally {
    await h.close();
  }
});

it('counts registrations, invited members, distinct publishers and signed-in returns over seven Shanghai dates', async () => {
  const h = await createPgliteDb({ applySchema: true });
  const { db } = h;
  const origin = 'https://weekly.example.test';
  let now = Date.parse('2026-01-31T16:05:00Z'); // 2 月 1 日，上海时间
  const start = new Date('2026-01-25T16:00:00Z');
  const before = new Date(start.getTime() - 1);
  const pending: Promise<unknown>[] = [];
  const app = createApp({
    db, kv: new MemoryKvStore(), storage: new MemoryStorageService(),
    env: { NODE_ENV: 'production', SITE_ORIGIN: origin, IP_RATE_LIMIT: 500 },
    now: () => now, waitUntil: promise => pending.push(promise),
  });

  async function addUser(id: string, createdAt: Date, extra: Partial<typeof users.$inferInsert> = {}) {
    await db.insert(users).values({
      id, name: id, username: id, passwordHash: 'unused',
      permissions: DEFAULT_USER_PERMISSIONS, createdAt, ...extra,
    });
    const token = randomToken();
    await db.insert(sessions).values({
      id, userId: id, tokenHash: sha256Hex(token), createdAt,
      expiresAt: new Date('2026-02-20T00:00:00Z'),
    });
    return `cardien_session=${token}`;
  }
  async function request(path: string, cookie: string) {
    const res = await app.request(origin + path, { headers: {
      Cookie: cookie, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'EO-Connecting-IP': '203.0.113.5',
    } });
    await Promise.all(pending.splice(0));
    return { status: res.status, body: await res.json() };
  }
  const overview = async (cookie: string) => (await request('/api/admin/overview', cookie)).body.data.weekly;
  try {
    await db.insert(siteConfig).values({ key: SITE_CONFIG_KEY, initialized: true, value: { siteMode: 'forum' } });
    const owner = await addUser('owner', before, { role: 'super_admin', permissions: ALL_PERMISSIONS });
    const admin = await addUser('admin', before, { role: 'admin', permissions: ADMIN_PERMISSIONS });
    const old = await addUser('old', before, { invitedBy: 'owner', lastReturnDate: '2026-01-25' });
    const invited = await addUser('invited', start, { invitedBy: 'owner' });
    const fresh = await addUser('fresh', new Date(now));
    const blocked = await addUser('blocked', before, { permissions: 0n });
    await db.insert(blocks).values({ id: 'closed', slug: 'closed', name: 'closed', isPrivate: true });
    const root = { id: 'root', authorId: 'invited', content: '校园', createdAt: start };
    await db.insert(posts).values([
      root,
      { ...root, id: 'repeat', isAnonymous: true },
      { ...root, id: 'delayed', authorId: 'old', createdAt: before, publishedAt: start },
      { ...root, id: 'private', authorId: 'owner', blockId: 'closed' },
      { ...root, id: 'old', authorId: 'fresh', createdAt: before },
      { ...root, id: 'reply', authorId: 'fresh', parentId: 'root' },
      { ...root, id: 'draft', authorId: 'fresh', status: 'draft' },
      { ...root, id: 'deleted', authorId: 'fresh', isDeleted: true },
      { ...root, id: 'archived', authorId: 'fresh', isArchived: true },
    ]);

    expect((await request('/api/admin/overview', fresh)).status).toBe(403);
    await request('/api/bootstrap', fresh);
    await request('/api/bootstrap', blocked);
    await request('/api/bootstrap', '');
    const baseline = {
      startDate: '2026-01-26', endDate: '2026-02-01',
      newUsers: 2, invitedUsers: 1, postingUsers: 3, returningUsers: 0,
    };
    expect(await overview(owner)).toEqual(baseline);
    expect(await overview(admin)).toEqual({ ...baseline, postingUsers: 2 });

    const visit = await request('/api/bootstrap', invited);
    expect(visit.status).toBe(200);
    expect(visit.body.user).not.toHaveProperty('lastReturnDate');
    const record = () => db.select({ date: users.lastReturnDate, version: sql<string>`xmin::text` })
      .from(users).where(eq(users.id, 'invited'));
    const first = await record();
    expect(first[0].date).toBe('2026-02-01');
    await request('/api/bootstrap', invited);
    expect(await record()).toEqual(first);
    await request('/api/bootstrap', old);
    expect(await overview(owner)).toEqual({ ...baseline, returningUsers: 2 });

    now = Date.parse('2026-02-01T16:00:00Z');
    await request('/api/bootstrap', fresh);
    expect(await overview(owner)).toEqual({
      startDate: '2026-01-27', endDate: '2026-02-02',
      newUsers: 1, invitedUsers: 0, postingUsers: 0, returningUsers: 3,
    });
    now = Date.parse('2026-02-07T16:00:00Z');
    expect((await overview(owner)).returningUsers).toBe(1);
  } finally {
    await h.close();
  }
});
