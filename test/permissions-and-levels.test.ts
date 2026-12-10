import { describe, expect, it } from 'vitest';
import {
  ADMIN_CAPS,
  ADMIN_CAP_KEYS,
  ADMIN_PERMISSIONS,
  ALL_BLOCK_PERMISSIONS,
  ALL_PERMISSIONS,
  BLOCK_PERM,
  DEFAULT_USER_PERMISSIONS,
  MODERATOR_PERMISSIONS,
  PERM,
  canAdminCap,
  canCap,
  canOperateOn,
  computeNameColor,
  getAdminCaps,
  getOpLevel,
  hasAnyPerm,
  hasBlockPerm,
  hasPerm,
  listAdminCaps,
  parsePerm,
  OP_LEVEL,
  type AdminCapKey,
} from '@shared/permissions';
import {
  LEVEL_THRESHOLDS,
  MAX_LEVEL,
  computeCheckinExp,
  computeLevelFromExp,
  computeLevelInfo,
  computeNextUserLevelState,
  getShanghaiDateKey,
  getShanghaiYesterdayKey,
  getUserInviteQuota,
  normalizeSpecialTitle,
  resolveUserTitles,
} from '@shared/levels';

describe('38-bit BigInt permissions', () => {
  it('ALL_PERMISSIONS covers exactly 38 bits', () => {
    expect(ALL_PERMISSIONS).toBe((1n << 38n) - 1n);
    expect(ALL_PERMISSIONS.toString(2)).toHaveLength(38);
  });

  it('every PERM flag is a single bit inside the 38-bit mask', () => {
    const seen = new Set<bigint>();
    for (const flag of Object.values(PERM)) {
      expect(flag > 0n).toBe(true);
      expect(flag & (flag - 1n)).toBe(0n);
      expect(flag & ~ALL_PERMISSIONS).toBe(0n);
      expect(seen.has(flag)).toBe(false);
      seen.add(flag);
    }
  });

  it('DEFAULT_USER_PERMISSIONS = 31 (matches DB default BIGINT 31)', () => {
    expect(DEFAULT_USER_PERMISSIONS).toBe(31n);
  });

  it('parsePerm strictly validates input and truncates to 38 bits (P1-13)', () => {
    expect(parsePerm(undefined)).toBe(0n);
    expect(parsePerm(null)).toBe(0n);
    expect(parsePerm('')).toBe(0n);
    expect(parsePerm('abc')).toBe(0n);
    expect(parsePerm('-1')).toBe(0n);
    expect(parsePerm('1e5')).toBe(0n);
    expect(parsePerm('0x10')).toBe(0n);
    expect(parsePerm(-5n)).toBe(0n);
    expect(parsePerm(-5)).toBe(0n);
    expect(parsePerm(1.5)).toBe(0n);
    expect(parsePerm(Number.MAX_SAFE_INTEGER + 10)).toBe(0n);
    expect(parsePerm('31')).toBe(31n);
    expect(parsePerm(' 31 ')).toBe(31n);
    expect(parsePerm(31)).toBe(31n);
    // bits >= 38 must be stripped
    const huge = (1n << 50n) | (1n << 38n) | PERM.ACCESS_ADMIN;
    expect(parsePerm(huge)).toBe(PERM.ACCESS_ADMIN);
    expect(parsePerm(huge.toString())).toBe(PERM.ACCESS_ADMIN);
  });

  it('hasPerm requires every bit of the flag and rejects invalid flags', () => {
    expect(hasPerm(DEFAULT_USER_PERMISSIONS, PERM.CREATE_POST)).toBe(true);
    expect(hasPerm(DEFAULT_USER_PERMISSIONS, PERM.ACCESS_ADMIN)).toBe(false);
    expect(hasPerm(DEFAULT_USER_PERMISSIONS, PERM.CREATE_POST | PERM.ACCESS_ADMIN)).toBe(false);
    expect(hasPerm(ALL_PERMISSIONS, 0n)).toBe(false);
    expect(hasPerm(ALL_PERMISSIONS, -1n)).toBe(false);
    expect(hasPerm(ALL_PERMISSIONS, 1n << 40n)).toBe(false);
    expect(hasPerm(String(PERM.MODERATE_POST), PERM.MODERATE_POST)).toBe(true);
  });

  it('hasAnyPerm matches at least one valid flag', () => {
    expect(hasAnyPerm(PERM.MANAGE_USER, [PERM.MANAGE_CONFIG, PERM.MANAGE_USER])).toBe(true);
    expect(hasAnyPerm(PERM.MANAGE_BLOCK, [PERM.MANAGE_CONFIG, PERM.MANAGE_USER])).toBe(false);
    expect(hasAnyPerm(ALL_PERMISSIONS, [])).toBe(false);
  });

  it('MODERATOR_PERMISSIONS does NOT include ACCESS_ADMIN (P1-13 silent escalation)', () => {
    expect(hasPerm(MODERATOR_PERMISSIONS, PERM.ACCESS_ADMIN)).toBe(false);
    expect(hasPerm(MODERATOR_PERMISSIONS, PERM.MODERATE_POST)).toBe(true);
    expect(hasPerm(MODERATOR_PERMISSIONS, PERM.PIN_POST)).toBe(true);
    expect(canAdminCap(MODERATOR_PERMISSIONS, 'overview')).toBe(false);
    expect(listAdminCaps(MODERATOR_PERMISSIONS)).toEqual([]);
  });

  it('ADMIN_PERMISSIONS excludes MANAGE_CONFIG', () => {
    expect(hasPerm(ADMIN_PERMISSIONS, PERM.ACCESS_ADMIN)).toBe(true);
    expect(hasPerm(ADMIN_PERMISSIONS, PERM.MANAGE_CONFIG)).toBe(false);
  });
});

describe('block permissions', () => {
  it('ALL_BLOCK_PERMISSIONS is the union of 4 block flags', () => {
    expect(ALL_BLOCK_PERMISSIONS).toBe(15n);
  });

  it('hasBlockPerm ignores site-level bits and rejects out-of-range flags', () => {
    expect(hasBlockPerm(BLOCK_PERM.VIEW | BLOCK_PERM.POST, BLOCK_PERM.POST)).toBe(true);
    expect(hasBlockPerm(BLOCK_PERM.VIEW, BLOCK_PERM.POST)).toBe(false);
    expect(hasBlockPerm(ALL_PERMISSIONS, 1n << 5n)).toBe(false);
    expect(hasBlockPerm(ALL_PERMISSIONS, 0n)).toBe(false);
    // member mask has only bit 16 set (site MANAGE_BLOCK): no block perms
    expect(hasBlockPerm(PERM.MANAGE_BLOCK, BLOCK_PERM.VIEW)).toBe(false);
    expect(hasBlockPerm('15', BLOCK_PERM.PIN_POST)).toBe(true);
  });
});

describe('unified ADMIN_CAPS (P1-8 single source of truth)', () => {
  const caps: AdminCapKey[] = [
    'overview',
    'ipLogs',
    'moderatePost',
    'forbiddenWords',
    'manageConfig',
    'manageUsers',
    'manageTitles',
    'manageBlocks',
  ];

  it('exposes every expected capability key', () => {
    expect([...ADMIN_CAP_KEYS].sort()).toEqual([...caps].sort());
  });

  it('every capability requires ACCESS_ADMIN (fail-closed)', () => {
    for (const cap of caps) {
      expect(ADMIN_CAPS[cap].all).toContain(PERM.ACCESS_ADMIN);
      const withoutAdmin = ALL_PERMISSIONS & ~PERM.ACCESS_ADMIN;
      expect(canAdminCap(withoutAdmin, cap)).toBe(false);
      expect(canAdminCap(withoutAdmin, cap, 'super_admin')).toBe(false);
      // 站长专属能力也必须显式传入 super_admin 才放行
      expect(canAdminCap(ALL_PERMISSIONS, cap, 'super_admin')).toBe(true);
    }
  });

  it('owner-only caps are fail-closed without an explicit super_admin role', () => {
    for (const cap of ['manageConfig'] as const) {
      expect(canAdminCap(ALL_PERMISSIONS, cap)).toBe(false);
      expect(canAdminCap(ALL_PERMISSIONS, cap, undefined)).toBe(false);
      expect(canAdminCap(ALL_PERMISSIONS, cap, null)).toBe(false);
      expect(canAdminCap(ALL_PERMISSIONS, cap, 'admin')).toBe(false);
      expect(canAdminCap(ALL_PERMISSIONS, cap, 'user')).toBe(false);
      expect(canAdminCap(ALL_PERMISSIONS, cap, 'super_admin')).toBe(true);
      expect(getAdminCaps(ALL_PERMISSIONS)[cap]).toBe(false);
      expect(getAdminCaps(ALL_PERMISSIONS, 'super_admin')[cap]).toBe(true);
    }
  });

  it('ipLogs = ACCESS_ADMIN + (MANAGE_CONFIG | MANAGE_USER) — matches v1 server', () => {
    expect(canAdminCap(PERM.ACCESS_ADMIN, 'ipLogs')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MODERATE_POST, 'ipLogs')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_CONFIG, 'ipLogs')).toBe(true);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_USER, 'ipLogs')).toBe(true);
  });

  it('forbiddenWords / moderatePost = ACCESS_ADMIN + MODERATE_POST', () => {
    for (const cap of ['forbiddenWords', 'moderatePost'] as const) {
      expect(canAdminCap(PERM.ACCESS_ADMIN, cap)).toBe(false);
      expect(canAdminCap(PERM.MODERATE_POST, cap)).toBe(false);
      expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MODERATE_POST, cap)).toBe(true);
    }
  });

  it('manageConfig / manageUsers / manageTitles / manageBlocks require their specific bit', () => {
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_USER, 'manageConfig', 'super_admin')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_CONFIG, 'manageConfig', 'super_admin')).toBe(true);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_CONFIG, 'manageUsers')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_USER, 'manageUsers')).toBe(true);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_BLOCK, 'manageBlocks', 'super_admin')).toBe(true);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_BLOCK, 'manageBlocks', 'admin')).toBe(true);
    expect(canAdminCap(PERM.ACCESS_ADMIN, 'manageBlocks', 'admin')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN, 'manageBlocks', 'super_admin')).toBe(false);
    /* 称号库是独立权限位：仅有 MANAGE_USER 不再放行 */
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_USER, 'manageTitles')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_TITLE, 'manageTitles')).toBe(true);
    expect(canAdminCap(PERM.MANAGE_TITLE, 'manageTitles')).toBe(false);
    expect(canAdminCap(PERM.ACCESS_ADMIN | PERM.MANAGE_TITLE, 'manageUsers')).toBe(false);
  });

  it('unknown cap is denied; canCap alias is identical', () => {
    expect(canAdminCap(ALL_PERMISSIONS, 'nope' as AdminCapKey)).toBe(false);
    expect(canCap).toBe(canAdminCap);
  });

  it('getAdminCaps / listAdminCaps agree with canAdminCap for an admin-preset user', () => {
    const map = getAdminCaps(ADMIN_PERMISSIONS);
    for (const cap of caps) {
      expect(map[cap]).toBe(canAdminCap(ADMIN_PERMISSIONS, cap));
    }
    expect(map.manageConfig).toBe(false);
    expect(map.ipLogs).toBe(true);
    expect(listAdminCaps(ADMIN_PERMISSIONS)).toEqual(caps.filter((c) => map[c]));
  });

  it('string permissions (as serialized by API) produce the same verdicts', () => {
    const perm = PERM.ACCESS_ADMIN | PERM.MODERATE_POST;
    expect(getAdminCaps(perm.toString())).toEqual(getAdminCaps(perm));
  });
});

describe('op level hierarchy (只能操作 op 严格低于自己的账号)', () => {
  const owner = { role: 'super_admin', permissions: ALL_PERMISSIONS };
  const admin = { role: 'admin', permissions: ADMIN_PERMISSIONS };
  const backoffice = { role: 'user', permissions: DEFAULT_USER_PERMISSIONS | PERM.ACCESS_ADMIN };
  const plain = { role: 'user', permissions: DEFAULT_USER_PERMISSIONS };

  it('derives op level from role + permission bits', () => {
    expect(getOpLevel(owner)).toBe(OP_LEVEL.OWNER);
    expect(getOpLevel(admin)).toBe(OP_LEVEL.ADMIN);
    expect(getOpLevel(backoffice)).toBe(OP_LEVEL.BACKOFFICE);
    expect(getOpLevel(plain)).toBe(OP_LEVEL.USER);
    /* 站长只看 role，不看权限位残留 */
    expect(getOpLevel({ role: 'super_admin', permissions: 0n })).toBe(OP_LEVEL.OWNER);
    expect(getOpLevel({ role: 'admin', permissions: 0n })).toBe(OP_LEVEL.ADMIN);
    expect(getOpLevel({})).toBe(OP_LEVEL.USER);
  });

  it('only strictly lower op targets are operable', () => {
    // 站长：可操作管理员 / 后台账号 / 普通用户，不可操作其他站长
    expect(canOperateOn(owner, admin)).toBe(true);
    expect(canOperateOn(owner, backoffice)).toBe(true);
    expect(canOperateOn(owner, plain)).toBe(true);
    expect(canOperateOn(owner, owner)).toBe(false);

    // 管理员：可操作后台账号 / 普通用户，不可操作同级管理员与站长
    expect(canOperateOn(admin, backoffice)).toBe(true);
    expect(canOperateOn(admin, plain)).toBe(true);
    expect(canOperateOn(admin, admin)).toBe(false);
    expect(canOperateOn(admin, owner)).toBe(false);

    // 后台账号：只能操作普通用户
    expect(canOperateOn(backoffice, plain)).toBe(true);
    expect(canOperateOn(backoffice, backoffice)).toBe(false);
    expect(canOperateOn(backoffice, admin)).toBe(false);

    // 普通用户：谁都不能操作
    expect(canOperateOn(plain, plain)).toBe(false);
  });
});

describe('levels & EXP', () => {
  it('thresholds are 0/50/150/350/700/1200', () => {
    expect([...LEVEL_THRESHOLDS]).toEqual([0, 50, 150, 350, 700, 1200]);
    expect(MAX_LEVEL).toBe(6);
  });

  it('computeLevelFromExp boundaries', () => {
    expect(computeLevelFromExp(-10)).toBe(1);
    expect(computeLevelFromExp(0)).toBe(1);
    expect(computeLevelFromExp(49)).toBe(1);
    expect(computeLevelFromExp(50)).toBe(2);
    expect(computeLevelFromExp(149)).toBe(2);
    expect(computeLevelFromExp(150)).toBe(3);
    expect(computeLevelFromExp(699)).toBe(4);
    expect(computeLevelFromExp(700)).toBe(5);
    expect(computeLevelFromExp(1200)).toBe(6);
    expect(computeLevelFromExp(999999)).toBe(6);
    expect(computeLevelFromExp('abc')).toBe(1);
  });

  it('computeLevelInfo progress & min level floor', () => {
    const info = computeLevelInfo(100);
    expect(info.level).toBe(2);
    expect(info.progressPct).toBe(50);
    expect(info.nextLevelExp).toBe(150);
    expect(computeLevelInfo(10, 4).level).toBe(4);
    expect(computeLevelInfo(5000).isMax).toBe(true);
    expect(computeLevelInfo(5000).progressPct).toBe(100);
  });

  it('computeNextUserLevelState applies delta exactly once (P1-2 no double count)', () => {
    // Old MySQL bug: 40 + 2*15 = 70 >= 50 -> wrongly Lv2. Correct: 40 + 15 = 55 -> Lv2 too, so use tighter case.
    const s1 = computeNextUserLevelState(30, 1, 15);
    expect(s1.exp).toBe(45);
    expect(s1.level).toBe(1); // 30 + 2*15 = 60 would have been Lv2
    const s2 = computeNextUserLevelState(1185, 5, 15);
    expect(s2.exp).toBe(1200);
    expect(s2.level).toBe(6);
    const s3 = computeNextUserLevelState(1180, 5, 15);
    expect(s3.level).toBe(5);
  });

  it('computeNextUserLevelState never lowers level and ignores negative delta', () => {
    const s = computeNextUserLevelState(10, 4, -100);
    expect(s.exp).toBe(10);
    expect(s.level).toBe(4);
  });

  it('nameColor follows role and level', () => {
    expect(computeNextUserLevelState(0, 1, 50).nameColor).toBe(computeNameColor('user', 2));
    expect(computeNextUserLevelState(0, 1, 0, 'super_admin').nameColor).toBe('#946600');
    expect(computeNextUserLevelState(0, 1, 0, 'admin').nameColor).toBe('#C93E37');
    expect(computeNameColor('user', 6)).toBe(computeNameColor('user', 5));
  });

  it('checkin EXP: 15 base + 2/day streak bonus capped at 7 days', () => {
    expect(computeCheckinExp(1)).toBe(15);
    expect(computeCheckinExp(2)).toBe(17);
    expect(computeCheckinExp(8)).toBe(29);
    expect(computeCheckinExp(100)).toBe(29);
    expect(computeCheckinExp(0)).toBe(15);
  });

  it('Shanghai date keys roll over at 16:00 UTC', () => {
    const t = Date.UTC(2026, 0, 1, 15, 59, 0);
    expect(getShanghaiDateKey(t)).toBe('2026-01-01');
    expect(getShanghaiDateKey(t + 60_000)).toBe('2026-01-02');
    expect(getShanghaiYesterdayKey(t + 60_000)).toBe('2026-01-01');
  });

  it('special titles', () => {
    expect(normalizeSpecialTitle('Owner')).toBe('dev');
    expect(normalizeSpecialTitle('Ownner')).toBe('dev');
    expect(normalizeSpecialTitle('dev')).toBe('dev');
    expect(normalizeSpecialTitle('Hacker')).toBeNull();
    expect(resolveUserTitles({ level: 3, role: 'super_admin' }).titles).toEqual(['Lv3', 'dev']);
    expect(resolveUserTitles({ level: 9, role: 'user' }).titles).toEqual(['Lv6']);
  });

  it('invite quotas by level and role', () => {
    expect(getUserInviteQuota({ level: 1, role: 'user' })).toBe(2);
    expect(getUserInviteQuota({ level: 2, role: 'user' })).toBe(5);
    expect(getUserInviteQuota({ level: 3, role: 'user' })).toBe(15);
    expect(getUserInviteQuota({ level: 4, role: 'user' })).toBe(30);
    expect(getUserInviteQuota({ level: 5, role: 'user' })).toBe(40);
    expect(getUserInviteQuota({ level: 6, role: 'user' })).toBe(70);
    expect(getUserInviteQuota({ level: 1, role: 'admin' })).toBe(500);
    expect(getUserInviteQuota({ level: 6, role: 'admin' })).toBe(500);
    expect(getUserInviteQuota({ level: 1, role: 'user', specialTitle: 'Admin' })).toBe(500);
    expect(getUserInviteQuota({ level: 6, role: 'super_admin' })).toBeNull();
    expect(getUserInviteQuota({ level: 1, role: 'user', specialTitle: 'dev' })).toBeNull();
  });
});
