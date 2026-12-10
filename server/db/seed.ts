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
  { id: 'b_discussion', slug: 'discussion', name: '讨论', description: '', isAnonymous: false, isPrivate: false, sortOrder: 1 },
  { id: 'b_confession', slug: 'confession', name: '表白墙', description: '', isAnonymous: true, isPrivate: false, sortOrder: 2 },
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
  const userPwd = options.userPassword || env?.SEED_USER_PASSWORD || 'student123456';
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
          name: '三食堂干饭王',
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
          name: '熬夜写不完论文',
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

    /* 3. Starter root posts (discussion, confession, + 1 pending review item) */
    await tx
      .insert(posts)
      .values([
        {
          id: '849201736451',
          authorId: adminId,
          blockId: 'b_discussion',
          parentId: null,
          title: '期末周北馆、南馆延时到 23:30，顺便提醒别拿空水瓶占座',
          content:
            '下周一起北馆和南馆自习区统一延迟到 23:30 闭馆。另：保洁阿姨每天下午两点会清一次无人占座的书本和空矿泉水瓶，离开超过一小时记得把东西收好。',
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
          blockId: 'b_discussion',
          parentId: null,
          title: '计组和数据结构期末咋抱佛脚？把近三年大题坑点翻了一遍',
          content:
            '这两天刷完前几届的回忆卷，发现 Cache 映射、流水线冒险和 B+ 树删除几乎年年换皮出。我先把易错点列出来了，有选同一位老师课的欢迎楼下补刀。',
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
          blockId: 'b_confession',
          parentId: null,
          title: '捞一下周三晚在北馆三楼借我 Type-C 充电线的男生',
          content:
            '当时电脑只剩 3% 电量，实验报告还没导出差点当场去世……借完线太急了没来得及请喝奶茶，看到的话评论区冒个泡！',
          mediaIds: [],
          pollJson: null,
          isAnonymous: true,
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
          title: '周六南区操场校园跑接力赛，我们队还差一个跑最后一棒的',
          content:
            '周六上午 9:00 南区田径场检录，不卷配速重在凑齐拿个二课学分，跑完队里请喝冰美式，有意直接留楼。',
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
          content: '终于延时了，上礼拜十点就被赶出来回宿舍根本学不进去',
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
          content: '北馆三楼靠窗那排插座有一半是松的，大家带个插排或者避开 14 号桌',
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
          content: '求一份电子版！去年计组大题还考了浮点加减法对阶，别漏了',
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
          content: '先蹲个后续，顺便提醒大家实验报告记得开自动保存（血泪教训）',
          mediaIds: [],
          isAnonymous: true,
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
          detail: { message: '置顶帖子《期末周北馆、南馆延时到 23:30，顺便提醒别拿空水瓶占座》' },
          createdAt: at(-175),
        },
        {
          id: 'log_seed_2',
          actorId: stu1Id,
          actorName: '三食堂干饭王',
          action: 'submit_review_forbidden',
          targetType: 'post',
          targetId: '518293047162',
          detail: { message: '提交帖子《周六南区操场校园跑接力赛，我们队还差一个跑最后一棒的》，等待审核' },
          createdAt: at(-10),
        },
      ])
      .onConflictDoNothing();

    /* 6. Mark site initialized atomically as the final step of the transaction */
    const initConfig = {
      ...DEFAULT_SITE_CONFIG,
      siteIntro: '',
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
