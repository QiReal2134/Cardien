/* ==========================================================================
   Cardien v1.x (SQLite) -> v2.0 (PostgreSQL) Transactional Migration Script
   - Reads a v1.x SQLite database via Node built-in `node:sqlite` (`DatabaseSync`)
   - Preserves legacy `pbkdf2$` password hashes verbatim for seamless login upgrade
   - Converts booleans, TIMESTAMPTZ, 38-bit BIGINT permissions, and JSONB columns
   - Imports everything inside a single atomic PostgreSQL transaction (idempotent via ON CONFLICT DO NOTHING)

   Usage:
     npx tsx scripts/migrate-from-v1.ts --sqlite ../data/cardien.sqlite --pg "$DATABASE_URL" [--dry-run] [--migrate-sessions]
   ========================================================================== */

import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inArray } from 'drizzle-orm';
import { ALL_PERMISSIONS, PERM, computeNameColor, parsePerm, type UserRole } from '@shared/permissions';
import { clampLevel } from '@shared/levels';
import { IMAGE_MIME_TO_EXT } from '@shared/constants';
import { detectImageMagicBytes, buildQuarantineKey, type StorageService } from '../server/services/storage-r2.js';
import { createR2Storage } from '../server/services/storage-r2.js';
import { loadLocalEnvFiles, parseEnv } from '../server/env.js';
import {
  applyInitialSchemaToPg,
  createPgDb,
  type DbClient,
} from '../server/db/client.js';
import { reconcileBaselineMigrations } from './migrate-runtime.js';
import { normalizeConfig, SITE_CONFIG_KEY } from '../server/db/queries/config.js';
import {
  auditLogs,
  blockMembers,
  blocks,
  bookmarks,
  chatMessages,
  follows,
  forbiddenWords,
  ipAccessLogs,
  mediaAssets,
  pinnedItems,
  postLikes,
  postVisibilityAllow,
  posts,
  sessions,
  siteConfig,
  userCheckins,
  users,
  voteRecords,
  votes,
  type ForbiddenWordAction,
  type PostPollJson,
  type PostStatus,
  type PostVisibility,
} from '../server/db/schema.js';

interface SqliteStatement {
  all: (...params: unknown[]) => Record<string, unknown>[];
}

/**
 * v1 历史数据归属板块（仅迁移期使用，站点本身不再预置板块）
 */
const LEGACY_BLOCKS = [
  { id: 'b_discussion', slug: 'discussion', name: '讨论', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
  { id: 'b_confession', slug: 'confession', name: '表白墙', description: '', isAnonymous: true, isPrivate: false, sortOrder: 2 },
] as const;

interface SqliteDatabaseLike {
  prepare: (sql: string) => SqliteStatement;
  close: () => void;
}

export interface MigrateFromV1Options {
  sqlitePath: string;
  db: DbClient;
  dryRun?: boolean;
  /** Default false: forces fresh secure v2 sessions. When true, hashes legacy tokens with SHA-256 into `sessions.token_hash`. */
  migrateSessions?: boolean;
  /** Required when legacy posts contain media URLs. */
  storage?: StorageService;
  fetchFn?: typeof fetch;
  /** Optional DNS lookup override for testing DNS-rebinding SSRF protection. */
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
}

export interface MigrateFromV1Stats {
  siteConfig: number;
  users: number;
  sessions: number;
  blocks: number;
  blockMembers: number;
  posts: number;
  comments: number;
  legacyConfessions: number;
  postVisibilityAllow: number;
  postLikes: number;
  bookmarks: number;
  follows: number;
  votes: number;
  voteRecords: number;
  pinnedItems: number;
  chatMessages: number;
  userCheckins: number;
  forbiddenWords: number;
  ipAccessLogs: number;
  auditLogs: number;
  mediaAssets: number;
}

function toNonNegativeInt(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : fallback;
}

function toBool(val: unknown, fallback = false): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const s = val.trim().toLowerCase();
    if (s === '1' || s === 'true') return true;
    if (s === '0' || s === 'false') return false;
  }
  return fallback;
}

function toDate(val: unknown, fallback: Date = new Date()): Date {
  if (val instanceof Date && Number.isFinite(val.getTime())) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return new Date(val);
  }
  return fallback;
}

function toOptionalDate(val: unknown): Date | null {
  if (val === null || val === undefined || val === '') return null;
  if (val instanceof Date && Number.isFinite(val.getTime())) return val;
  if (typeof val === 'string' && val.trim()) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return new Date(val);
  }
  return null;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function toUserRole(raw: unknown): UserRole {
  const s = String(raw ?? 'user');
  if (s === 'super_admin' || s === 'admin' || s === 'user') return s;
  return 'user';
}

function toPostVisibility(raw: unknown): PostVisibility {
  const s = String(raw ?? 'public');
  if (s === 'public' || s === 'private' || s === 'selected') return s;
  return 'public';
}

function toPostStatus(raw: unknown): PostStatus {
  const s = String(raw ?? 'published');
  if (s === 'published' || s === 'pending' || s === 'rejected' || s === 'folded') return s;
  return 'published';
}

function toForbiddenAction(raw: unknown): ForbiddenWordAction {
  const s = String(raw ?? 'review');
  if (s === 'block' || s === 'review' || s === 'replace') return s;
  return 'review';
}

function parseMediaIds(raw: unknown): string[] {
  const parsed = safeParseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  for (const item of parsed) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const idOrUrl = rec.id ?? rec.mediaId ?? rec.url;
      if (typeof idOrUrl === 'string' && idOrUrl.trim()) {
        out.push(idOrUrl.trim());
      }
    }
  }
  return out;
}

function parsePollJson(raw: unknown): PostPollJson | null {
  const parsed = safeParseJson<unknown>(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const options = Array.isArray(rec.options)
    ? rec.options.map((o) => String(o ?? '').trim()).filter(Boolean)
    : [];
  if (!options.length) return null;
  return { ...rec, options } as PostPollJson;
}

function parseVoteOptions(raw: unknown): string[] {
  const parsed = safeParseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map((o) => String(o ?? '').trim()).filter(Boolean);
}

function parseAuditDetail(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  const str = String(raw ?? '').trim();
  if (!str) return {};
  if (str.startsWith('{')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to plain text wrapper
    }
  }
  return { message: str };
}

function readSqliteTable(sqlite: SqliteDatabaseLike, tableSet: ReadonlySet<string>, tableName: string): Record<string, unknown>[] {
  if (!tableSet.has(tableName)) return [];
  return sqlite.prepare(`SELECT * FROM "${tableName}"`).all();
}

/** 旧媒体单文件硬上限（与 v2 上传上限一致）。 */
const LEGACY_MEDIA_MAX_BYTES = 5 * 1024 * 1024;

/** 非 `super_admin` 不得继承 v1 遗留的 owner-only 权限位。 */
const OWNER_ONLY_PERM_MASK = PERM.MANAGE_BLOCK | PERM.MANAGE_CONFIG;

/**
 * 判断单个 IPv4 / IPv6 地址是否属于内网、回环、链路本地、文档或保留地址段。
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }

  if (ip.includes(':')) {
    if (ip === '::' || ip === '::1' || ip === '0:0:0:0:0:0:0:1' || ip === '0:0:0:0:0:0:0:0') {
      return true;
    }
    if (ip.startsWith('::ffff:')) {
      const mapped = ip.slice('::ffff:'.length);
      if (mapped.includes('.')) return isPrivateOrReservedIp(mapped);
      const hexParts = mapped.split(':');
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0]!, 16);
        const lo = parseInt(hexParts[1]!, 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          return isPrivateOrReservedIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
        }
      }
      return true;
    }
    // IPv6 ULA fc00::/7 与 Link-Local fe80::/10（仅在 IPv6 地址上判定，不误杀 fcdn.* 等公网域名）
    if (/^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip)) {
      return true;
    }
    if (/^ff[0-9a-f]{2}:/i.test(ip)) {
      return true;
    }
  }

  return false;
}

/**
 * SSRF 防护：旧库中的媒体 URL 由历史数据完全可控，下载前必须拒绝内网/回环/链路本地目标，
 * 避免迁移脚本被用作内网探测或元数据服务读取跳板。
 */
export function assertSafeLegacyMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`旧媒体 URL 无法解析: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`旧媒体 URL 协议不受支持: ${rawUrl}`);
  }
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const isBlockedHost =
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    isPrivateOrReservedIp(host);
  if (isBlockedHost) {
    throw new Error(`旧媒体 URL 指向内网或回环地址，已拒绝下载: ${rawUrl}`);
  }
  return parsed;
}

/**
 * 结合 DNS 解析做二次 SSRF 防护，阻断 DNS Rebinding 或指向内网 IP 的公网域名。
 */
export async function assertSafeLegacyMediaUrlWithDns(
  rawUrl: string,
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>
): Promise<URL> {
  const parsed = assertSafeLegacyMediaUrl(rawUrl);
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  // 若本身已是字面 IP（已通过上面检查），无需 DNS 查询
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return parsed;
  }
  const resolver =
    lookupFn ??
    (async (h: string) => {
      const records = await dnsLookup(h, { all: true });
      return records.map((r) => ({ address: r.address }));
    });
  let resolved: Array<{ address: string }>;
  try {
    resolved = await resolver(host);
  } catch {
    throw new Error(`旧媒体域名无法解析，已拒绝下载: ${rawUrl}`);
  }
  if (!resolved.length || resolved.some((r) => isPrivateOrReservedIp(r.address))) {
    throw new Error(`旧媒体域名解析到内网或保留地址，已拒绝下载: ${rawUrl}`);
  }
  return parsed;
}

/**
 * 流式限流读取响应体：超过 `maxBytes` 立即中断，避免恶意旧库 URL 触发无界内存分配。
 */
async function readBoundedResponseBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const body = response.body;
  if (!body) {
    const arr = new Uint8Array(await response.arrayBuffer());
    if (arr.length > maxBytes) throw new Error('旧媒体超过 5 MiB 限制');
    return arr;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        throw new Error('旧媒体超过 5 MiB 限制');
      }
      chunks.push(buf);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Topologically orders posts so root posts (`parent_id IS NULL`) and parent comments
 * are always inserted before any child comments referencing `parent_id`.
 */
function orderPostsTopologically(rows: Record<string, unknown>[]): {
  roots: Record<string, unknown>[];
  comments: Record<string, unknown>[];
} {
  const byId = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    const id = String(r.id ?? '');
    if (id) byId.set(id, r);
  }

  const roots: Record<string, unknown>[] = [];
  const rawComments: Record<string, unknown>[] = [];
  for (const r of rows) {
    const parentId = r.parent_id ? String(r.parent_id) : null;
    if (!parentId) {
      roots.push(r);
    } else if (byId.has(parentId)) {
      rawComments.push(r);
    }
  }

  const inserted = new Set<string>(roots.map((r) => String(r.id)));
  const orderedComments: Record<string, unknown>[] = [];
  let remaining = rawComments;

  while (remaining.length > 0) {
    const nextRemaining: Record<string, unknown>[] = [];
    let progressed = false;
    for (const r of remaining) {
      const pid = String(r.parent_id ?? '');
      if (inserted.has(pid)) {
        orderedComments.push(r);
        inserted.add(String(r.id));
        progressed = true;
      } else {
        nextRemaining.push(r);
      }
    }
    if (!progressed) {
      // Break any impossible cyclic/orphan parent reference cleanly and emit explicit warning
      const droppedIds = remaining.slice(0, 10).map((r) => String(r.id ?? ''));
      console.warn(
        `[migrate-from-v1] Skipped ${remaining.length} comment(s) with cyclic or missing parent_id (sample: ${droppedIds.join(', ')})`
      );
      break;
    }
    remaining = nextRemaining;
  }

  return { roots, comments: orderedComments };
}

async function openSqliteReadOnly(sqlitePath: string): Promise<SqliteDatabaseLike> {
  // Dynamic import so non-Node environments never eagerly require `node:sqlite`
  const mod = (await import('node:sqlite')) as unknown as {
    DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => SqliteDatabaseLike;
  };
  return new mod.DatabaseSync(sqlitePath, { readOnly: true });
}

export async function migrateSqliteToPg(options: MigrateFromV1Options): Promise<MigrateFromV1Stats> {
  const absPath = resolve(options.sqlitePath);
  if (!existsSync(absPath)) {
    throw new Error(`v1 SQLite database file not found: ${absPath}`);
  }

  const sqlite = await openSqliteReadOnly(absPath);
  try {
    const masterRows = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all();
    const tableSet = new Set<string>(masterRows.map((r) => String(r.name ?? '')));

    const rawConfig = readSqliteTable(sqlite, tableSet, 'site_config');
    const rawUsers = readSqliteTable(sqlite, tableSet, 'user');
    const rawSessions = options.migrateSessions ? readSqliteTable(sqlite, tableSet, 'session') : [];
    const rawBlocks = readSqliteTable(sqlite, tableSet, 'block');
    const rawBlockMembers = readSqliteTable(sqlite, tableSet, 'block_member');
    const rawPosts = readSqliteTable(sqlite, tableSet, 'post');
    const rawConfessions = readSqliteTable(sqlite, tableSet, 'confession');
    const rawVisAllow = readSqliteTable(sqlite, tableSet, 'post_visibility_allow');
    const rawLikes = readSqliteTable(sqlite, tableSet, 'post_like');
    const rawBookmarks = readSqliteTable(sqlite, tableSet, 'bookmark');
    const rawFollows = readSqliteTable(sqlite, tableSet, 'follow');
    const rawVotes = readSqliteTable(sqlite, tableSet, 'vote');
    const rawVoteRecords = readSqliteTable(sqlite, tableSet, 'vote_record');
    const rawPinned = readSqliteTable(sqlite, tableSet, 'pinned_item');
    const rawChat = readSqliteTable(sqlite, tableSet, 'chat_message');
    const rawCheckins = readSqliteTable(sqlite, tableSet, 'user_checkin');
    const rawWords = readSqliteTable(sqlite, tableSet, 'forbidden_word');
    const rawIpLogs = readSqliteTable(sqlite, tableSet, 'ip_access_log');
    const rawAuditLogs = readSqliteTable(sqlite, tableSet, 'audit_log');

    const { roots: rootPosts, comments: commentPosts } = orderPostsTopologically(rawPosts);

    const userIds = new Set<string>(rawUsers.map((u) => String(u.id ?? '')).filter(Boolean));
    const blockIds = new Set<string>(rawBlocks.map((b) => String(b.id ?? '')).filter(Boolean));
    blockIds.add('b_discussion');
    blockIds.add('b_confession');

    // 预过滤出有效帖子/评论/表白/关注等，保证 dryRun 与实际写入统计一致且不引入孤儿媒体 FK 违约
    const validRootPosts = rootPosts.filter((p) => {
      const id = String(p.id ?? '');
      const authorId = String(p.author_id ?? '');
      return Boolean(id && userIds.has(authorId));
    });
    const validPostIdSet = new Set<string>(validRootPosts.map((p) => String(p.id)));
    const validCommentPosts: Record<string, unknown>[] = [];
    for (const c of commentPosts) {
      const id = String(c.id ?? '');
      const authorId = String(c.author_id ?? '');
      const parentId = c.parent_id ? String(c.parent_id) : null;
      if (!id || !userIds.has(authorId) || !parentId || !validPostIdSet.has(parentId)) continue;
      validCommentPosts.push(c);
      validPostIdSet.add(id);
    }
    const validConfessions = rawConfessions.filter((cf) => {
      const rawId = String(cf.id ?? '');
      const authorId = String(cf.author_id ?? '');
      return Boolean(rawId && userIds.has(authorId));
    });
    for (const cf of validConfessions) {
      validPostIdSet.add(`legacy_conf_${String(cf.id)}`.slice(0, 64));
    }

    const validVoteIdSet = new Set<string>();
    for (const v of rawVotes) {
      const id = String(v.id ?? '');
      const authorId = String(v.author_id ?? '');
      if (id && userIds.has(authorId)) validVoteIdSet.add(id);
    }

    const validFollowsCount = rawFollows.filter((r) => {
      const followerId = String(r.follower_id ?? '');
      const followingId = String(r.following_id ?? '');
      return userIds.has(followerId) && userIds.has(followingId) && followerId !== followingId;
    }).length;

    const validLikesCount = rawLikes.filter((r) => {
      const userId = String(r.user_id ?? '');
      const targetType = String(r.target_type ?? 'post');
      const targetId = String(r.target_id ?? '');
      if (!userIds.has(userId) || !targetId) return false;
      if ((targetType === 'post' || targetType === 'comment') && !validPostIdSet.has(targetId)) return false;
      return true;
    }).length;

    const stats: MigrateFromV1Stats = {
      siteConfig: rawConfig.length,
      users: userIds.size,
      sessions: 0,
      blocks: rawBlocks.filter((b) => Boolean(String(b.id ?? ''))).length,
      blockMembers: rawBlockMembers.filter(
        (bm) => blockIds.has(String(bm.block_id ?? '')) && userIds.has(String(bm.user_id ?? ''))
      ).length,
      posts: validRootPosts.length,
      comments: validCommentPosts.length,
      legacyConfessions: validConfessions.length,
      postVisibilityAllow: rawVisAllow.filter(
        (r) => validPostIdSet.has(String(r.post_id ?? '')) && userIds.has(String(r.user_id ?? ''))
      ).length,
      postLikes: validLikesCount,
      bookmarks: rawBookmarks.filter(
        (r) => userIds.has(String(r.user_id ?? '')) && validPostIdSet.has(String(r.post_id ?? ''))
      ).length,
      follows: validFollowsCount,
      votes: validVoteIdSet.size,
      voteRecords: rawVoteRecords.filter(
        (vr) => validVoteIdSet.has(String(vr.vote_id ?? '')) && userIds.has(String(vr.user_id ?? ''))
      ).length,
      pinnedItems: rawPinned.filter(
        (pi) => Boolean(String(pi.id ?? '') && String(pi.target_type ?? '') && String(pi.target_id ?? ''))
      ).length,
      chatMessages: rawChat.filter(
        (m) => Boolean(String(m.id ?? '')) && userIds.has(String(m.author_id ?? ''))
      ).length,
      userCheckins: rawCheckins.filter(
        (c) => Boolean(String(c.id ?? '') && String(c.checkin_date ?? '')) && userIds.has(String(c.user_id ?? ''))
      ).length,
      forbiddenWords: rawWords.filter(
        (fw) => Boolean(String(fw.id ?? '') && String(fw.word ?? '').trim())
      ).length,
      ipAccessLogs: rawIpLogs.filter((row) => Boolean(String(row.ip ?? '').trim())).length,
      auditLogs: rawAuditLogs.filter((log) => Boolean(String(log.id ?? ''))).length,
      mediaAssets: 0,
    };

    if (options.dryRun) {
      return stats;
    }

    /* 仅记录实际成功写入的 post / vote ID，避免缺失作者导致后续关联表外键违约回滚整次迁移 */
    const insertedPostIds = new Set<string>();
    const insertedVoteIds = new Set<string>();
    const legacyMedia = new Map<string, string>();
    const mediaJobs = new Map<string, { url: string; id: string; uploaderId: string; visibility: 'public' | 'private' }>();
    const mediaRowsById = new Map<string, typeof mediaAssets.$inferInsert>();
    const uploadedKeys: string[] = [];
    const resolveMediaIds = (
      raw: unknown,
      authorId: string,
      visibility: PostVisibility,
      collectJobs: boolean
    ): string[] => {
      const ids: string[] = [];
      const vis: 'public' | 'private' = visibility === 'public' ? 'public' : 'private';
      for (const value of parseMediaIds(raw)) {
        const isUrl = /^https?:\/\//i.test(value);
        if (!isUrl) {
          ids.push(value);
          continue;
        }
        const cacheKey = vis === 'public' ? `public:${value}` : `private:${authorId}:${value}`;
        const cached = legacyMedia.get(cacheKey);
        if (cached) {
          ids.push(cached);
          continue;
        }
        if (!options.storage?.putObjectBytes) {
          throw new Error('迁移包含旧媒体 URL，必须提供支持 putObjectBytes 的 storage 以导入媒体资产');
        }
        const legacyKey = createHash('sha256').update(`${visibility}:${authorId}:${value}`).digest('hex').slice(0, 24);
        const id = `med_legacy_${legacyKey}`;
        legacyMedia.set(cacheKey, id);
        ids.push(id);
        if (collectJobs && !mediaJobs.has(id)) {
          mediaJobs.set(id, { url: value, id, uploaderId: authorId, visibility: vis });
          mediaRowsById.set(id, {
            id,
            uploaderId: authorId,
            r2Key: '',
            sha256: '',
            mimeType: 'image/webp',
            sizeBytes: 0,
            visibility: vis,
            status: 'review',
          });
        }
      }
      return ids;
    };

    // 仅扫描有效帖子/评论/表白（已过滤孤儿作者，避免 media_assets.uploader_id 外键违约）
    for (const p of [...validRootPosts, ...validCommentPosts]) {
      resolveMediaIds(p.media_json, String(p.author_id ?? ''), toPostVisibility(p.visibility), true);
    }
    for (const cf of validConfessions) {
      resolveMediaIds(cf.media_json, String(cf.author_id ?? ''), 'public', true);
    }

    // 幂等检查：已存在于 media_assets 的旧媒体不重复下载上传，避免重试失败误删线上 R2 对象
    // 分批查询（每批 500 条），避免超出 PostgreSQL 65535 绑定参数上限
    const candidateMediaIds = [...mediaJobs.keys()];
    const existingMediaIdSet = new Set<string>();
    const MEDIA_IN_CHUNK = 500;
    for (let i = 0; i < candidateMediaIds.length; i += MEDIA_IN_CHUNK) {
      const chunk = candidateMediaIds.slice(i, i + MEDIA_IN_CHUNK);
      const existingRows = await options.db
        .select({ id: mediaAssets.id })
        .from(mediaAssets)
        .where(inArray(mediaAssets.id, chunk));
      for (const row of existingRows) {
        existingMediaIdSet.add(row.id);
        mediaRowsById.delete(row.id);
      }
    }

    const downloads = [...mediaJobs.values()].filter((job) => !existingMediaIdSet.has(job.id));
    try {
      for (const record of downloads) {
        const url = record.url;
        const safeUrl =
          options.lookupFn || !options.fetchFn
            ? await assertSafeLegacyMediaUrlWithDns(url, options.lookupFn)
            : assertSafeLegacyMediaUrl(url);
        const fetchFn = options.fetchFn ?? fetch;
        const response = await fetchFn(safeUrl.toString(), {
          signal: AbortSignal.timeout(30_000),
          redirect: 'error',
        });
        if (!response.ok) throw new Error(`旧媒体下载失败 (${response.status}): ${url}`);
        const bytes = await readBoundedResponseBytes(response, LEGACY_MEDIA_MAX_BYTES);
        const magic = detectImageMagicBytes(bytes);
        if (!magic.valid || !magic.detectedMime) throw new Error(`旧媒体不是受支持的图片: ${url}`);
        if (bytes.length > LEGACY_MEDIA_MAX_BYTES) throw new Error(`旧媒体超过 5 MiB 限制: ${url}`);
        const ext = (IMAGE_MIME_TO_EXT as Record<string, string>)[magic.detectedMime] ?? 'webp';
        const key = buildQuarantineKey(ext, new Date(0), record.id);
        await options.storage!.putObjectBytes!(key, bytes, magic.detectedMime);
        uploadedKeys.push(key);
        const row = mediaRowsById.get(record.id)!;
        row.r2Key = key;
        row.sha256 = createHash('sha256').update(bytes).digest('hex');
        row.mimeType = magic.detectedMime;
        row.sizeBytes = bytes.length;
        stats.mediaAssets += 1;
      }
    } catch (err) {
      /* 仅清理本次新上传到 R2 的对象，绝不删除既有的已迁移对象 */
      await Promise.allSettled(uploadedKeys.map((key) => options.storage!.deleteObject(key)));
      throw err;
    }

    const mediaRows = [...mediaRowsById.values()];

    try {
    await options.db.transaction(async (tx) => {
      /* 1. site_config */
      for (const row of rawConfig) {
        const key = String(row.key ?? SITE_CONFIG_KEY);
        const parsedVal = safeParseJson<Record<string, unknown>>(row.value, {});
        const value = key === SITE_CONFIG_KEY
          ? (normalizeConfig(parsedVal) as unknown as Record<string, unknown>)
          : parsedVal;
        await tx
          .insert(siteConfig)
          .values({
            key,
            value,
            initialized: toBool(row.initialized, false),
            updatedAt: toDate(row.updated_at),
          })
          .onConflictDoNothing();
      }

      /* 2. users (preserves legacy `pbkdf2$` password_hash verbatim!) */
      const existingPgUsers = await tx
        .select({ id: users.id, username: users.username })
        .from(users);
      const existingPgUserIds = new Set<string>(existingPgUsers.map((r) => r.id));
      const usedUsernames = new Set<string>(existingPgUsers.map((r) => r.username));
      const deriveUsername = (rawStudentId: unknown, id: string): string => {
        let base = String(rawStudentId ?? '')
          .toLowerCase()
          .replace(/[^a-z0-9_]/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 32);
        if (base.length < 3) base = `u_${id}`.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32);
        let candidate = base;
        let n = 1;
        while (usedUsernames.has(candidate)) {
          const suffix = `_${n}`;
          candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
          n += 1;
        }
        usedUsernames.add(candidate);
        return candidate;
      };

      for (const u of rawUsers) {
        const id = String(u.id ?? '');
        if (!id || existingPgUserIds.has(id)) continue;
        const role = toUserRole(u.role);
        const level = clampLevel(u.level ?? 1);
        const exp = Math.max(0, Math.floor(Number(u.exp ?? 0) || 0));
        /* 非超管不得继承 v1 遗留的 owner-only 权限位（板块管理 / 站点配置） */
        const rawPermBig = parsePerm(u.permissions as string | number | bigint | null) & ALL_PERMISSIONS;
        const permBig = role === 'super_admin' ? rawPermBig : rawPermBig & ~OWNER_ONLY_PERM_MASK;
        await tx
          .insert(users)
          .values({
            id,
            /* v1 学号仅用于派生初始用户名，迁移后系统不再有学号概念 */
            username: deriveUsername(u.student_id, id),
            name: String(u.name ?? '校园用户').slice(0, 128),
            passwordHash: String(u.password_hash ?? ''),
            role,
            level,
            exp,
            nameColor: String(u.name_color || computeNameColor(role, level)).slice(0, 32),
            badge: u.badge ? String(u.badge).slice(0, 64) : null,
            specialTitle: u.special_title ? String(u.special_title).slice(0, 64) : null,
            permissions: permBig,
            isBanned: toBool(u.is_banned, false),
            lastCheckinDate: u.last_checkin_date ? String(u.last_checkin_date) : null,
            checkinStreak: Math.max(0, Math.floor(Number(u.checkin_streak ?? 0) || 0)),
            totalCheckins: Math.max(0, Math.floor(Number(u.total_checkins ?? 0) || 0)),
            createdAt: toDate(u.created_at),
            updatedAt: toDate(u.updated_at),
          })
          .onConflictDoNothing();
      }

      for (const row of mediaRows) {
        await tx.insert(mediaAssets).values(row).onConflictDoNothing();
      }

      /* 3. sessions (optional: hash plaintext v1 token with SHA-256 into token_hash) */
      if (options.migrateSessions) {
        const nowMs = Date.now();
        for (const s of rawSessions) {
          const userId = String(s.user_id ?? '');
          const token = String(s.token ?? '');
          const expiresAt = toDate(s.expires_at);
          if (!userIds.has(userId) || !token || expiresAt.getTime() <= nowMs) continue;
          const tokenHash = createHash('sha256').update(token).digest('hex');
          await tx
            .insert(sessions)
            .values({
              id: String(s.id ?? `sess_${tokenHash.slice(0, 16)}`),
              tokenHash,
              userId,
              ipAddress: s.ip_address ? String(s.ip_address) : null,
              userAgent: s.user_agent ? String(s.user_agent) : null,
              expiresAt,
              createdAt: toDate(s.created_at),
            })
            .onConflictDoNothing();
          stats.sessions += 1;
        }
      }

      /* 4. blocks + legacy target blocks for v1 posts (reconcile slug collisions to avoid FK aborts) */
      await tx
        .insert(blocks)
        .values(LEGACY_BLOCKS.map((b) => ({ ...b, createdAt: new Date() })))
        .onConflictDoNothing();
      blockIds.add('b_discussion');
      blockIds.add('b_confession');

      const existingPgBlocks = await tx
        .select({ id: blocks.id, slug: blocks.slug })
        .from(blocks);
      const existingBlockIds = new Set<string>(existingPgBlocks.map((b) => b.id));
      const existingBlockIdBySlug = new Map<string, string>(existingPgBlocks.map((b) => [b.slug, b.id]));
      const blockIdMap = new Map<string, string>();
      for (const b of existingPgBlocks) {
        blockIdMap.set(b.id, b.id);
      }

      for (const b of rawBlocks) {
        const id = String(b.id ?? '');
        if (!id) continue;
        const slug = String(b.slug ?? id).slice(0, 64);
        if (existingBlockIds.has(id)) {
          blockIdMap.set(id, id);
          continue;
        }
        const slugOwnerId = existingBlockIdBySlug.get(slug);
        if (slugOwnerId) {
          /* 同 slug 板块已存在于 PG（如 LEGACY_BLOCKS），将关联成员与帖子重映射到已有板块 ID */
          blockIdMap.set(id, slugOwnerId);
          continue;
        }
        await tx
          .insert(blocks)
          .values({
            id,
            slug,
            name: String(b.name ?? id).slice(0, 128),
            description: String(b.description ?? '').slice(0, 500),
            isAnonymous: toBool(b.is_anonymous, false),
            isPrivate: toBool(b.is_private, false),
            sortOrder: Math.floor(Number(b.sort_order ?? 0) || 0),
            createdAt: toDate(b.created_at),
          })
          .onConflictDoNothing();
        existingBlockIds.add(id);
        existingBlockIdBySlug.set(slug, id);
        blockIdMap.set(id, id);
      }

      /* 5. block_members */
      for (const bm of rawBlockMembers) {
        const rawBlockId = String(bm.block_id ?? '');
        const blockId = blockIdMap.get(rawBlockId) ?? (existingBlockIds.has(rawBlockId) ? rawBlockId : '');
        const userId = String(bm.user_id ?? '');
        if (!blockId || !userIds.has(userId)) continue;
        await tx
          .insert(blockMembers)
          .values({
            blockId,
            userId,
            permissions: parsePerm(bm.permissions as string | number | bigint | null),
            createdAt: toDate(bm.created_at),
          })
          .onConflictDoNothing();
      }

      /* 6. posts (root posts first, then topologically ordered comments) */
      let skippedPostsCount = 0;
      const insertPostRow = async (p: Record<string, unknown>) => {
        const id = String(p.id ?? '');
        const authorId = String(p.author_id ?? '');
        if (!id || !userIds.has(authorId)) {
          skippedPostsCount += 1;
          return;
        }
        const rawBlockId = p.block_id ? String(p.block_id) : null;
        const blockId = rawBlockId
          ? (blockIdMap.get(rawBlockId) ?? (existingBlockIds.has(rawBlockId) ? rawBlockId : null))
          : null;
        const parentId = p.parent_id ? String(p.parent_id) : null;
        if (parentId && !insertedPostIds.has(parentId)) {
          skippedPostsCount += 1;
          return;
        }

        await tx
          .insert(posts)
          .values({
            id,
            authorId,
            blockId,
            parentId,
            title: String(p.title ?? '').slice(0, 255),
            content: String(p.content ?? ''),
            mediaIds: resolveMediaIds(p.media_json, authorId, toPostVisibility(p.visibility), false),
            pollJson: parsePollJson(p.poll_json),
            isAnonymous: toBool(p.is_anonymous, false),
            visibility: toPostVisibility(p.visibility),
            isPinned: toBool(p.is_pinned, false),
            status: toPostStatus(p.status),
            reviewReason: p.review_reason ? String(p.review_reason) : null,
            likeCount: Math.max(0, Math.floor(Number(p.like_count ?? 0) || 0)),
            commentCount: Math.max(0, Math.floor(Number(p.comment_count ?? 0) || 0)),
            reportCount: 0,
            isDeleted: toBool(p.is_deleted, false),
            isArchived: toBool(p.is_archived, false),
            createdAt: toDate(p.created_at),
            updatedAt: toDate(p.updated_at ?? p.created_at),
          })
          .onConflictDoNothing();
        insertedPostIds.add(id);
      };

      for (const p of rootPosts) {
        await insertPostRow(p);
      }
      for (const c of commentPosts) {
        await insertPostRow(c);
      }
      if (skippedPostsCount > 0) {
        console.warn(`[migrate-from-v1] Skipped ${skippedPostsCount} post/comment row(s) due to missing author or parent`);
      }

      /* 6b. Optional legacy v1 `confession` table converged into `posts` under `b_confession` */
      for (const cf of rawConfessions) {
        const rawId = String(cf.id ?? '');
        const authorId = String(cf.author_id ?? '');
        if (!rawId || !userIds.has(authorId)) continue;
        const migratedId = `legacy_conf_${rawId}`.slice(0, 64);
        await tx
          .insert(posts)
          .values({
            id: migratedId,
            authorId,
            blockId: 'b_confession',
            parentId: null,
            title: '',
            content: String(cf.content ?? ''),
            mediaIds: resolveMediaIds(cf.media_json, authorId, 'public', false),
            pollJson: null,
            isAnonymous: toBool(cf.is_anonymous, true),
            visibility: 'public',
            isPinned: false,
            status: 'published',
            likeCount: Math.max(0, Math.floor(Number(cf.like_count ?? 0) || 0)),
            commentCount: Math.max(0, Math.floor(Number(cf.comment_count ?? 0) || 0)),
            reportCount: 0,
            isDeleted: false,
            isArchived: toBool(cf.is_archived, false),
            createdAt: toDate(cf.created_at),
            updatedAt: toDate(cf.created_at),
          })
          .onConflictDoNothing();
        insertedPostIds.add(migratedId);
      }

      /* 7. post_visibility_allow */
      for (const r of rawVisAllow) {
        const postId = String(r.post_id ?? '');
        const userId = String(r.user_id ?? '');
        if (!insertedPostIds.has(postId) || !userIds.has(userId)) continue;
        await tx.insert(postVisibilityAllow).values({ postId, userId }).onConflictDoNothing();
      }

      /* 8. post_likes */
      let skippedOrphanLikes = 0;
      for (const r of rawLikes) {
        const userId = String(r.user_id ?? '');
        const targetType = String(r.target_type ?? 'post');
        const targetId = String(r.target_id ?? '');
        if (!userIds.has(userId) || !targetId) continue;
        if ((targetType === 'post' || targetType === 'comment') && !insertedPostIds.has(targetId)) {
          skippedOrphanLikes += 1;
          continue;
        }
        await tx
          .insert(postLikes)
          .values({
            userId,
            targetType,
            targetId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }
      if (skippedOrphanLikes > 0) {
        console.warn(`[migrate-from-v1] Skipped ${skippedOrphanLikes} orphan post_like row(s) referencing missing post`);
      }

      /* 9. bookmarks */
      for (const r of rawBookmarks) {
        const userId = String(r.user_id ?? '');
        const postId = String(r.post_id ?? '');
        if (!userIds.has(userId) || !insertedPostIds.has(postId)) continue;
        await tx
          .insert(bookmarks)
          .values({
            userId,
            postId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }

      /* 10. follows */
      for (const r of rawFollows) {
        const followerId = String(r.follower_id ?? '');
        const followingId = String(r.following_id ?? '');
        if (!userIds.has(followerId) || !userIds.has(followingId) || followerId === followingId) continue;
        await tx
          .insert(follows)
          .values({
            followerId,
            followingId,
            createdAt: toDate(r.created_at),
          })
          .onConflictDoNothing();
      }

      /* 11. votes & vote_records */
      for (const v of rawVotes) {
        const id = String(v.id ?? '');
        const authorId = String(v.author_id ?? '');
        if (!id || !userIds.has(authorId)) continue;
        const rawPostId = v.post_id ? String(v.post_id) : null;
        const mappedPostId = rawPostId && insertedPostIds.has(rawPostId) ? rawPostId : null;
        if (rawPostId && !mappedPostId) {
          console.warn(`[migrate-from-v1] Vote ${id} referenced missing post ${rawPostId}; stored with postId=null`);
        }
        await tx
          .insert(votes)
          .values({
            id,
            authorId,
            postId: mappedPostId,
            title: String(v.title ?? '').slice(0, 255),
            optionsJson: parseVoteOptions(v.options_json),
            expiresAt: toOptionalDate(v.expires_at),
            isDeleted: toBool(v.is_deleted, false),
            isArchived: toBool(v.is_archived, false),
            createdAt: toDate(v.created_at),
          })
          .onConflictDoNothing();
        insertedVoteIds.add(id);
      }

      for (const vr of rawVoteRecords) {
        const voteId = String(vr.vote_id ?? '');
        const userId = String(vr.user_id ?? '');
        if (!insertedVoteIds.has(voteId) || !userIds.has(userId)) continue;
        await tx
          .insert(voteRecords)
          .values({
            voteId,
            userId,
            optionIndex: Math.max(0, Math.floor(Number(vr.option_index ?? 0) || 0)),
            createdAt: toDate(vr.created_at),
          })
          .onConflictDoNothing();
      }

      /* 12. pinned_items */
      for (const pi of rawPinned) {
        const id = String(pi.id ?? '');
        const targetType = String(pi.target_type ?? '');
        const targetId = String(pi.target_id ?? '');
        if (!id || !targetType || !targetId) continue;
        const rawPinnedBy = pi.pinned_by ? String(pi.pinned_by) : null;
        await tx
          .insert(pinnedItems)
          .values({
            id,
            targetType,
            targetId,
            pinnedBy: rawPinnedBy && userIds.has(rawPinnedBy) ? rawPinnedBy : null,
            expiresAt: toOptionalDate(pi.expires_at),
            createdAt: toDate(pi.created_at),
          })
          .onConflictDoNothing();
      }

      /* 13. chat_messages */
      for (const m of rawChat) {
        const id = String(m.id ?? '');
        const authorId = String(m.author_id ?? '');
        if (!id || !userIds.has(authorId)) continue;
        const isDeleted = toBool(m.is_deleted, false);
        const createdAt = toDate(m.created_at);
        const recalledAt = isDeleted ? (toOptionalDate(m.recalled_at) ?? createdAt) : null;
        await tx
          .insert(chatMessages)
          .values({
            id,
            roomId: String(m.room_id ?? 'public'),
            authorId,
            replyToId: m.reply_to_id ? String(m.reply_to_id) : null,
            content: String(m.content ?? ''),
            moderationStatus: isDeleted ? 'recalled' : 'approved',
            isDeleted,
            recalledAt,
            createdAt,
          })
          .onConflictDoNothing();
      }

      /* 14. user_checkins */
      for (const c of rawCheckins) {
        const id = String(c.id ?? '');
        const userId = String(c.user_id ?? '');
        const checkinDate = String(c.checkin_date ?? '');
        if (!id || !userIds.has(userId) || !checkinDate) continue;
        await tx
          .insert(userCheckins)
          .values({
            id,
            userId,
            checkinDate,
            streak: Math.max(1, Math.floor(Number(c.streak ?? 1) || 1)),
            expGained: toNonNegativeInt(c.exp_gained, 15),
            luckValue:
              c.luck_value !== null && c.luck_value !== undefined && Number.isFinite(Number(c.luck_value))
                ? Math.floor(Number(c.luck_value))
                : null,
            dailyQuote: c.daily_quote ? String(c.daily_quote) : null,
            createdAt: toDate(c.created_at),
          })
          .onConflictDoNothing();
      }

      /* 15. forbidden_words */
      for (const fw of rawWords) {
        const id = String(fw.id ?? '');
        const word = String(fw.word ?? '').trim();
        if (!id || !word) continue;
        const rawCreator = fw.created_by ? String(fw.created_by) : null;
        await tx
          .insert(forbiddenWords)
          .values({
            id,
            word: word.slice(0, 128),
            category: String(fw.category ?? 'general').slice(0, 32),
            action: toForbiddenAction(fw.action),
            isEnabled: toBool(fw.is_enabled, true),
            createdBy: rawCreator && userIds.has(rawCreator) ? rawCreator : null,
            createdAt: toDate(fw.created_at),
            updatedAt: toDate(fw.updated_at ?? fw.created_at),
          })
          .onConflictDoNothing();
      }

      /* 16. ip_access_logs */
      for (const row of rawIpLogs) {
        const ip = String(row.ip ?? '').trim();
        if (!ip) continue;
        await tx
          .insert(ipAccessLogs)
          .values({
            ip,
            hitCount: toNonNegativeInt(row.hit_count, 1),
            blockedCount: Math.max(0, Math.floor(Number(row.blocked_count ?? 0) || 0)),
            lastMethod: String(row.last_method ?? 'GET').slice(0, 16),
            lastPath: String(row.last_path ?? '/').slice(0, 255),
            lastUserAgent: String(row.last_user_agent ?? '').slice(0, 255),
            firstSeenAt: toDate(row.first_seen_at),
            lastSeenAt: toDate(row.last_seen_at),
          })
          .onConflictDoNothing();
      }

      /* 17. audit_logs */
      for (const log of rawAuditLogs) {
        const id = String(log.id ?? '');
        if (!id) continue;
        const rawActor = log.actor_id ? String(log.actor_id) : null;
        await tx
          .insert(auditLogs)
          .values({
            id,
            actorId: rawActor && userIds.has(rawActor) ? rawActor : null,
            actorName: String(log.actor_name ?? '系统').slice(0, 128),
            action: String(log.action ?? 'legacy_action').slice(0, 64),
            targetType: String(log.target_type ?? 'system').slice(0, 64),
            targetId: log.target_id ? String(log.target_id) : null,
            detail: parseAuditDetail(log.detail),
            createdAt: toDate(log.created_at),
          })
          .onConflictDoNothing();
      }
    });
    } catch (err) {
      await Promise.allSettled(uploadedKeys.map((key) => options.storage!.deleteObject(key)));
      throw err;
    }

    return stats;
  } finally {
    sqlite.close();
  }
}

/* --------------------------------------------------------------------------
   CLI Entrypoint
   -------------------------------------------------------------------------- */

function parseCliArgs(argv: readonly string[]) {
  let sqlitePath = process.env.V1_SQLITE_PATH ?? '';
  let pgUrl = process.env.DATABASE_URL ?? '';
  let dryRun = false;
  let migrateSessions = false;
  let applySchema = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sqlite' && argv[i + 1]) {
      sqlitePath = argv[++i];
    } else if (arg === '--pg' && argv[i + 1]) {
      pgUrl = argv[++i];
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--migrate-sessions') {
      migrateSessions = true;
    } else if (arg === '--skip-schema') {
      applySchema = false;
    }
  }

  return { sqlitePath, pgUrl, dryRun, migrateSessions, applySchema };
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    if (!args.sqlitePath) {
      console.error('Usage: tsx scripts/migrate-from-v1.ts --sqlite <path-to-v1.sqlite> --pg <DATABASE_URL> [--dry-run] [--migrate-sessions] [--skip-schema]');
      process.exit(1);
    }
    if (!args.pgUrl && !args.dryRun) {
      console.error('Missing PostgreSQL connection string: pass --pg <DATABASE_URL> or set DATABASE_URL');
      process.exit(1);
    }

    if (args.dryRun && !args.pgUrl) {
      const stats = await migrateSqliteToPg({
        sqlitePath: args.sqlitePath,
        db: {} as DbClient,
        dryRun: true,
        migrateSessions: args.migrateSessions,
      });
      console.log(JSON.stringify({ dryRun: true, stats }, null, 2));
      return;
    }

    const handle = createPgDb(args.pgUrl);
    try {
      if (args.applySchema && !args.dryRun) {
        await applyInitialSchemaToPg(handle.client);
        await reconcileBaselineMigrations(handle.db);
      }
      loadLocalEnvFiles();
      const env = parseEnv();
      const storage = env.R2_ENDPOINT && env.R2_BUCKET && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY
        ? createR2Storage({
            endpoint: env.R2_ENDPOINT, bucket: env.R2_BUCKET,
            accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY,
            publicCdnOrigin: env.IMG_CDN_ORIGIN,
          })
        : undefined;
      const stats = await migrateSqliteToPg({
        sqlitePath: args.sqlitePath,
        db: handle.db,
        dryRun: args.dryRun,
        migrateSessions: args.migrateSessions,
        storage,
      });
      console.log(JSON.stringify({ dryRun: args.dryRun, stats }, null, 2));
    } finally {
      await handle.close();
    }
  })().catch((err) => {
    console.error('[migrate-from-v1] Migration failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
