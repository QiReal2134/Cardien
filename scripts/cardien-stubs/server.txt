import { Hono } from 'hono';
import type { PreparePoll } from './extension-contract';
import { ERROR_CODES } from '../shared/constants';
import { InviteConsumeError, type ConsumeInvite, type PreflightInvite, type BumpExp, type AwardExp, type SetExp, type LoadTitles, type LoadUserTitles } from './extension-contract';
import type { AppDeps, AppHonoEnv } from './routes/context';

// Pure core distribution: optional extension routes are not registered.
export async function cleanupExpiredTransfers(_db: AppDeps['db']): Promise<void> {}

export function createExtensionRoutes(_deps: AppDeps) {
  return new Hono<AppHonoEnv>();
}

const unavailable = () => new InviteConsumeError(ERROR_CODES.INVALID_INVITE_CODE, '邀请码插件未安装');
export const preflightInvite: PreflightInvite = async () => unavailable();
export const consumeInvite: ConsumeInvite = async () => { throw unavailable(); };

export const bumpUserExp: BumpExp = async () => null;
export const awardUserExp: AwardExp = async () => null;
export const setUserExpAndLevel: SetExp = async () => null;
export const loadCustomTitlesForUsers: LoadTitles = async () => new Map();
export const loadCustomTitlesForUser: LoadUserTitles = async () => [];
export const preparePoll: PreparePoll = () => ({ ok: false, status: 404, code: ERROR_CODES.NOT_FOUND, message: '投票插件未安装' });
