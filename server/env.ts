/* ==========================================================================
   Runtime Environment Loader · Zod 强校验 + 启动期 Fail-Fast（根治 P0-4）
   ========================================================================== */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

/**
 * 本地开发/调试自动加载 `.env.local` 与 `.env`（不覆盖终端已显式传入的环境变量）。
 * 生产环境（NODE_ENV=production）跳过，由 systemd EnvironmentFile 等显式注入。
 */
export function loadLocalEnvFiles(cwd: string = process.cwd()): string[] {
  if (process.env.NODE_ENV === 'production') return [];
  const loadedFrom: string[] = [];
  for (const filename of ['.env.local', '.env']) {
    const filePath = resolve(cwd, filename);
    if (!existsSync(filePath)) continue;
    const raw = readFileSync(filePath, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const clean = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = clean.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = clean.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key in process.env) continue;
      let val = clean.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
    loadedFrom.push(filename);
  }
  return loadedFrom;
}

const boolFlagSchema = (defaultValue = false) =>
  z
    .union([z.boolean(), z.string(), z.undefined()])
    .transform((val) => {
      if (typeof val === 'boolean') return val;
      if (val === undefined) return defaultValue;
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
      if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === '') {
        return false;
      }
      return defaultValue;
    });

const numberWithDefault = (defaultValue: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z.preprocess(
    (val) => {
      if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
        return defaultValue;
      }
      return val;
    },
    z.coerce.number().finite().min(min).max(max)
  );

const optionalTrimmedString = (defaultValue = '') =>
  z
    .union([z.string(), z.undefined()])
    .transform((val) => (typeof val === 'string' ? val.trim() : defaultValue));

export const envSchema = z.object({
  NODE_ENV: z
    .preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : 'development'),
      z.enum(['development', 'production', 'test'])
    )
    .default('development'),
  PORT: numberWithDefault(8788, 1, 65535),
  HOST: optionalTrimmedString('127.0.0.1'),

  /* 初始化与安全配置 */
  SETUP_TOKEN: optionalTrimmedString(''),
  ALLOW_LOCAL_SETUP: boolFlagSchema(false),
  AUTO_SEED: boolFlagSchema(false),
  FORCE_SECURE_COOKIE: boolFlagSchema(false),
  SITE_ORIGIN: optionalTrimmedString(''),
  IMG_CDN_ORIGIN: optionalTrimmedString(''),
  TRUSTED_ORIGINS: optionalTrimmedString(''),
  /** @deprecated 保留向后兼容，邀请制注册现已全面改由数据库 `invite_codes` 表管理 */
  REGISTER_INVITE_CODE: optionalTrimmedString(''),
  /** @deprecated 校园邮箱已从系统移除，该变量不再生效 */
  ALLOWED_EMAIL_DOMAINS: optionalTrimmedString(''),

  /* 注册手机号验证（短信 Webhook；开发环境未配置时返回验证码） */
  SMS_WEBHOOK_URL: optionalTrimmedString(''),
  SMS_WEBHOOK_TOKEN: optionalTrimmedString(''),
  SMS_CODE_TTL_SEC: numberWithDefault(300, 60, 1800),
  SMS_RESEND_COOLDOWN_SEC: numberWithDefault(60, 10, 600),
  SMS_DEV_ECHO: boolFlagSchema(false),

  /* 限流 */
  IP_RATE_LIMIT: numberWithDefault(10, 0, 100_000),
  IP_RATE_WINDOW_MS: numberWithDefault(1_000, 100, 600_000),

  GAME_STUN_URLS: optionalTrimmedString('stun:stun.miwifi.com:3478,stun:stun.cloudflare.com:3478'),
  /** Optional TURN URLs for networks where direct ICE candidates are blocked. */
  GAME_TURN_URLS: optionalTrimmedString(''),
  GAME_TURN_USERNAME: optionalTrimmedString(''),
  GAME_TURN_CREDENTIAL: optionalTrimmedString(''),

  /* 数据库与 Supabase Realtime */
  DATABASE_URL: optionalTrimmedString(''),
  DB_POOL_MAX: numberWithDefault(10, 1, 50),
  SUPABASE_URL: optionalTrimmedString(''),
  SUPABASE_SERVICE_ROLE_KEY: optionalTrimmedString(''),

  /* 对象存储适配（支持 Cloudflare R2 / 通用 S3·OSS·COS·MinIO / 本地磁盘 local） */
  STORAGE_DRIVER: z
    .preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : 'r2'),
      z.enum(['r2', 's3', 'local'])
    )
    .default('r2'),
  LOCAL_STORAGE_DIR: optionalTrimmedString('data/uploads'),
  LOCAL_STORAGE_SECRET: optionalTrimmedString(''),
  R2_ENDPOINT: optionalTrimmedString(''),
  /** 可选：后端直连对象存储的内网端点（如 http://127.0.0.1:9000），绕过 CDN 代理避免 S3 签名头被改写；预签名 URL 仍使用 R2_ENDPOINT */
  R2_INTERNAL_ENDPOINT: optionalTrimmedString(''),
  R2_BUCKET: optionalTrimmedString(''),
  R2_ACCESS_KEY_ID: optionalTrimmedString(''),
  R2_SECRET_ACCESS_KEY: optionalTrimmedString(''),
  S3_ENDPOINT: optionalTrimmedString(''),
  S3_INTERNAL_ENDPOINT: optionalTrimmedString(''),
  S3_REGION: optionalTrimmedString('auto'),
  S3_BUCKET: optionalTrimmedString(''),
  S3_ACCESS_KEY_ID: optionalTrimmedString(''),
  S3_SECRET_ACCESS_KEY: optionalTrimmedString(''),
  S3_PUBLIC_ORIGIN: optionalTrimmedString(''),
  S3_FORCE_PATH_STYLE: boolFlagSchema(true),
  MEDIA_MAX_TOTAL_BYTES: numberWithDefault(8_589_934_592, 0, Number.MAX_SAFE_INTEGER),

  /* 分布式 KV（可选 Redis；配置后多实例共享限流/缓存/状态） */
  REDIS_URL: optionalTrimmedString(''),

  /* OAuth2 / OIDC 第三方登录（可选） */
  OAUTH_GITHUB_CLIENT_ID: optionalTrimmedString(''),
  OAUTH_GITHUB_CLIENT_SECRET: optionalTrimmedString(''),
  OAUTH_GOOGLE_CLIENT_ID: optionalTrimmedString(''),
  OAUTH_GOOGLE_CLIENT_SECRET: optionalTrimmedString(''),
  OAUTH_OIDC_NAME: optionalTrimmedString('SSO 统一认证'),
  OAUTH_OIDC_CLIENT_ID: optionalTrimmedString(''),
  OAUTH_OIDC_CLIENT_SECRET: optionalTrimmedString(''),
  OAUTH_OIDC_AUTH_URL: optionalTrimmedString(''),
  OAUTH_OIDC_TOKEN_URL: optionalTrimmedString(''),
  OAUTH_OIDC_USERINFO_URL: optionalTrimmedString(''),

  /* SMTP 邮件系统（邮箱验证、找回密码、Newsletter 订阅、回复提醒） */
  SMTP_HOST: optionalTrimmedString(''),
  SMTP_PORT: numberWithDefault(465, 1, 65535),
  SMTP_SECURE: boolFlagSchema(true),
  SMTP_USER: optionalTrimmedString(''),
  SMTP_PASS: optionalTrimmedString(''),
  SMTP_FROM: optionalTrimmedString(''),
  SMTP_FROM_NAME: optionalTrimmedString('Cardien'),

  /* 内容安全审查与管理员告警 */
  TENCENT_SECRET_ID: optionalTrimmedString(''),
  TENCENT_SECRET_KEY: optionalTrimmedString(''),
  TENCENT_CMS_REGION: optionalTrimmedString(''),
  TENCENT_TMS_BIZ_TYPE: optionalTrimmedString(''),
  TENCENT_IMS_BIZ_TYPE: optionalTrimmedString(''),
  /* 阿里云内容安全增强版（Green 2022-03-02）· 未配置时该 provider 自动跳过 */
  GREEN_ACCESS_KEY_ID: optionalTrimmedString(''),
  GREEN_ACCESS_KEY_SECRET: optionalTrimmedString(''),
  GREEN_ENDPOINT: optionalTrimmedString(''),
  GREEN_TEXT_SERVICE_COMMENT: optionalTrimmedString(''),
  GREEN_TEXT_SERVICE_CHAT: optionalTrimmedString(''),
  GREEN_IMAGE_SERVICE: optionalTrimmedString(''),
  /** 文本日调用硬上限（0 = 禁用该 provider），防止资源包耗尽后转按量付费 */
  GREEN_DAILY_TEXT_LIMIT: numberWithDefault(20_000, 0, 10_000_000),
  /** 图片日调用硬上限（0 = 禁用该 provider） */
  GREEN_DAILY_IMAGE_LIMIT: numberWithDefault(5_000, 0, 10_000_000),
  GREEN_FAIL_POLICY: z
    .preprocess(
      (val) => (typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : 'review'),
      z.enum(['review', 'pass'])
    )
    .default('review'),
  LLM_MOD_API_URL: optionalTrimmedString(''),
  LLM_MOD_API_KEY: optionalTrimmedString(''),
  LLM_MOD_MODEL: optionalTrimmedString('qwen-turbo'),
  ADMIN_WEBHOOK_URL: optionalTrimmedString(''),

  /* 手动检查更新：GitHub 仓库（owner/repo），留空则用内置默认仓库 */
  UPDATE_CHECK_REPO: optionalTrimmedString(''),

  /* 后台一键更新：状态/触发目录（需可写），留空则用 /var/lib/cardien/update */
  UPDATE_STATE_DIR: optionalTrimmedString(''),
});

export type AppEnv = z.infer<typeof envSchema>;
export type RawEnvInput = Record<string, string | number | boolean | undefined>;

export interface StartupValidationOptions {
  initialized?: boolean;
  hasSuperAdmin?: boolean;
  strict?: boolean;
}

export interface StartupValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export class StartupEnvError extends Error {
  readonly code: string;
  readonly errors: string[];

  constructor(code: string, message: string, errors: string[] = []) {
    super(message);
    this.name = 'StartupEnvError';
    this.code = code;
    this.errors = errors;
  }
}

export function parseEnv(raw: RawEnvInput = process.env as RawEnvInput): AppEnv {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map(
      (issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`
    );
    throw new StartupEnvError(
      'ENV_INVALID',
      `环境变量校验失败：${details.join('; ')}`,
      details
    );
  }
  return result.data;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 启动期环境安全检查（根治 CODE-REVIEW P0-4：生产模式缺 SETUP_TOKEN 且未初始化时显式 Fail-Fast）
 */
export function validateStartupEnv(
  env: AppEnv,
  opts: StartupValidationOptions = {}
): StartupValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const isProd = env.NODE_ENV === 'production';
  const initialized = Boolean(opts.initialized);
  const hasSuperAdmin = Boolean(opts.hasSuperAdmin);

  const urlChecks: Array<{ name: string; value: string; label: string }> = [
    { name: 'SITE_ORIGIN', value: env.SITE_ORIGIN, label: '完整 http/https Origin' },
    { name: 'IMG_CDN_ORIGIN', value: env.IMG_CDN_ORIGIN, label: '完整 http/https Origin' },
    { name: 'R2_ENDPOINT', value: env.R2_ENDPOINT, label: '完整 http/https Endpoint URL' },
    { name: 'S3_ENDPOINT', value: env.S3_ENDPOINT, label: '完整 http/https Endpoint URL' },
    { name: 'S3_PUBLIC_ORIGIN', value: env.S3_PUBLIC_ORIGIN, label: '完整 http/https Origin' },
    { name: 'GREEN_ENDPOINT', value: env.GREEN_ENDPOINT, label: '完整 http/https Endpoint URL' },
    { name: 'SUPABASE_URL', value: env.SUPABASE_URL, label: '完整 http/https URL' },
    { name: 'SMS_WEBHOOK_URL', value: env.SMS_WEBHOOK_URL, label: '完整 http/https URL' },
    { name: 'LLM_MOD_API_URL', value: env.LLM_MOD_API_URL, label: '完整 http/https URL' },
    { name: 'ADMIN_WEBHOOK_URL', value: env.ADMIN_WEBHOOK_URL, label: '完整 http/https URL' },
    { name: 'OAUTH_OIDC_AUTH_URL', value: env.OAUTH_OIDC_AUTH_URL, label: '完整 http/https URL' },
    { name: 'OAUTH_OIDC_TOKEN_URL', value: env.OAUTH_OIDC_TOKEN_URL, label: '完整 http/https URL' },
    { name: 'OAUTH_OIDC_USERINFO_URL', value: env.OAUTH_OIDC_USERINFO_URL, label: '完整 http/https URL' },
  ];

  for (const check of urlChecks) {
    if (!check.value) continue;
    if (!isValidHttpUrl(check.value)) {
      errors.push(`${check.name} 格式非法（需为${check.label}）：${check.value}`);
    } else if (isProd && !isHttpsUrl(check.value)) {
      errors.push(`生产环境 ${check.name} 必须使用 https:// 协议：${check.value}`);
    }
  }

  if (isProd) {
    if (!initialized && !hasSuperAdmin && !env.SETUP_TOKEN) {
      errors.push(
        '生产模式（NODE_ENV=production）下站点尚未初始化且未配置 SETUP_TOKEN。请先执行 `openssl rand -hex 24` 生成高熵初始化令牌并配置环境变量 SETUP_TOKEN 后重启服务，避免开箱初始化永久 403 死锁。'
      );
    }
    if (env.SETUP_TOKEN && env.SETUP_TOKEN.length < 16) {
      warnings.push('SETUP_TOKEN 长度短于 16 位，建议生产环境使用至少 24 字节随机十六进制字符串。');
    }
    if (!env.SITE_ORIGIN) {
      errors.push(
        '生产环境必须配置 SITE_ORIGIN（完整 https:// Origin）。缺失时反代上游为 http:// 会导致 CSRF 同源判定协议错配、误拒全部合法 HTTPS 写请求。'
      );
    }
    if (!env.SMS_WEBHOOK_URL) {
      warnings.push('生产环境未配置 SMS_WEBHOOK_URL，注册手机号验证码将无法发送。');
    }
    if (env.ALLOW_LOCAL_SETUP) {
      warnings.push('生产环境已忽略 ALLOW_LOCAL_SETUP=true（仅开发模式可免令牌初始化）。');
    }
    if (env.SMS_DEV_ECHO) {
      warnings.push('生产环境已忽略 SMS_DEV_ECHO=true（严禁在生产响应中回显短信验证码）。');
    }
    const hostNorm = env.HOST.trim().toLowerCase();
    if (hostNorm && hostNorm !== '127.0.0.1' && hostNorm !== '::1' && hostNorm !== 'localhost') {
      warnings.push(
        `生产环境 HOST=${env.HOST} 为非回环地址，请确认前置防火墙已限制仅受信任反向代理可访问该端口，防止绕过 Nginx 伪造 EO-Connecting-IP。`
      );
    }
    if (env.TRUSTED_ORIGINS) {
      for (const rawOrigin of env.TRUSTED_ORIGINS.split(',')) {
        const trimmed = rawOrigin.trim();
        if (!trimmed) continue;
        if (!isValidHttpUrl(trimmed)) {
          warnings.push(`TRUSTED_ORIGINS 含非法 URL，已忽略：${trimmed}`);
        } else if (!isHttpsUrl(trimmed)) {
          warnings.push(`生产环境 TRUSTED_ORIGINS 须使用 https:// 协议，已忽略：${trimmed}`);
        }
      }
    }
    if (env.STORAGE_DRIVER === 'local') {
      if (!env.LOCAL_STORAGE_SECRET || env.LOCAL_STORAGE_SECRET.length < 16) {
        errors.push(
          '生产环境启用 STORAGE_DRIVER=local 时必须配置独立的 LOCAL_STORAGE_SECRET（长度至少 16 位，例如 `openssl rand -hex 24`），防止重启或 Redis 多实例部署时本地上传/私有读取签名令牌失效。'
        );
      } else if (env.SETUP_TOKEN && env.LOCAL_STORAGE_SECRET === env.SETUP_TOKEN) {
        warnings.push(
          'LOCAL_STORAGE_SECRET 与 SETUP_TOKEN 相同，建议为本地存储签名配置独立高熵密钥，以便初始化后安全移除 SETUP_TOKEN。'
        );
      }
    }
  } else if (
    env.STORAGE_DRIVER === 'local' &&
    env.REDIS_URL &&
    (!env.LOCAL_STORAGE_SECRET || env.LOCAL_STORAGE_SECRET.length < 16)
  ) {
    warnings.push(
      '启用 STORAGE_DRIVER=local 且配置了 REDIS_URL 时建议配置长度至少 16 位的 LOCAL_STORAGE_SECRET，避免多实例签名令牌互认失败。'
    );
  }

  const result: StartupValidationResult = {
    ok: errors.length === 0,
    errors,
    warnings,
  };

  if (opts.strict && !result.ok) {
    const code = !initialized && !hasSuperAdmin && !env.SETUP_TOKEN && isProd
      ? 'SETUP_TOKEN_REQUIRED'
      : 'ENV_STARTUP_FAILED';
    throw new StartupEnvError(code, errors.join('\n'), errors);
  }

  return result;
}

export function assertProductionStartupReady(
  env: AppEnv,
  opts: { initialized?: boolean; hasSuperAdmin?: boolean } = {}
): StartupValidationResult {
  return validateStartupEnv(env, { ...opts, strict: true });
}

export function resolveTrustedOrigins(env: AppEnv): Set<string> {
  const out = new Set<string>();
  const candidates = [
    env.SITE_ORIGIN,
    ...env.TRUSTED_ORIGINS.split(','),
  ];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
        continue;
      }
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        out.add(parsed.origin);
      }
    } catch {
      /* 忽略非法 URL */
    }
  }
  return out;
}
