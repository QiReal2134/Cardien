export { isValidPostId } from '@shared/constants';

type DateInput = string | number | Date | null | undefined;

function timestamp(input: DateInput) {
  if (input == null) return NaN;
  if (typeof input === 'string') return Date.parse(input);
  return (input instanceof Date ? input : new Date(input)).getTime();
}

// Keep at most 512 formatted values across all three views of the same timestamp.
function shanghai(options: Intl.DateTimeFormatOptions, cache = new Map<number, string>(), other?: Map<number, string>) {
  let formatter: Intl.DateTimeFormat | undefined;
  return (ts: number) => {
    if (Number.isNaN(ts)) return '';
    const cached = cache.get(ts);
    if (cached !== undefined) return cached;
    formatter ??= new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', ...options });
    const text = formatter.format(ts);
    const value = options.month ? text.replace(/\//g, '-') : text;
    if (cache.size + (other?.size ?? 0) >= 256) {
      const oldest = other?.size ? other : cache;
      oldest.delete(oldest.keys().next().value!);
    }
    cache.set(ts, value);
    return value;
  };
}

const date = { month: '2-digit', day: '2-digit' } as const;
const time = { hour: '2-digit', minute: '2-digit', hour12: false } as const;
const full = shanghai({ year: 'numeric', ...date, ...time });
// The two short forms share a budget. Each can use all 256 slots on its own.
const times = new Map<number, string>();
const dates = new Map<number, string>();
const clock = shanghai(time, times, dates);
const monthDay = shanghai(date, dates, times);

export function formatShanghaiFull(input: DateInput): string {
  return full(timestamp(input));
}

export function formatShanghaiTime(input: DateInput): string {
  return clock(timestamp(input));
}

export function formatRelativeTime(input: DateInput): string {
  const ts = timestamp(input);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return monthDay(ts);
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
 * 作者显示名：匿名内容默认只显示「匿名用户」；
 * 站长（服务端下发 authorRealName）时在后面加括号显示真实昵称。
 */
export function displayAuthorName(item: AuthorNameSource): string {
  if (item.isAnonymous) {
    const real = String(item.authorRealName ?? '').trim();
    return real ? `匿名用户（${real}）` : '匿名用户';
  }
  return item.authorName || '用户';
}
