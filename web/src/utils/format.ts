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

export function formatShanghaiFull(input: string | number | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '';
  return SHANGHAI_FULL_FMT.format(d).replace(/\//g, '-');
}

export function formatShanghaiTime(input: string | number | Date | null | undefined): string {
  const d = toDate(input);
  if (!d) return '';
  return SHANGHAI_TIME_FMT.format(d);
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

export function isValidPostId(id: string | number | null | undefined): boolean {
  const s = String(id ?? '').trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(s);
}

const ERROR_CODE_ZH: Record<string, string> = {
  UNAUTHORIZED: '请先登录后再操作',
  SESSION_EXPIRED: '登录已过期，请重新登录（正在编辑的内容已保留）',
  FORBIDDEN: '你暂时没有执行该操作的权限',
  USER_BANNED: '当前账号已被限制使用，请联系管理员',
  RATE_LIMITED: '操作太快啦，请稍后再试',
  ACCOUNT_LOCKED: '尝试次数过多，请稍后再试或检查账号密码',
  INVALID_CREDENTIALS: '账号或密码不正确',
  VALIDATION_ERROR: '提交的内容格式有误，请检查后重试',
  CONTENT_BLOCKED: '内容疑似包含不当或隐私信息，请修改后重试',
  NOT_FOUND: '未找到对应内容或已被删除',
  CONFLICT: '操作发生冲突，已同步最新状态',
  LOGIN_WALL: '当前站点需登录后继续浏览',
  SETUP_TOKEN_REQUIRED: '需要管理员初始化令牌（SETUP_TOKEN）',
  UPLOAD_REJECTED: '图片未通过安全检查，请更换合规图片重试',
  QUOTA_EXCEEDED: '上传配额已达上限，请稍后再试',
  NETWORK_ERROR: '网络连接异常，请检查网络后重试',
};

export function translateErrorMessage(code?: string, fallback?: string): string {
  if (fallback && /[\u4e00-\u9fa5]/.test(fallback)) {
    return fallback;
  }
  if (code && ERROR_CODE_ZH[code]) {
    return ERROR_CODE_ZH[code];
  }
  return fallback || '请求失败，请稍后重试';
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
    return rawColor;
  }
  if (role === 'super_admin') return 'var(--ds-name-super-admin)';
  if (role === 'admin') return 'var(--ds-name-admin)';
  const lv = Math.max(1, Math.min(6, Math.floor(Number(level) || 1)));
  return `var(--ds-name-lv${lv})`;
}
