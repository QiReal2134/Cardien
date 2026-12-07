/* ==========================================================================
   Profile Service · 昵称与 @handle 的统一校验 / 派生
   ========================================================================== */

import { RESERVED_NICKNAMES, USERNAME_PATTERN } from '../../shared/constants';
import { sanitizeNickname } from '../middleware/security';
import { evaluateForbiddenWords, normalizeText } from './moderation';
import type { ForbiddenWordRule } from './moderation';

export const NICKNAME_MAX_LENGTH = 24;

const PHONE_RE = /^1[3-9]\d{9}$/;
const IDENTITY_SEP_RE = /[\s_.\-\p{P}\p{S}\p{Z}]+/gu;

const NORMALIZED_RESERVED_SET: ReadonlySet<string> = new Set<string>(
  RESERVED_NICKNAMES.flatMap((entry) => {
    const norm = normalizeText(entry).trim();
    const collapsed = norm.replace(IDENTITY_SEP_RE, '');
    return collapsed && collapsed !== norm ? [norm, collapsed] : [norm];
  }).filter(Boolean),
);

/**
 * 判断昵称或 @handle 是否命中系统保留身份（含繁简、全角、混淆字形、空格/符号拆词）
 */
export function isReservedIdentity(raw: string): boolean {
  const norm = normalizeText(raw).trim();
  if (!norm) return false;
  if (NORMALIZED_RESERVED_SET.has(norm)) return true;
  const collapsed = norm.replace(IDENTITY_SEP_RE, '');
  return Boolean(collapsed) && NORMALIZED_RESERVED_SET.has(collapsed);
}

export type NicknameCheck =
  | { ok: true; name: string }
  | { ok: false; code: string; message: string };

export type HandleCheck =
  | { ok: true; username: string }
  | { ok: false; code: string; message: string };

/** 昵称统一校验：长度 / 保留名（繁简+拆词+混淆字形）/ 违禁词（调用方自行加载词库规则） */
export function validateNicknameWithRules(
  raw: unknown,
  rules: readonly ForbiddenWordRule[],
): NicknameCheck {
  const name = sanitizeNickname(raw);
  if (!name || name.length > NICKNAME_MAX_LENGTH) {
    return { ok: false, code: 'INVALID_INPUT', message: '昵称需为 1–24 个有效字符' };
  }
  if (isReservedIdentity(name)) {
    return { ok: false, code: 'RESERVED_NAME', message: '该昵称为系统保留名称，请更换其他昵称' };
  }
  const nameMod = evaluateForbiddenWords(rules as ForbiddenWordRule[], { content: name });
  if (nameMod.decision !== 'pass') {
    return { ok: false, code: 'FORBIDDEN_WORD', message: '昵称疑似包含不当词汇，请更换其他昵称' };
  }
  return { ok: true, name };
}

/** @handle（username）统一校验：NFKC / 格式 / 禁手机号 / 保留名 / 违禁词 */
export function validateHandleWithRules(
  raw: unknown,
  rules: readonly ForbiddenWordRule[],
): HandleCheck {
  const username = String(raw ?? '').normalize('NFKC').trim().toLowerCase();
  if (!username || !USERNAME_PATTERN.test(username) || PHONE_RE.test(username)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: '@ 名称需为 1–32 位字母、数字、下划线或中文（不能使用手机号格式）',
    };
  }
  if (isReservedIdentity(username)) {
    return {
      ok: false,
      code: 'RESERVED_NAME',
      message: '该 @ 名称为系统保留名称，请更换其他 @ 名称',
    };
  }
  const handleMod = evaluateForbiddenWords(rules as ForbiddenWordRule[], { content: username });
  if (handleMod.decision !== 'pass') {
    return {
      ok: false,
      code: 'FORBIDDEN_WORD',
      message: '@ 名称疑似包含不当词汇，请更换其他 @ 名称',
    };
  }
  return { ok: true, username };
}

/** 把任意昵称归一为可用的 @handle 基串（去空白 / 去非法字符 / 小写 / 截断） */
export function deriveHandleBase(raw: string): string {
  return String(raw || '')
    .normalize('NFKC')
    .replace(/\s+/g, '')
    .replace(/[^\p{L}\p{N}_]/gu, '')
    .toLowerCase()
    .slice(0, 32);
}

export function isUsableHandle(raw: string): boolean {
  const seed = deriveHandleBase(raw);
  return Boolean(seed) && USERNAME_PATTERN.test(seed) && !PHONE_RE.test(seed);
}
