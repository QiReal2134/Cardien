import { describe, expect, it } from 'vitest';
import { createPgliteDb } from '../server/db/client';
import { postLikes, toyChallenges, toyQuizzes, toyTransfers, users } from '../server/db/schema';
import {
  exportDatabaseBackup,
  formatBackupFilename,
  serializeBackupJson,
  streamDatabaseBackup,
  type BackupPayload,
} from '../server/services/backup';
import { hashPassword } from '../server/services/password';

describe('backup service', () => {
  it('formats Shanghai timestamped backup filename', () => {
    // 2026-06-15T00:05:09Z -> 2026-06-15 08:05:09 Asia/Shanghai
    const ts = Date.UTC(2026, 5, 15, 0, 5, 9);
    expect(formatBackupFilename(ts)).toBe('cardien-backup-20260615-080509.json');
  });

  it('serializes BigInt and Uint8Array fields safely', () => {
    const payload: BackupPayload = {
      format: 'cardien-backup-v1',
      appVersion: '2.12.0',
      exportedAt: '2026-06-15T00:05:09.000Z',
      exportedBy: { id: 'u_admin', name: '站长' },
      counts: { users: 1 },
      tables: {
        users: [
          {
            id: 'u_admin',
            permissions: 274877906943n,
            raw: new Uint8Array([1, 2, 3]),
          },
        ],
      },
    };

    const json = serializeBackupJson(payload);
    const parsed = JSON.parse(json) as {
      format: string;
      tables: { users: Array<{ id: string; permissions: string; raw: string }> };
    };

    expect(parsed.format).toBe('cardien-backup-v1');
    expect(parsed.tables.users[0]?.permissions).toBe('274877906943');
    expect(parsed.tables.users[0]?.raw).toBe('AQID');
  });

  it('exports tables in bounded chunks including persistent toy_* tables and excluding toy_transfers', async () => {
    const handle = await createPgliteDb({ applySchema: true });
    try {
      const pwHash = await hashPassword('Pass1234!');
      const now = new Date(Date.UTC(2026, 5, 15, 0, 5, 9));
      await handle.db.insert(users).values([
        { id: 'u1', username: 'u1', name: 'U1', passwordHash: pwHash, createdAt: now, updatedAt: now },
        { id: 'u2', username: 'u2', name: 'U2', passwordHash: pwHash, createdAt: now, updatedAt: now },
        { id: 'u3', username: 'u3', name: 'U3', passwordHash: pwHash, createdAt: now, updatedAt: now },
      ]);
      await handle.db.insert(toyQuizzes).values({
        id: 'q1',
        code: 'QUIZ1234',
        authorId: 'u1',
        title: 'Test Quiz',
        questionsJson: [{ prompt: 'Q?', options: ['A', 'B'], correctIndex: 0 }],
        attemptCount: 0,
        createdAt: now,
      });
      await handle.db.insert(toyChallenges).values({
        id: 'c1',
        code: 'AMA12345',
        authorId: 'u1',
        theme: 'AMA',
        description: '',
        questionCount: 0,
        answeredCount: 0,
        createdAt: now,
      });
      await handle.db.insert(toyTransfers).values({
        id: 't1',
        code: '123456',
        textContent: 'ephemeral',
        expiresAt: new Date(now.getTime() + 60_000),
        createdAt: now,
      });

      const payload = await exportDatabaseBackup(
        handle.db,
        { id: 'u1', name: 'U1' },
        { now: () => now.getTime(), appVersion: '2.13.3', pageSize: 2 },
      );

      expect(payload.counts.users).toBe(3);
      expect(payload.counts.toy_quizzes).toBe(1);
      expect(payload.counts.toy_challenges).toBe(1);
      expect(payload.tables.toy_quiz_attempts).toEqual([]);
      expect(payload.tables.toy_challenge_questions).toEqual([]);
      expect(payload.tables.toy_transfers).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('streams the same v1 data across single and composite key boundaries', async () => {
    const handle = await createPgliteDb({ applySchema: true });
    try {
      const actor = { id: 'u1', name: '站长 "甲"\n🌱' };
      const opts = { now: () => 12345, appVersion: 'test' };
      await handle.db.insert(users).values(['u3', 'u1', 'u2'].map((id) => ({
        id, username: id, name: actor.name, passwordHash: 'excluded',
      })));
      const keys = [
        ['u1', 'comment', 't1'], ['u1', 'comment', 't2'],
        ['u1', 'comment', 't3'], ['u1', 'post', 't1'],
        ['u2', 'comment', 't1'], ['u2', 'post', 't1'],
      ];
      await handle.db.insert(postLikes).values(keys.map(([userId, targetType, targetId]) => ({
        userId, targetType, targetId,
      })).reverse());

      const expected = await exportDatabaseBackup(handle.db, actor, opts);
      const stream = await streamDatabaseBackup(handle.db, actor, { ...opts, pageSize: 2 });
      const result = await new Response(stream).json();
      expect(result).toEqual(JSON.parse(serializeBackupJson(expected)));
      expect(result.counts.post_likes).toBe(keys.length);
      expect(result.tables.post_likes).toEqual(keys.map(([userId, targetType, targetId]) =>
        expect.objectContaining({ userId, targetType, targetId })));
    } finally {
      await handle.close();
    }
  });

  it('interrupts a stalled stream when the request is aborted', async () => {
    const handle = await createPgliteDb({ applySchema: true });
    try {
      const request = new AbortController();
      const stream = await streamDatabaseBackup(handle.db, { id: 'u1', name: 'U1' }, {
        signal: request.signal,
      });
      const reader = stream.getReader();
      await reader.read(); // metadata
      await reader.read(); // first page in the snapshot
      request.abort();
      await expect(reader.closed).rejects.toMatchObject({ name: 'AbortError' });
      expect(await handle.db.select().from(users)).toEqual([]);
    } finally {
      await handle.close();
    }
  });
});
