/* ==========================================================================
   Update Check Service · 手动检查更新（纯只读）
   --------------------------------------------------------------------------
   设计约束（见 RELEASE.md）：
     - 服务进程内【不做】任何更新动作：不 git pull、不装依赖、不编译、不替换 web/dist；
     - 这里只做一件事：读本地 package.json 版本 → 查 GitHub Release 最新 tag → 比对语义化版本；
     - 真正的更新由 deploy/update.sh 在服务进程外以 `sudo -u cardien` 执行。
   ========================================================================== */

import { readFile } from 'node:fs/promises';

import { GAME_INSTALLED, GXSC_INSTALLED } from '../../shared/plugins';
import { webAsset, type UpdateComponent } from '../../shared/updates';

export const GXSC_UPDATE_REPO = 'QiReal2134/GXSC-plugin';
export const GAME_UPDATE_REPO = 'QiReal2134/Game-plugin';
export const DEFAULT_UPDATE_REPO = 'QiReal2134/Cardien';

const NOTES_MAX_LENGTH = 2000;
const DEFAULT_TIMEOUT_MS = 8_000;
const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  /** 预发布标识（不含前导 '-'），正式版为空串 */
  prerelease: string;
}

/** 解析 `v2.3.0` / `2.3.0` / `2.3.0-beta.1`，非法返回 null */
export function parseSemver(raw: unknown): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/** 语义化版本比较：a > b 返回正数，a < b 返回负数，相等返回 0 */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  /* 正式版 > 预发布版；两个预发布版按标识字典序比较 */
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease < b.prerelease ? -1 : 1;
}

/** latest 是否严格新于 current（任一方无法解析时返回 false，Fail-Closed） */
export function isNewerVersion(latest: unknown, current: unknown): boolean {
  const l = parseSemver(latest);
  const c = parseSemver(current);
  if (!l || !c) return false;
  return compareSemver(l, c) > 0;
}

const manifests = {
  core: '../../package.json',
  gxsc: '../../GXSC-plugin/manifest.json',
  game: '../../Game-plugin/manifest.json',
};

/** 读取核心或插件本地清单，读不到时返回空串。 */
export async function readCurrentVersion(component: UpdateComponent = 'core'): Promise<string> {
  try {
    const raw = await readFile(new URL(manifests[component], import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version.trim() : '';
  } catch {
    return '';
  }
}

export function normalizeRepo(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!REPO_PATTERN.test(trimmed)) return DEFAULT_UPDATE_REPO;
  const [owner, repo] = trimmed.split('/');
  if (
    !owner ||
    !repo ||
    owner === '.' ||
    owner === '..' ||
    repo === '.' ||
    repo === '..' ||
    trimmed.includes('..')
  ) {
    return DEFAULT_UPDATE_REPO;
  }
  return trimmed;
}

export interface UpdateCheckResult {
  component: UpdateComponent;
  repo: string;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  /** 远端是否可达；false 时 error 给出原因，UI 直接展示 */
  reachable: boolean;
  error: string | null;
  checkedAt: string;
  releaseUrl: string | null;
  releaseName: string | null;
  publishedAt: string | null;
  notes: string | null;
  /** 与当前版本匹配的预编译前端产物下载地址（无则 null） */
  assetUrl: string | null;
}

export interface CheckForUpdateOptions {
  component?: UpdateComponent;
  pluginInstalled?: boolean;
  gameInstalled?: boolean;
  readVersion?: (id: UpdateComponent) => Promise<string>;
  fetchFn?: typeof fetch;
  repo?: string | null;
  currentVersion?: string;
  timeoutMs?: number;
  now?: () => number;
}

function truncateNotes(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  return text.length > NOTES_MAX_LENGTH ? `${text.slice(0, NOTES_MAX_LENGTH)}…` : text;
}

function isAllowedGitHubReleaseUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.hostname === 'github.com';
  } catch {
    return false;
  }
}

function isAllowedAssetDownloadUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw);
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'github.com' || u.hostname === 'objects.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

function pickAssetUrl(assets: unknown, expected: string): string | null {
  if (!Array.isArray(assets) || !assets.some(a => a?.name === expected + '.sha256')) return null;
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const name = (asset as { name?: unknown }).name;
    const url = (asset as { browser_download_url?: unknown }).browser_download_url;
    if (name === expected && isAllowedAssetDownloadUrl(url)) {
      return url;
    }
  }
  return null;
}

/**
 * 查询 GitHub Release 最新版本并与本地版本比对。
 * 任何网络/解析失败都收敛为 `reachable: false` + error 文案，绝不抛出，避免后台按钮报错无提示。
 */
export async function checkForUpdate(opts: CheckForUpdateOptions = {}): Promise<UpdateCheckResult> {
  const component = opts.component ?? 'core';
  const repo = {
    core: normalizeRepo(opts.repo),
    gxsc: GXSC_UPDATE_REPO,
    game: GAME_UPDATE_REPO,
  }[component];
  const gxsc = opts.pluginInstalled ?? GXSC_INSTALLED;
  const game = opts.gameInstalled ?? GAME_INSTALLED;
  const readVersion = opts.readVersion ?? readCurrentVersion;
  const version = (id: UpdateComponent) => id === component && opts.currentVersion !== undefined
    ? opts.currentVersion : readVersion(id);
  const [coreVersion, gxscVersion, gameVersion] = await Promise.all([
    version('core'), gxsc ? version('gxsc') : undefined, game ? version('game') : undefined,
  ]);
  const currentVersion = { core: coreVersion, gxsc: gxscVersion, game: gameVersion }[component] ?? '';
  const nowMs = opts.now ? opts.now() : Date.now();
  const fetchFn = opts.fetchFn ?? fetch;

  const base: UpdateCheckResult = {
    component,
    repo,
    currentVersion,
    latestVersion: null,
    hasUpdate: false,
    reachable: false,
    error: null,
    checkedAt: new Date(nowMs).toISOString(),
    releaseUrl: null,
    releaseName: null,
    publishedAt: null,
    notes: null,
    assetUrl: null,
  };

  if (!currentVersion || !parseSemver(coreVersion) || (gxsc && !parseSemver(gxscVersion)) ||
      (game && !parseSemver(gameVersion))) {
    base.error = '组件未安装或版本不可读';
    return base;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'cardien-update-check',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      base.error =
        response.status === 404
          ? '未找到任何已发布版本'
          : response.status === 403
            ? 'GitHub 接口限流，请稍后再试'
            : `GitHub 接口返回异常（HTTP ${response.status}）`;
      return base;
    }

    const payload = (await response.json()) as {
      tag_name?: unknown;
      html_url?: unknown;
      name?: unknown;
      published_at?: unknown;
      body?: unknown;
      assets?: unknown;
    };

    const tag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : '';
    const latest = parseSemver(tag);
    if (!latest) {
      base.error = '远端版本号格式无法识别';
      return base;
    }

    const latestVersion = tag.replace(/^v/i, '');
    return {
      ...base,
      reachable: true,
      latestVersion,
      hasUpdate: isNewerVersion(latestVersion, currentVersion),
      releaseUrl: isAllowedGitHubReleaseUrl(payload.html_url) ? payload.html_url : null,
      releaseName: typeof payload.name === 'string' && payload.name.trim() ? payload.name : tag,
      publishedAt: typeof payload.published_at === 'string' ? payload.published_at : null,
      notes: truncateNotes(payload.body),
      assetUrl: pickAssetUrl(payload.assets, webAsset(
        component === 'core' ? latestVersion : coreVersion,
        component === 'gxsc' ? latestVersion : gxscVersion,
        component === 'game' ? latestVersion : gameVersion,
      )),
    };
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    base.error = aborted ? '检查更新超时，请稍后重试' : '无法连接 GitHub，请检查服务器出网情况';
    return base;
  } finally {
    clearTimeout(timer);
  }
}
