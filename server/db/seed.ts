/* ==========================================================================
   DB Seed · 仅供本地开发的演示数据（板块、用户、帖子）
   所有插入均在事务内且幂等（`ON CONFLICT DO NOTHING`）。
   生产环境永不执行，除非显式传入 `force: true`。
   正式站点不预置任何板块或违禁词，全部由站长在后台创建。
   ========================================================================== */

import { randomBytes, scrypt as scryptCb } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { DEFAULT_SITE_CONFIG } from '@shared/constants';
import { ALL_PERMISSIONS, DEFAULT_USER_PERMISSIONS, computeNameColor } from '@shared/permissions';
import type { DbClient } from './client.js';
import { SITE_CONFIG_KEY } from './queries/config.js';
import { auditLogs, blocks, posts, siteConfig, users } from './schema.js';

/** 仅开发演示使用的板块，不参与正式初始化 */
const DEV_SEED_BLOCKS = [
  { id: 'b_discussion', slug: 'discussion', name: '综合讨论', description: '日常话题与自由交流', isAnonymous: false, isPrivate: false, sortOrder: 1 },
  { id: 'b_share', slug: 'share', name: '分享交流', description: '经验总结、工具推荐与好物分享', isAnonymous: false, isPrivate: false, sortOrder: 2 },
  { id: 'b_qa', slug: 'qa', name: '问答求助', description: '提问互助与问题排查', isAnonymous: false, isPrivate: false, sortOrder: 3 },
] as const;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 32;

function defaultScryptHash(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const salt = randomBytes(16);
    scryptCb(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derivedKey.toString('hex')}`);
    });
  });
}

export interface EnsureSeededOptions {
  force?: boolean;
  env?: Record<string, string | undefined> | null;
  adminPassword?: string;
  userPassword?: string;
  hashPassword?: (password: string) => Promise<string>;
}

const seedingPromises = new WeakMap<object, Promise<boolean>>();

/**
 * Optional development seed (disabled in production by default).
 * Requires `AUTO_SEED=true` in non-production environments, or `force: true`.
 */
export async function ensureSeeded(db: DbClient, options: EnsureSeededOptions = {}): Promise<boolean> {
  const force = Boolean(options.force);
  const env = options.env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const nodeEnv = env?.NODE_ENV ?? '';
  const allowDevSeed = env?.ALLOW_DEV_SEED === 'true';
  const autoSeed = env?.AUTO_SEED;

  if (!force) {
    if (nodeEnv === 'production') {
      return false;
    }
    if (autoSeed !== 'true') {
      return false;
    }
    if (!(allowDevSeed || nodeEnv === '' || nodeEnv === 'development' || nodeEnv === 'test')) {
      return false;
    }
  }

  const existingTask = seedingPromises.get(db as object);
  if (existingTask) return existingTask;

  const task = runSeed(db, options).finally(() => {
    seedingPromises.delete(db as object);
  });
  seedingPromises.set(db as object, task);
  return task;
}

const SEED_ADVISORY_LOCK_ID = 72839104;

async function runSeed(db: DbClient, options: EnsureSeededOptions): Promise<boolean> {
  /* Fast-path pre-check to avoid scrypt hashing when already initialized */
  const existing = await db
    .select({ initialized: siteConfig.initialized })
    .from(siteConfig)
    .where(eq(siteConfig.key, SITE_CONFIG_KEY))
    .limit(1);

  if (existing[0]?.initialized) {
    return false;
  }

  const nowMs = Date.now();
  const at = (offsetMin = 0) => new Date(nowMs + offsetMin * 60_000);

  const env = options.env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const adminPwd = options.adminPassword || env?.SEED_ADMIN_PASSWORD || 'admin123456';
  const userPwd = options.userPassword || env?.SEED_USER_PASSWORD || 'member123456';
  const hashFn = options.hashPassword ?? defaultScryptHash;

  const [adminHash, userHash] = await Promise.all([hashFn(adminPwd), hashFn(userPwd)]);

  const adminId = 'u_admin';
  const stu1Id = 'u_stu_lin';
  const stu2Id = 'u_stu_zhou';

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SEED_ADVISORY_LOCK_ID})`);
    const locked = await tx
      .select({ initialized: siteConfig.initialized })
      .from(siteConfig)
      .where(eq(siteConfig.key, SITE_CONFIG_KEY))
      .for('update')
      .limit(1);

    if (locked[0]?.initialized) {
      return false;
    }
    /* 1. Default users */
    await tx
      .insert(users)
      .values([
        {
          id: adminId,
          username: 'admin',
          name: '站长',
          passwordHash: adminHash,
          role: 'super_admin',
          level: 6,
          exp: 1200,
          nameColor: computeNameColor('super_admin', 6),
          badge: '站长',
          specialTitle: 'dev',
          permissions: ALL_PERMISSIONS,
          isBanned: false,
          createdAt: at(-300),
          updatedAt: at(-300),
        },
        {
          id: stu1Id,
          username: 'lin_stu',
          name: '林青',
          passwordHash: userHash,
          role: 'user',
          level: 3,
          exp: 160,
          nameColor: computeNameColor('user', 3),
          badge: null,
          specialTitle: null,
          permissions: DEFAULT_USER_PERMISSIONS,
          isBanned: false,
          createdAt: at(-240),
          updatedAt: at(-240),
        },
        {
          id: stu2Id,
          username: 'zhou_stu',
          name: '周明',
          passwordHash: userHash,
          role: 'user',
          level: 2,
          exp: 60,
          nameColor: computeNameColor('user', 2),
          badge: null,
          specialTitle: null,
          permissions: DEFAULT_USER_PERMISSIONS,
          isBanned: false,
          createdAt: at(-200),
          updatedAt: at(-200),
        },
      ])
      .onConflictDoNothing();

    /* 2. 开发演示板块（仅 AUTO_SEED 场景；正式站点由站长自行创建） */
    await tx
      .insert(blocks)
      .values(DEV_SEED_BLOCKS.map((b) => ({ ...b, createdAt: at(-280) })))
      .onConflictDoNothing();

    /* 3. Starter root posts (discussion, share, qa, + 1 pending review item) */
    await tx
      .insert(posts)
      .values([
        {
          id: '849201736451',
          authorId: adminId,
          blockId: 'b_discussion',
          parentId: null,
          title: '欢迎来到社区：发帖与互动指南',
          content:
            '欢迎大家在这里分享经验、交流想法与讨论问题。发帖时请选择合适的板块，友善交流，尊重他人隐私。',
          mediaIds: [],
          pollJson: null,
          isAnonymous: false,
          visibility: 'public',
          isPinned: true,
          status: 'published',
          likeCount: 28,
          commentCount: 2,
          createdAt: at(-180),
          updatedAt: at(-180),
        },
        {
          id: '391847261053',
          authorId: stu1Id,
          blockId: 'b_share',
          parentId: null,
          title: '整理了一份常用效率工具清单，欢迎补充',
          content:
            '最近把日常用到的笔记、剪贴板和文件同步工具重新梳理了一遍，优先挑了轻量、跨平台且不折腾的方案，欢迎在评论区补充你顺手的工具。',
          mediaIds: [],
          pollJson: null,
          isAnonymous: false,
          visibility: 'public',
          isPinned: false,
          status: 'published',
          likeCount: 16,
          commentCount: 1,
          createdAt: at(-90),
          updatedAt: at(-90),
        },
        {
          id: '627193845012',
          authorId: stu2Id,
          blockId: 'b_qa',
          parentId: null,
          postKind: 'moment',
          title: '平时写长文和整理资料时经常堆出一堆 v1、v2、final 文件，想听听…',
          content:
            '平时写长文和整理资料时经常堆出一堆 v1、v2、final 文件，想听听大家是怎么做版本管理和参考链接归档的。',
          mediaIds: [],
          pollJson: null,
          isAnonymous: false,
          visibility: 'public',
          isPinned: false,
          status: 'published',
          likeCount: 34,
          commentCount: 1,
          createdAt: at(-40),
          updatedAt: at(-40),
        },
        {
          id: '518293047162',
          authorId: stu1Id,
          blockId: 'b_discussion',
          parentId: null,
          title: '周末线上读书交流会，想约几位朋友一起聊聊近期书单',
          content:
            '计划周六晚上八点开一场轻松的线上交流，不限题材，每人分享一本最近读完觉得不错的书，有兴趣的可以在评论区留言。',
          mediaIds: [],
          pollJson: null,
          isAnonymous: false,
          visibility: 'public',
          isPinned: false,
          status: 'pending',
          reviewReason: '新用户发帖进入人工队列示例',
          likeCount: 0,
          commentCount: 0,
          createdAt: at(-10),
          updatedAt: at(-10),
        },
      ])
      .onConflictDoNothing();

    /* 4. Starter comments */
    await tx
      .insert(posts)
      .values([
        {
          id: 'c_seed_1',
          authorId: stu1Id,
          parentId: '849201736451',
          title: '',
          content: '界面很清爽，期待大家多分享干货和日常。',
          mediaIds: [],
          isAnonymous: false,
          status: 'published',
          createdAt: at(-150),
          updatedAt: at(-150),
        },
        {
          id: 'c_seed_2',
          authorId: stu2Id,
          parentId: '849201736451',
          title: '',
          content: '收到，已经先把常用板块收藏了。',
          mediaIds: [],
          isAnonymous: false,
          status: 'published',
          createdAt: at(-110),
          updatedAt: at(-110),
        },
        {
          id: 'c_seed_3',
          authorId: stu2Id,
          parentId: '391847261053',
          title: '',
          content: '推荐补充一个纯文本 Markdown 编辑器，离线打开和全文搜索都很顺手。',
          mediaIds: [],
          isAnonymous: false,
          status: 'published',
          createdAt: at(-65),
          updatedAt: at(-65),
        },
        {
          id: 'c_seed_4',
          authorId: stu1Id,
          parentId: '627193845012',
          title: '',
          content: '可以用 Git 管理纯文本草稿，配合按日期命名的参考资料目录，回溯很方便。',
          mediaIds: [],
          isAnonymous: false,
          status: 'published',
          createdAt: at(-25),
          updatedAt: at(-25),
        },
      ])
      .onConflictDoNothing();

    /* 5. Audit logs */
    await tx
      .insert(auditLogs)
      .values([
        {
          id: 'log_seed_1',
          actorId: adminId,
          actorName: '站长',
          action: 'pin_post',
          targetType: 'post',
          targetId: '849201736451',
          detail: { message: '置顶帖子《欢迎来到社区：发帖与互动指南》' },
          createdAt: at(-175),
        },
        {
          id: 'log_seed_2',
          actorId: stu1Id,
          actorName: '林青',
          action: 'submit_review_forbidden',
          targetType: 'post',
          targetId: '518293047162',
          detail: { message: '提交帖子《周末线上读书交流会，想约几位朋友一起聊聊近期书单》，等待审核' },
          createdAt: at(-10),
        },
      ])
      .onConflictDoNothing();

    /* 6. Mark site initialized atomically as the final step of the transaction */
    const initConfig = {
      ...DEFAULT_SITE_CONFIG,
      loginWall: 'none' as const,
    };
    const initAt = at(-120);
    await tx
      .insert(siteConfig)
      .values({
        key: SITE_CONFIG_KEY,
        value: initConfig as unknown as Record<string, unknown>,
        initialized: true,
        updatedAt: initAt,
      })
      .onConflictDoUpdate({
        target: siteConfig.key,
        set: {
          value: sql`CASE WHEN ${siteConfig.initialized} = FALSE THEN CAST(${JSON.stringify(initConfig)} AS JSONB) ELSE ${siteConfig.value} END`,
          initialized: true,
          updatedAt: sql`CASE WHEN ${siteConfig.initialized} = FALSE THEN CAST(${initAt.toISOString()} AS TIMESTAMPTZ) ELSE ${siteConfig.updatedAt} END`,
        },
      });

    return true;
  });
}
