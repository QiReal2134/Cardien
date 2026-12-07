/* ==========================================================================
   Profile Service · 昵称与 @handle 的统一校验 / 派生
   ========================================================================== */

import { RESERVED_NICKNAME_SET, USERNAME_PATTERN } from '../../shared/constants';
import { sanitizeNickname } from '../middleware/security';
import { evaluateForbiddenWords, foldConfusables } from './moderation';
import type { ForbiddenWordRule } from './moderation';

export const NICKNAME_MAX_LENGTH = 24;

const PHONE_RE = /^1[3-9]\d{9}$/;

export type NicknameCheck =
  | { ok: true; name: string }
  | { ok: false; code: string; message: string };

/** 昵称统一校验：长度 / 保留名 / 违禁词（调用方自行加载词库规则） */
export function validateNicknameWithRules(
  raw: unknown,
  rules: readonly ForbiddenWordRule[],
): NicknameCheck {
  const name = sanitizeNickname(raw);
  if (!name || name.length > NICKNAME_MAX_LENGTH) {
    return { ok: false, code: 'INVALID_INPUT', message: '昵称需为 1–24 个有效字符' };
  }
  if (RESERVED_NICKNAME_SET.has(foldConfusables(name).toLowerCase())) {
    return { ok: false, code: 'RESERVED_NAME', message: '该昵称为系统保留名称，请更换其他昵称' };
  }
  const nameMod = evaluateForbiddenWords(rules as ForbiddenWordRule[], { content: name });
  if (nameMod.decision !== 'pass') {
    return { ok: false, code: 'FORBIDDEN_WORD', message: '昵称疑似包含不当词汇，请更换其他昵称' };
  }
  return { ok: true, name };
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
