/* ==========================================================================
   Permissions · 38 位 BigInt 权限位掩码（全站 + 板块级）与后台统一能力映射
   前后端单一数据源（Single Source of Truth，根治 CODE-REVIEW P1-8 / P1-13）
   ========================================================================== */

import type { SiteMode } from './constants';

export const PERM = {
  ENTER_SITE: 1n << 0n,
  CREATE_POST: 1n << 1n,
  CREATE_COMMENT: 1n << 2n,
  LIKE_CONTENT: 1n << 3n,
  CREATE_VOTE: 1n << 4n,
  PIN_POST: 1n << 8n,
  MODERATE_POST: 1n << 12n,
  MANAGE_BLOCK: 1n << 16n,
  MANAGE_USER: 1n << 20n,
  ACCESS_ADMIN: 1n << 24n,
  MANAGE_CONFIG: 1n << 28n,
  /** 称号库（新建/编辑/删除称号 + 授予/收回）独立权限位，可单独授予管理员 */
  MANAGE_TITLE: 1n << 32n,
} as const;

export type PermKey = keyof typeof PERM;
export type PermFlag = (typeof PERM)[PermKey];

export const BLOCK_PERM = {
  VIEW: 1n << 0n,
  POST: 1n << 1n,
  MANAGE_MEMBER: 1n << 2n,
  PIN_POST: 1n << 3n,
} as const;

export type BlockPermKey = keyof typeof BLOCK_PERM;
export type BlockPermFlag = (typeof BLOCK_PERM)[BlockPermKey];

export type UserRole = 'user' | 'admin' | 'super_admin';
export type PermInput = bigint | string | number | null | undefined;

export const ALL_PERMISSIONS: bigint = (1n << 38n) - 1n;

export const DEFAULT_USER_PERMISSIONS: bigint =
  PERM.ENTER_SITE |
  PERM.CREATE_POST |
  PERM.CREATE_COMMENT |
  PERM.LIKE_CONTENT |
  PERM.CREATE_VOTE;

export const ALL_BLOCK_PERMISSIONS: bigint =
  BLOCK_PERM.VIEW | BLOCK_PERM.POST | BLOCK_PERM.MANAGE_MEMBER | BLOCK_PERM.PIN_POST;

/**
 * 版主预设权限：不含 ACCESS_ADMIN（修复 CODE-REVIEW P1-13 静默提权问题）
 */
export const MODERATOR_PERMISSIONS: bigint =
  DEFAULT_USER_PERMISSIONS | PERM.PIN_POST | PERM.MODERATE_POST;

/**
 * 常规后台管理员预设权限：用户管理、内容审核与称号库
 * 板块管理与站点配置属于站长（super_admin）专属能力
 */
export const ADMIN_PERMISSIONS: bigint =
  MODERATOR_PERMISSIONS | PERM.ACCESS_ADMIN | PERM.MANAGE_USER | PERM.MANAGE_TITLE;

/**
 * 禁言（isMuted）会一并剥夺的全部内容产出权限位：
 * 评论、根帖与投票，避免被禁言用户继续发帖/投票刷存在感
 */
export const MUTE_STRIP_PERMS: bigint =
  PERM.CREATE_COMMENT | PERM.CREATE_POST | PERM.CREATE_VOTE;

/**
 * 后台管理能力位：角色被降级为普通用户时必须一并回收，防止「降级但权限位残留」
 */
export const ADMIN_CAPABILITY_PERMS: bigint =
  PERM.ACCESS_ADMIN |
  PERM.MODERATE_POST |
  PERM.MANAGE_USER |
  PERM.MANAGE_BLOCK |
  PERM.MANAGE_CONFIG |
  PERM.MANAGE_TITLE |
  PERM.PIN_POST;

/**
 * 严格解析并按 38 位有效范围截断权限掩码
 */
export function parsePerm(raw: PermInput): bigint {
  if (typeof raw === 'bigint') {
    return raw >= 0n ? raw & ALL_PERMISSIONS : 0n;
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) return 0n;
    return BigInt(raw) & ALL_PERMISSIONS;
  }
  if (raw === null || raw === undefined || raw === '') return 0n;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) return 0n;
  try {
    const val = BigInt(str);
    return val >= 0n ? val & ALL_PERMISSIONS : 0n;
  } catch {
    return 0n;
  }
}

export function hasPerm(userPerm: PermInput, flag: bigint): boolean {
  if (typeof flag !== 'bigint' || flag <= 0n || (flag & ~ALL_PERMISSIONS) !== 0n) {
    return false;
  }
  return (parsePerm(userPerm) & flag) === flag;
}

export function hasAnyPerm(userPerm: PermInput, flags: readonly bigint[]): boolean {
  if (!flags.length) return false;
  const perm = parsePerm(userPerm);
  return flags.some((flag) => flag > 0n && (flag & ~ALL_PERMISSIONS) === 0n && (perm & flag) === flag);
}

export function hasBlockPerm(memberPerm: PermInput, flag: bigint): boolean {
  if (typeof flag !== 'bigint' || flag <= 0n || (flag & ~ALL_BLOCK_PERMISSIONS) !== 0n) {
    return false;
  }
  return (parsePerm(memberPerm) & ALL_BLOCK_PERMISSIONS & flag) === flag;
}

/** 全站发文资格；具体板块仍单独判断。 */
export function canPublishRootPost(
  user: { permissions: PermInput; role: string } | null, mode: SiteMode,
): boolean {
  return Boolean(user && hasPerm(user.permissions, PERM.CREATE_POST) && (mode !== 'blog' || isSiteOwner(user.role)));
}

/** 站长（super_admin）身份判定：仅依据角色，不看权限位。 */
export function isSiteOwner(role?: UserRole | string | null): boolean {
  return role === 'super_admin';
}

/**
 * 板块全量管理（新建/编辑/删除板块、访问全部私密板块）仅限站长（super_admin）
 * 即使权限位被误授予普通管理员也必须拒绝
 */
export function canManageAllBlocks(
  userPerm: PermInput,
  role?: UserRole | string | null,
): boolean {
  if (role !== 'super_admin') return false;
  return hasPerm(userPerm, PERM.MANAGE_BLOCK);
}

/* ==========================================================================
   后台统一能力表（ADMIN_CAPS）与 canAdminCap()
   前后端路由守卫、菜单可见性与 API 鉴权共享同一映射，彻底根治 P1-8
   ========================================================================== */

export interface AdminCapRequirement {
  readonly key: AdminCapKey;
  readonly label: string;
  readonly all: readonly PermFlag[];
  readonly any?: readonly PermFlag[];
}

export const ADMIN_CAPS = {
  overview: {
    key: 'overview',
    label: '后台概览',
    all: [PERM.ACCESS_ADMIN],
  },
  ipLogs: {
    key: 'ipLogs',
    label: 'IP 访问日志',
    all: [PERM.ACCESS_ADMIN],
    any: [PERM.MANAGE_CONFIG, PERM.MANAGE_USER],
  },
  moderatePost: {
    key: 'moderatePost',
    label: '内容审核',
    all: [PERM.ACCESS_ADMIN, PERM.MODERATE_POST],
  },
  forbiddenWords: {
    key: 'forbiddenWords',
    label: '违禁词管理',
    all: [PERM.ACCESS_ADMIN, PERM.MODERATE_POST],
  },
  manageConfig: {
    key: 'manageConfig',
    label: '站点配置',
    all: [PERM.ACCESS_ADMIN, PERM.MANAGE_CONFIG],
  },
  manageUsers: {
    key: 'manageUsers',
    label: '用户管理',
    all: [PERM.ACCESS_ADMIN, PERM.MANAGE_USER],
  },
  manageTitles: {
    key: 'manageTitles',
    label: '称号库',
    all: [PERM.ACCESS_ADMIN, PERM.MANAGE_TITLE],
  },
  manageBlocks: {
    key: 'manageBlocks',
    label: '板块管理',
    all: [PERM.ACCESS_ADMIN, PERM.MANAGE_BLOCK],
  },
} as const;

export type AdminCapKey = keyof typeof ADMIN_CAPS;

export const ADMIN_CAP_KEYS = Object.keys(ADMIN_CAPS) as readonly AdminCapKey[];

/**
 * 站长（super_admin）专属能力：即使权限位被误授予普通管理员也必须拒绝
 * （板块管理 MANAGE_BLOCK 可由站长按需授予普通管理员，默认不在 ADMIN_PERMISSIONS 中）
 */
export const OWNER_ONLY_CAPS: readonly AdminCapKey[] = ['manageConfig'];

export function isOwnerOnlyCap(cap: AdminCapKey): boolean {
  return OWNER_ONLY_CAPS.includes(cap);
}

/**
 * 统一判定当前权限位是否满足指定的后台管理能力（默认 Fail-Closed）
 * 站长专属能力无条件要求 role === 'super_admin'（未传 role 或非 super_admin 一律拒绝）
 */
export function canAdminCap(
  userPerm: PermInput,
  cap: AdminCapKey,
  role?: UserRole | string | null,
): boolean {
  const requirement = ADMIN_CAPS[cap] as AdminCapRequirement | undefined;
  if (!requirement) return false;

  if (isOwnerOnlyCap(cap) && role !== 'super_admin') {
    return false;
  }

  const perm = parsePerm(userPerm);
  for (const flag of requirement.all) {
    if ((perm & flag) !== flag) return false;
  }
  if (requirement.any && requirement.any.length > 0) {
    return requirement.any.some((flag) => (perm & flag) === flag);
  }
  return true;
}

/** 别名导出，兼容架构文档中的 canCap 命名 */
export const canCap = canAdminCap;

/* ==========================================================================
   op 等级（操作权限层级）
   统一规则：操作方只能改动 op 严格低于自己的目标；同级与更高一律拒绝。
   ========================================================================== */

export const OP_LEVEL = {
  /** 普通用户 */
  USER: 0,
  /** 角色为 user 但持有 ACCESS_ADMIN 的后台账号 */
  BACKOFFICE: 1,
  /** 管理员 */
  ADMIN: 2,
  /** 站长 */
  OWNER: 3,
} as const;

export type OpLevel = (typeof OP_LEVEL)[keyof typeof OP_LEVEL];

export interface OpLevelInput {
  role?: UserRole | string | null;
  permissions?: PermInput;
}

/**
 * 由角色 + 权限位推导 op 等级（单一数据源，前后端共用）。
 * 站长只认 role，不看权限位残留；普通用户持有 ACCESS_ADMIN 记为后台账号。
 */
export function getOpLevel(input: OpLevelInput = {}): OpLevel {
  const role = input.role ?? 'user';
  if (role === 'super_admin') return OP_LEVEL.OWNER;
  if (role === 'admin') return OP_LEVEL.ADMIN;
  return hasPerm(input.permissions ?? 0n, PERM.ACCESS_ADMIN)
    ? OP_LEVEL.BACKOFFICE
    : OP_LEVEL.USER;
}

/**
 * 操作方能否改动目标：仅当目标 op 严格低于操作方时放行。
 * 同级（含自己）一律拒绝，防止同级管理员互相降级、封禁或授予称号。
 */
export function canOperateOn(
  actor: OpLevelInput,
  target: OpLevelInput,
): boolean {
  return getOpLevel(target) < getOpLevel(actor);
}

export function getAdminCaps(
  userPerm: PermInput,
  role?: UserRole | string | null,
): Record<AdminCapKey, boolean> {
  const perm = parsePerm(userPerm);
  return {
    overview: canAdminCap(perm, 'overview', role),
    ipLogs: canAdminCap(perm, 'ipLogs', role),
    moderatePost: canAdminCap(perm, 'moderatePost', role),
    forbiddenWords: canAdminCap(perm, 'forbiddenWords', role),
    manageConfig: canAdminCap(perm, 'manageConfig', role),
    manageUsers: canAdminCap(perm, 'manageUsers', role),
    manageTitles: canAdminCap(perm, 'manageTitles', role),
    manageBlocks: canAdminCap(perm, 'manageBlocks', role),
  };
}

export function listAdminCaps(userPerm: PermInput, role?: UserRole | string | null): AdminCapKey[] {
  const perm = parsePerm(userPerm);
  return ADMIN_CAP_KEYS.filter((cap) => canAdminCap(perm, cap, role));
}

/* ==========================================================================
   昵称色计算（全量对齐 TDesign 官方色板，保证亮/暗双模式对比度）
   ========================================================================== */

export const LEVEL_COLORS = [
  '#5E5E5E', // Lv1 TDesign Gray-9
  '#008858', // Lv2 TDesign Success-6
  '#0052D9', // Lv3 TDesign Brand-7 (Tencent Blue)
  '#366EF4', // Lv4 TDesign Brand-6
  '#BE5A00', // Lv5/Lv6 TDesign Warning-6
  '#D54941', // TDesign Error-6
] as const;

export const SUPER_ADMIN_NAME_COLOR = '#946600';
export const ADMIN_NAME_COLOR = '#C93E37';

export function computeNameColor(role: string | null | undefined, level: number | null | undefined = 1): string {
  if (role === 'super_admin') return SUPER_ADMIN_NAME_COLOR;
  if (role === 'admin') return ADMIN_NAME_COLOR;
  const idx = Math.max(0, Math.min(LEVEL_COLORS.length - 2, (Number(level) || 1) - 1));
  return LEVEL_COLORS[idx] ?? LEVEL_COLORS[0];
}
