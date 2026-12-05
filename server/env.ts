/* ==========================================================================
   Runtime Environment Loader · Zod 强校验 + 启动期 Fail-Fast（根治 P0-4）
   ========================================================================== */

import { z } from 'zod';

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
  REGISTER_INVITE_CODE: optionalTrimmedString(''),
  ALLOWED_EMAIL_DOMAINS: optionalTrimmedString(''),

  /* 限流 */
  IP_RATE_LIMIT: numberWithDefault(10, 0, 100_000),
  IP_RATE_WINDOW_MS: numberWithDefault(1_000, 100, 600_000),

  /* 数据库与 Supabase Realtime */
  DATABASE_URL: optionalTrimmedString(''),
  SUPABASE_URL: optionalTrimmedString(''),
  SUPABASE_SERVICE_ROLE_KEY: optionalTrimmedString(''),

  /* Cloudflare R2 私有对象存储 */
  R2_ENDPOINT: optionalTrimmedString(''),
  R2_BUCKET: optionalTrimmedString(''),
  R2_ACCESS_KEY_ID: optionalTrimmedString(''),
  R2_SECRET_ACCESS_KEY: optionalTrimmedString(''),
  MEDIA_MAX_TOTAL_BYTES: numberWithDefault(8_589_934_592, 0, Number.MAX_SAFE_INTEGER),

  /* 内容安全审查与管理员告警 */
  TENCENT_SECRET_ID: optionalTrimmedString(''),
  TENCENT_SECRET_KEY: optionalTrimmedString(''),
  LLM_MOD_API_URL: optionalTrimmedString(''),
  LLM_MOD_API_KEY: optionalTrimmedString(''),
  LLM_MOD_MODEL: optionalTrimmedString('qwen-turbo'),
  ADMIN_WEBHOOK_URL: optionalTrimmedString(''),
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

  if (env.SITE_ORIGIN && !isValidHttpUrl(env.SITE_ORIGIN)) {
    errors.push(`SITE_ORIGIN 格式非法（需为完整 http/https Origin）：${env.SITE_ORIGIN}`);
  }
  if (env.IMG_CDN_ORIGIN && !isValidHttpUrl(env.IMG_CDN_ORIGIN)) {
    errors.push(`IMG_CDN_ORIGIN 格式非法（需为完整 http/https Origin）：${env.IMG_CDN_ORIGIN}`);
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
      warnings.push('生产环境未配置 SITE_ORIGIN，CSRF 同源检查将仅依赖当前请求 Host。');
    }
    if (env.ALLOW_LOCAL_SETUP) {
      warnings.push('生产环境已忽略 ALLOW_LOCAL_SETUP=true（仅开发模式可免令牌初始化）。');
    }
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
