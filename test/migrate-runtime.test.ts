import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createPgliteDb, extractRows } from '@server/db/client';
import {
  isKnownMigrationApplied,
  reconcileBaselineMigrations,
  resolveMigrationsFolder,
} from '../scripts/migrate-runtime';

interface JournalFile {
  entries: Array<{ idx: number; tag: string; when: number }>;
}

function readJournalEntries() {
  const raw = readFileSync(resolve(resolveMigrationsFolder(), 'meta/_journal.json'), 'utf8');
  return (JSON.parse(raw) as JournalFile).entries.slice().sort((a, b) => a.idx - b.idx);
}

describe('scripts/migrate-runtime.ts baseline coverage (P1-15)', () => {
  it('detects every journal migration (including 0019-0021) on a schema-initialized DB', async () => {
    const h = await createPgliteDb({ applySchema: true });
    try {
      const entries = readJournalEntries();
      expect(entries.length).toBeGreaterThanOrEqual(21);

      for (const entry of entries) {
        const applied = await isKnownMigrationApplied(h.db, entry.tag);
        expect(applied, `expected ${entry.tag} to be detected as applied`).toBe(true);
      }

      const baseline = await reconcileBaselineMigrations(h.db, resolveMigrationsFolder());
      expect(baseline.baselined).toBe(entries.length);
      expect(baseline.tags).toEqual(entries.map((e) => e.tag));

      const rows = extractRows<{ cnt?: number }>(
        await h.db.execute(sql`SELECT COUNT(*)::int AS cnt FROM "drizzle"."__drizzle_migrations"`),
      );
      expect(Number(rows[0]?.cnt ?? 0)).toBe(entries.length);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('returns false for unknown tags and detects missing 0021 nullable constraint', async () => {
    const h = await createPgliteDb({ applySchema: true });
    try {
      expect(await isKnownMigrationApplied(h.db, '9999_nonexistent')).toBe(false);
      expect(await isKnownMigrationApplied(h.db, '0019_game_level_devil')).toBe(true);
      expect(await isKnownMigrationApplied(h.db, '0020_christmas')).toBe(true);
      expect(await isKnownMigrationApplied(h.db, '0021_tree_guests')).toBe(true);

      // Re-imposing NOT NULL on toy_wishes.sender_id must fail the 0021 probe
      await h.db.execute(sql`ALTER TABLE toy_wishes ALTER COLUMN sender_id SET NOT NULL`);
      expect(await isKnownMigrationApplied(h.db, '0021_tree_guests')).toBe(false);

      // Dropping toy_wish_guest index also fails the 0021 probe even once nullable is restored
      await h.db.execute(sql`ALTER TABLE toy_wishes ALTER COLUMN sender_id DROP NOT NULL`);
      await h.db.execute(sql`DROP INDEX toy_wish_guest`);
      expect(await isKnownMigrationApplied(h.db, '0021_tree_guests')).toBe(false);
    } finally {
      await h.close();
    }
  }, 60_000);

  it('does not record baseline entries on a completely empty database', async () => {
    const h = await createPgliteDb({ applySchema: false });
    try {
      const baseline = await reconcileBaselineMigrations(h.db, resolveMigrationsFolder());
      expect(baseline.baselined).toBe(0);
      expect(baseline.tags).toEqual([]);
    } finally {
      await h.close();
    }
  }, 60_000);
});

it('repairs old tag counts once and recognizes the publication feed indexes', async () => {
  const h = await createPgliteDb({ applySchema: true });
  try {
    const tag = '0024_publication_feed_tags';
    await h.client.exec(`DROP INDEX idx_tags_lower_name;
      INSERT INTO tags (id, name, slug, post_count) VALUES ('unused', 'Unused', 'unused', 9);`);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(false);
    const migration = readFileSync(resolve(resolveMigrationsFolder(), tag + '.sql'), 'utf8');
    await h.client.exec(migration);
    await h.client.exec(migration);
    expect(await isKnownMigrationApplied(h.db, tag)).toBe(true);
    expect((await h.client.query('SELECT post_count FROM tags')).rows).toEqual([{ post_count: 0 }]);
  } finally { await h.close(); }
});
