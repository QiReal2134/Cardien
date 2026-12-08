export { isValidPostId } from '@shared/constants';

const SHANGHAI_FULL_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
});

const SHANGHAI_TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function toDate(input: string | number | Date | null | undefined): Date | null {
  if (input === null || input === undefined || input === '') return null;
  const d = input instanceof Date ? input : new Date(input);
  return Number.isNaN(d.getTime()) ? null : d;
}

const MAX_TIME_FMT_CACHE = 256;
const fullFmtCache = new Map<number, string>();
const timeFmtCache = new Map<number, string>();

function setTimeCache(cache: Map<number, string>, ts: number, value: string): void {
  if (cache.size >= MAX_TIME_FMT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(ts, value);
}

export function formatShanghaiFull(input: string | number | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '';
  const ts = d.getTime();
  const cached = fullFmtCache.get(ts);
  if (cached !== undefined) return cached;
  const formatted = SHANGHAI_FULL_FMT.format(d).replace(/\//g, '-');
  setTimeCache(fullFmtCache, ts, formatted);
  return formatted;
}

export function formatShanghaiTime(input: string | number | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '';
  const ts = d.getTime();
  const cached = timeFmtCache.get(ts);
  if (cached !== undefined) return cached;
  const formatted = SHANGHAI_TIME_FMT.format(d);
  setTimeCache(timeFmtCache, ts, formatted);
  return formatted;
}

export function formatRelativeTime(input: string | number | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '';
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return SHANGHAI_DATE_FMT.format(d).replace(/\//g, '-');
}

const PRESET_HEX_TO_TOKEN: Record<string, string> = {
  '#5E5E5E': 'var(--ds-name-lv1)',
  '#008858': 'var(--ds-name-lv2)',
  '#0052D9': 'var(--ds-name-lv3)',
  '#366EF4': 'var(--ds-name-lv4)',
  '#BE5A00': 'var(--ds-name-lv5)',
  '#D54941': 'var(--ds-name-lv6)',
  '#946600': 'var(--ds-name-super-admin)',
  '#C93E37': 'var(--ds-name-admin)',
};

/**
 * Maps backend-persisted static hex name colors (or role/level) to adaptive
 * Light/Dark semantic CSS variables with guaranteed WCAG AA+ contrast.
 */
export function resolveAdaptiveNameColor(
  rawColor?: string | null,
  role?: string | null,
  level?: number | null
): string | undefined {
  if (rawColor) {
    const normalized = rawColor.trim().toUpperCase();
    if (PRESET_HEX_TO_TOKEN[normalized]) {
      return PRESET_HEX_TO_TOKEN[normalized];
    }
    if (/^#[0-9A-F]{6}$/.test(normalized)) {
      return normalized;
    }
  }
  if (role === 'super_admin') return 'var(--ds-name-super-admin)';
  if (role === 'admin') return 'var(--ds-name-admin)';
  const lv = Math.max(1, Math.min(6, Math.floor(Number(level) || 1)));
  return `var(--ds-name-lv${lv})`;
}

export interface AuthorNameSource {
  isAnonymous?: boolean;
  authorName?: string | null;
  /** 仅站长下发：匿名内容真实作者昵称 */
  authorRealName?: string | null;
}

/**
 * 作者显示名：匿名内容默认只显示「匿名同学」；
 * 站长（服务端下发 authorRealName）时在后面加括号显示真实昵称。
 */
export function displayAuthorName(item: AuthorNameSource): string {
  if (item.isAnonymous) {
    const real = String(item.authorRealName ?? '').trim();
    return real ? `匿名同学（${real}）` : '匿名同学';
  }
  return item.authorName || '校园同学';
}
