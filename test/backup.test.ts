import { describe, expect, it } from 'vitest';
import {
  formatBackupFilename,
  serializeBackupJson,
  type BackupPayload,
} from '../server/services/backup';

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
});
