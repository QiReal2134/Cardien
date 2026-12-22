import { describe, expect, it } from 'vitest';
import { getTableName, sql } from 'drizzle-orm';
import { readFileSync } from 'node:fs';
import { createPgliteDb } from '../server/db/client';
import { schema as s } from '../server/db/schema';
import { excludedBackupTables, streamDatabaseBackup } from '../server/services/backup';

describe('business export and upgrade', () => {
  it('covers every registered table or explicitly excludes it, and restores content relationships', async () => {
    const handle = await createPgliteDb({ applySchema: true });
    const { db } = handle;
    try {
      await db.insert(s.users).values({ id: 'u', username: 'owner', name: 'owner', passwordHash: 'REDACT_ME' });
      await db.insert(s.posts).values({ id: 'p', authorId: 'u', content: 'body' });
      await db.insert(s.tags).values({ id: 't', slug: 'test', name: 'test' });
      await db.insert(s.postTags).values({ postId: 'p', tagId: 't' });
      await db.insert(s.postRevisions).values({ id: 'r', postId: 'p', content: 'old', version: 1 });
      await db.insert(s.customPages).values({ id:'page', title:'about', content:'about us', slug:'about' });
      await db.insert(s.runtimeExtensions).values([
        { id:'hook', name:'hook', kind:'webhook', configJson:{ secret:'REDACT_ME', url:'REDACT_ME', events:['post.published'] } },
        { id:'widget', name:'widget', kind:'widget', configJson:{ content:'hello' } },
      ]);
      await db.insert(s.emailSubscriptions).values({ id:'sub', email:'a@example.org', unsubscribeToken:'REDACT_ME' });
      const stream = await streamDatabaseBackup(db, { id: 'u', name: 'owner' }, { pageSize: 1 });
      const raw = await new Response(stream).text();
      expect(raw).not.toContain('REDACT_ME');
      const { tables } = JSON.parse(raw);
      const exported = Object.keys(tables);
      const excluded = excludedBackupTables.map(k => getTableName(s[k]));
      expect([...exported, ...excluded].sort()).toEqual(Object.values(s).map(t => getTableName(t)).sort());
      expect(tables.runtime_extensions.map((r: {configJson: unknown}) => r.configJson)).toMatchObject([
        {events:['post.published']}, {content:'hello'},
      ]);
      expect(tables.email_subscriptions[0].email).toBe('a@example.org');
      // Round-trip JSON through empty business tables, including timestamps and foreign keys.
      await db.execute(sql`TRUNCATE custom_pages, post_revisions, post_tags, tags, posts CASCADE`);
      const rows = (name: string) => tables[name].map((r: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(r).map(([k,v]) =>
          [k, k.endsWith('At') && typeof v === 'string' ? new Date(v) : v])));
      await db.insert(s.posts).values(rows('posts'));
      await db.insert(s.tags).values(rows('tags'));
      await db.insert(s.postTags).values(rows('post_tags'));
      await db.insert(s.postRevisions).values(rows('post_revisions'));
      await db.insert(s.customPages).values(rows('custom_pages'));
      expect(await db.select().from(s.postTags)).toEqual([{postId:'p',tagId:'t'}]);
      expect(await db.select().from(s.postRevisions)).toMatchObject([{postId:'p',content:'old'}]);
      expect(await db.select().from(s.customPages)).toMatchObject([{slug:'about',content:'about us'}]);
    } finally { await handle.close(); }
  });

  it('migrates legacy schedules once without replaying old publication events', async () => {
    const handle = await createPgliteDb({ applySchema: true });
    const { db } = handle;
    try {
      await db.execute(sql`DROP TABLE publication_outbox`);
      await db.insert(s.users).values({id:'u', username:'owner', name:'owner', passwordHash:'test'});
      const scheduledAt = new Date();
      await db.insert(s.posts).values([
        {id:'p', authorId:'u', status:'published', content:'old', scheduledAt},
        {id:'q', authorId:'u', status:'scheduled', content:'review', scheduledAt},
        {id:'r', authorId:'u', status:'scheduled', content:'clean', scheduledAt},
      ]);
      await db.insert(s.moderationLogs).values({id:'m', targetType:'post',targetId:'q',stage:'local_ac',decision:'review'});
      const source = readFileSync('drizzle/0023_publication_outbox.sql', 'utf8');
      for (let n = 0; n < 2; n++) {
        for (const statement of source.split('--> statement-breakpoint')) await db.execute(sql.raw(statement));
      }
      expect(await db.select().from(s.posts).orderBy(s.posts.id)).toMatchObject([
        {id:'p',publishedAt:expect.any(Date),scheduledAt:null},
        {id:'q',status:'pending',scheduledAt}, {id:'r',status:'scheduled',scheduledAt},
      ]);
      expect(await db.select().from(s.publicationOutbox)).toEqual([]);
    } finally { await handle.close(); }
  });
});
