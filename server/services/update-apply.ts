/* ==========================================================================
   Update Apply Service · 后台「立即更新」的触发与状态读取
   --------------------------------------------------------------------------
   约束（见 RELEASE.md / deploy/cardien-api.service）：
     API 进程运行在 NoNewPrivileges=true + ProtectSystem=strict 下，既不能 git/装依赖，
     也不能写 node_modules、不能重启自身。因此这里【只做两件事】：
       1) 把更新请求写进状态目录的 request.json（原子写）；
       2) 读取 update-runner.sh / update.sh 写回的 status.json 供后台展示进度。
     真正的更新由 systemd `cardien-update.path` 监测到 request.json 变化后，
     以 root 拉起 `cardien-update.service` → `deploy/update-runner.sh` 执行。
   ========================================================================== */

import { updateComponent, type UpdateComponent } from '../../shared/updates';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { access, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_UPDATE_STATE_DIR = '/var/lib/cardien/update';
export const UPDATE_REQUEST_FILE = 'request.json';
export const UPDATE_STATUS_FILE = 'status.json';

/** 严格语义化版本格式（禁止 `..` 与超长标签） */
export const UPDATE_TARGET_TAG_MAX_LEN = 64;
export const UPDATE_TARGET_TAG_RE =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;

export function isValidUpdateTargetTag(raw: string): boolean {
  return (
    raw.length > 0 &&
    raw.length <= UPDATE_TARGET_TAG_MAX_LEN &&
    !raw.includes('..') &&
    UPDATE_TARGET_TAG_RE.test(raw)
  );
}

/** queued/running 状态超过该时长视为「更新服务未接管」，允许重新触发 */
export const UPDATE_STALE_MS = 15 * 60_000;
const LOG_TAIL_MAX_LENGTH = 4000;

export type UpdateState = 'idle' | 'queued' | 'running' | 'success' | 'failed';

export interface UpdateStatus {
  component: UpdateComponent;
  state: UpdateState;
  step: string | null;
  message: string | null;
  requestId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  logTail: string | null;
  /** queued/running 但长时间无进展：多半是没装 cardien-update.path 单元 */
  stale: boolean;
}

export interface UpdateRequestPayload {
  component: UpdateComponent;
  id: string;
  requestedAt: string;
  requestedBy: string;
  targetTag: string | null;
}

export type RequestUpdateResult =
  | { ok: true; request: UpdateRequestPayload }
  | { ok: false; reason: 'not_configured'; message: string }
  | { ok: false; reason: 'in_progress'; message: string; status: UpdateStatus }
  | { ok: false; reason: 'write_failed'; message: string };

const IDLE_STATUS: UpdateStatus = {
  component: 'core',
  state: 'idle',
  step: null,
  message: null,
  requestId: null,
  startedAt: null,
  finishedAt: null,
  updatedAt: null,
  fromVersion: null,
  toVersion: null,
  logTail: null,
  stale: false,
};

export function resolveUpdateStateDir(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  return trimmed || DEFAULT_UPDATE_STATE_DIR;
}

function asString(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val : null;
}

function normalizeState(val: unknown): UpdateState {
  return val === 'queued' || val === 'running' || val === 'success' || val === 'failed'
    ? val
    : 'idle';
}

function truncateLog(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const text = val.trim();
  if (!text) return null;
  return text.length > LOG_TAIL_MAX_LENGTH ? text.slice(-LOG_TAIL_MAX_LENGTH) : text;
}

/** 读取 status.json；文件缺失/损坏一律回退 idle，绝不抛错 */
export async function readUpdateStatus(dir: string, nowMs = Date.now()): Promise<UpdateStatus> {
  let raw: string;
  try {
    raw = await readFile(join(dir, UPDATE_STATUS_FILE), 'utf8');
  } catch {
    return { ...IDLE_STATUS };
  }

  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...IDLE_STATUS };
    parsed = value as Record<string, unknown>;
  } catch {
    return { ...IDLE_STATUS };
  }

  const state = normalizeState(parsed.state);
  const updatedAt = asString(parsed.updatedAt);
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  const inProgress = state === 'queued' || state === 'running';
  const stale = inProgress
    ? !Number.isFinite(updatedMs) || nowMs - updatedMs > UPDATE_STALE_MS
    : false;

  return {
    component: updateComponent(parsed.component) ?? 'core',
    state,
    step: asString(parsed.step),
    message: asString(parsed.message),
    requestId: asString(parsed.requestId),
    startedAt: asString(parsed.startedAt),
    finishedAt: asString(parsed.finishedAt),
    updatedAt,
    fromVersion: asString(parsed.fromVersion),
    toVersion: asString(parsed.toVersion),
    logTail: truncateLog(parsed.logTail),
    stale,
  };
}

/** 目录存在且可写探测（仅只读 stat + access，不在 GET 上创建目录或写探针文件） */
export async function isUpdateDirWritable(dir: string): Promise<boolean> {
  try {
    const info = await stat(dir);
    if (!info.isDirectory()) return false;
    await access(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}`;
  const tmp = `${targetPath}.tmp.${suffix}`;
  await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  try {
    await rename(tmp, targetPath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

const pendingUpdateRequests = new Map<string, Promise<RequestUpdateResult>>();

export interface RequestUpdateOptions {
  component?: UpdateComponent;
  dir: string;
  requestedBy: string;
  targetTag?: string | null;
  now?: () => number;
  randomId?: () => string;
}

/**
 * 写入更新触发文件。已存在未完成的更新时拒绝重复触发（除非已 stale）。
 */
export async function requestUpdate(opts: RequestUpdateOptions): Promise<RequestUpdateResult> {
  const dir = opts.dir;
  const prev = pendingUpdateRequests.get(dir) ?? Promise.resolve(undefined as unknown as RequestUpdateResult);
  const next = prev
    .catch(() => undefined as unknown as RequestUpdateResult)
    .then(() => executeRequestUpdate(opts));
  pendingUpdateRequests.set(dir, next);
  try {
    return await next;
  } finally {
    if (pendingUpdateRequests.get(dir) === next) {
      pendingUpdateRequests.delete(dir);
    }
  }
}

async function executeRequestUpdate(opts: RequestUpdateOptions): Promise<RequestUpdateResult> {
  const nowMs = opts.now ? opts.now() : Date.now();
  const dir = opts.dir;

  if (!(await isUpdateDirWritable(dir))) {
    return {
      ok: false,
      reason: 'not_configured',
      message: '自动更新未部署：状态目录不可写，请先在服务器安装 cardien-update 单元',
    };
  }

  const current = await readUpdateStatus(dir, nowMs);
  if ((current.state === 'queued' || current.state === 'running') && !current.stale) {
    return {
      ok: false,
      reason: 'in_progress',
      message: '已有更新任务正在执行',
      status: current,
    };
  }

  const component = updateComponent(opts.component);
  if (!component) return { ok: false, reason: 'write_failed', message: '无效的更新组件' };
  const trimmedTag = opts.targetTag?.trim() || null;
  if (trimmedTag && !isValidUpdateTargetTag(trimmedTag)) {
    return {
      ok: false,
      reason: 'write_failed',
      message: '目标版本号格式非法',
    };
  }

  const id = opts.randomId
    ? opts.randomId()
    : `upd_${nowMs.toString(36)}_${randomBytes(6).toString('hex')}`;
  const requestedAt = new Date(nowMs).toISOString();
  const request: UpdateRequestPayload = {
    id,
    component,
    requestedAt,
    requestedBy: opts.requestedBy,
    targetTag: trimmedTag,
  };

  try {
    /* 先原子写入 queued 状态，消除 systemd 异步接管前并发触发竞态 */
    const statusTarget = join(dir, UPDATE_STATUS_FILE);
    await atomicWriteJson(statusTarget, {
      component,
      state: 'queued',
      step: 'queued',
      message: '已提交更新请求，等待更新服务接管',
      requestId: id,
      startedAt: null,
      finishedAt: null,
      updatedAt: requestedAt,
      fromVersion: null,
      toVersion: trimmedTag?.replace(/^v/, '') ?? null,
      logTail: null,
    });

    /* 原子替换 request.json：systemd PathChanged 监测 inode 变化，rename 稳定触发 */
    const requestTarget = join(dir, UPDATE_REQUEST_FILE);
    try {
      await atomicWriteJson(requestTarget, request);
    } catch (err) {
      await atomicWriteJson(statusTarget, {
        component, state: 'failed', requestId: id, updatedAt: requestedAt, message: '提交更新失败',
      });
      throw err;
    }
  } catch {
    return {
      ok: false,
      reason: 'write_failed',
      message: '写入更新请求失败，请检查状态目录权限',
    };
  }

  return { ok: true, request };
}
