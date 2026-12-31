/* ==========================================================================
   Security Middleware · 安全响应头、256KB Body 限制与可信真实 IP 提取（根治 P1-5）
   ========================================================================== */

import type { Context, MiddlewareHandler } from 'hono';
import { ERROR_CODES, MAX_ATTACHMENT_SIZE_BYTES, MAX_JSON_BODY_BYTES } from '../../shared/constants';
import type { AppEnv } from '../env';

export { MAX_JSON_BODY_BYTES };

/** 本地上传和私有下载的签名在路径中，不能写入访问记录或错误日志。 */
export function redactLocalMediaPath(path: string): string {
  return path.replace(/^(\/api\/upload\/local-(?:put|private)\/).+$/, '$1[redacted]');
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const CONTROL_OR_BIDI_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g;
const INVISIBLE_NAME_RE =
  /[\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028\u2029\u2060-\u206F\u2800\u3164\uFEFF\uFFA0]/g;

function parseAndCanonicalizeIpv6(input: string): string {
  const s = input.toLowerCase();
  if (!s.includes(':') || s.length > 45 || /[^0-9a-f:.]/.test(s)) return '';
  const doubleColons = s.split('::');
  if (doubleColons.length > 2) return '';

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || !IPV4_RE.test(tok)) return null;
        const octs = tok.split('.').map(Number);
        out.push((octs[0]! << 8) | octs[1]!, (octs[2]! << 8) | octs[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let groups: number[];
  if (doubleColons.length === 2) {
    const left = parsePart(doubleColons[0]!);
    const right = parsePart(doubleColons[1]!);
    if (!left || !right) return '';
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return '';
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parsePart(s);
    if (!parsed || parsed.length !== 8) return '';
    groups = parsed;
  }

  /* IPv4-mapped IPv6 (::ffff:a.b.c.d) -> canonical IPv4 */
  if (
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  ) {
    const hi = groups[6]!;
    const lo = groups[7]!;
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  /* RFC 5952 longest zero-run compression */
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  const hexGroups = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hexGroups.join(':');
  const leftStr = hexGroups.slice(0, bestStart).join(':');
  const rightStr = hexGroups.slice(bestStart + bestLen).join(':');
  return `${leftStr}::${rightStr}`;
}

export function normalizeValidIp(candidate: unknown): string {
  if (!candidate) return '';
  let ip = String(candidate).trim();
  if (!ip || ip.length > 64) return '';
  if (ip.startsWith('[')) {
    const m = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(ip);
    if (!m) return '';
    ip = m[1]!;
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  if (IPV4_RE.test(ip)) return ip;
  if (ip.includes(':')) return parseAndCanonicalizeIpv6(ip);
  return '';
}

/** 生产环境缺失可信 IP 头的累计次数（仅用于采样告警，不影响请求处理） */
let missingTrustedIpHeaderCount = 0;
const MISSING_TRUSTED_IP_WARN_INTERVAL = 200;

/**
 * 可信客户端真实 IP 提取（根治 CODE-REVIEW P1-5）：
 * - 生产环境仅信任受信任反向代理覆写的 `EO-Connecting-IP`（单机部署由 Nginx 用
 *   `proxy_set_header EO-Connecting-IP $remote_addr` 强制覆写，客户端无法伪造）；
 * - 全环境绝不信任可伪造的 X-Forwarded-For / X-Real-IP / CF-Connecting-IP / X-Cardien-Client-IP；
 * - 绝不回退至 127.0.0.1（非法或缺失统一返回 'unknown' 且无回环特权）。
 */
export function getClientIp(
  request: Request,
  env: AppEnv,
  socketIp?: string
): string {
  const validSocket = socketIp ? normalizeValidIp(socketIp) : '';

  /* 非生产环境下优先使用底层 TCP socket IP，防止本地联调时被请求头 EO-Connecting-IP 伪造 */
  if (env.NODE_ENV !== 'production' && validSocket) {
    return validSocket;
  }

  /* 生产环境下若已知底层 TCP socket IP 且非本机回环代理，禁止信任可伪造的 EO-Connecting-IP */
  if (env.NODE_ENV === 'production' && validSocket && !isLoopbackIp(validSocket)) {
    return validSocket;
  }

  const eoRaw = request.headers.get('eo-connecting-ip');
  if (eoRaw) {
    /* 若上游代理追加而非覆写该头，取最右侧值（最近可信代理写入），防止左侧客户端伪造 */
    const parts = eoRaw.split(',');
    const last = parts[parts.length - 1]?.trim() ?? '';
    const validEo = normalizeValidIp(last);
    if (validEo) return validEo;
  }

  /* 生产环境缺可信头 = Nginx 未按要求覆写 EO-Connecting-IP。
     此时全站真实 IP 折叠为 'unknown'，IP 限流与账号锁定会整体失效（rate-limit.ts 对
     'unknown' 直接跳过账号锁定）。这无法在启动期检测（头只在请求到达时存在），
     因此在这里做采样告警：每 200 次缺失打印一次，既能发现配置漂移又不刷爆 journal。 */
  if (env.NODE_ENV === 'production') {
    missingTrustedIpHeaderCount += 1;
    if (missingTrustedIpHeaderCount % MISSING_TRUSTED_IP_WARN_INTERVAL === 1) {
      console.warn(
        `[security][WARN] 请求缺少可信头 EO-Connecting-IP（累计 ${missingTrustedIpHeaderCount} 次）。` +
          '请确认 Nginx 已配置 proxy_set_header EO-Connecting-IP $remote_addr；' +
          '否则 IP 限流与账号锁定将失效。'
      );
    }
  }

  return 'unknown';
}

export function isLoopbackIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1';
}

export function isSecureRequest(request: Request, env: AppEnv): boolean {
  if (env.NODE_ENV === 'production' || env.FORCE_SECURE_COOKIE) {
    return true;
  }
  try {
    return new URL(request.url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function sanitizeTextInput(raw: unknown, opts: { singleLine?: boolean } = {}): string {
  let out = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_OR_BIDI_RE, '');
  if (opts.singleLine) {
    out = out.replace(/[\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
  }
  return out.trim();
}

export function sanitizeNickname(raw: unknown): string {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(CONTROL_OR_BIDI_RE, '')
    .replace(INVISIBLE_NAME_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function applySecurityHeaders(c: Context, isSecure: boolean): void {
  const setHeader = (name: string, value: string, preserveExisting = false) => {
    if (preserveExisting && c.res.headers.has(name)) return;
    try {
      c.res.headers.set(name, value);
    } catch {
      const cloned = new Headers(c.res.headers);
      if (!preserveExisting || !cloned.has(name)) {
        cloned.set(name, value);
      }
      c.res = new Response(c.res.body, {
        status: c.res.status,
        statusText: c.res.statusText,
        headers: cloned,
      });
    }
  };

  if (isSecure) {
    setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains', true);
  }
  setHeader('X-Content-Type-Options', 'nosniff');
  setHeader('X-Frame-Options', 'DENY');
  setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'", true);
  setHeader('Cache-Control', 'no-store', true);
}

type ReadBodyResult =
  | { exceeded: true; readError: false }
  | { exceeded: false; readError: true; bytes: Uint8Array }
  | { exceeded: false; readError: false; bytes: Uint8Array | null };

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<ReadBodyResult> {
  if (!request.body) return { exceeded: false, readError: false, bytes: null };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { exceeded: true, readError: false };
      }
      chunks.push(chunk);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return { exceeded: false, readError: true, bytes: new Uint8Array(0) };
  }

  if (chunks.length === 0) {
    return { exceeded: false, readError: false, bytes: new Uint8Array(0) };
  }
  if (chunks.length === 1) {
    return { exceeded: false, readError: false, bytes: chunks[0]! };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { exceeded: false, readError: false, bytes: merged };
}

export interface SecurityMiddlewareOptions {
  maxBodyBytes?: number;
  resolveSocketIp?: (req: Request) => string | undefined;
  /** 是否在安全头中间件内同步读取并校验请求体大小（默认 true；主应用在限流/CSRF/鉴权之后单独挂载 createBodyLimitMiddleware） */
  enforceBodyLimit?: boolean;
}

export interface BodyLimitMiddlewareOptions {
  maxBodyBytes?: number;
}

async function enforceRequestBodyLimit(c: Context, maxBodyBytes: number): Promise<Response | null> {
  if (!WRITE_METHODS.has(c.req.method)) return null;

  const localPut = c.req.method === 'PUT' && c.req.path.startsWith('/api/upload/local-put/');
  const effectiveMaxBodyBytes =
    c.req.method === 'POST' && c.req.path === '/api/toys/transfer/file'
      ? 10 * 1024 * 1024 + 64 * 1024
      : localPut
        ? MAX_ATTACHMENT_SIZE_BYTES
        : maxBodyBytes;
  const rawLen = c.req.header('content-length');
  if (rawLen !== undefined && rawLen.trim() !== '') {
    const trimmed = rawLen.trim();
    if (!/^\d+$/.test(trimmed)) {
      return c.json(
        {
          success: false,
          error: { code: 'INVALID_CONTENT_LENGTH', message: '非法 Content-Length 请求头' },
        },
        400
      );
    }
    if (Number(trimmed) > effectiveMaxBodyBytes) {
      return c.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.PAYLOAD_TOO_LARGE,
            message: `请求体超过 ${Math.floor(effectiveMaxBodyBytes / 1024)} KB 大小限制`,
          },
        },
        413
      );
    }
  }

  // Signed PUTs have no multipart overhead. The disk writer validates the signature
  // before reading and enforces the signed length even for chunked requests.
  if (localPut) return null;

  if (c.req.raw.body !== null) {
    const readResult = await readBodyWithLimit(c.req.raw, effectiveMaxBodyBytes);
    if (readResult.exceeded) {
      return c.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.PAYLOAD_TOO_LARGE,
            message: `请求体超过 ${Math.floor(effectiveMaxBodyBytes / 1024)} KB 大小限制`,
          },
        },
        413
      );
    }
    if (readResult.readError) {
      return c.json(
        {
          success: false,
          error: {
            code: ERROR_CODES.INVALID_INPUT,
            message: '请求体读取失败',
          },
        },
        400
      );
    }
    if (readResult.bytes !== null) {
      const replayHeaders = new Headers(c.req.raw.headers);
      replayHeaders.delete('transfer-encoding');
      replayHeaders.set('content-length', String(readResult.bytes.byteLength));
      const bodyCopy =
        readResult.bytes.byteLength > 0
          ? readResult.bytes.byteOffset === 0 &&
            readResult.bytes.byteLength === readResult.bytes.buffer.byteLength
            ? (readResult.bytes.buffer as ArrayBuffer)
            : readResult.bytes.slice().buffer
          : undefined;
      const replayed = new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: replayHeaders,
        body: bodyCopy,
      });
      (c.req as unknown as { raw: Request }).raw = replayed;
    }
  }

  return null;
}

export function createBodyLimitMiddleware(
  opts: BodyLimitMiddlewareOptions = {}
): MiddlewareHandler {
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_JSON_BODY_BYTES;

  return async (c, next) => {
    const rejected = await enforceRequestBodyLimit(c, maxBodyBytes);
    if (rejected) return rejected;
    await next();
  };
}

export function createSecurityMiddleware(
  env: AppEnv,
  opts: SecurityMiddlewareOptions = {}
): MiddlewareHandler {
  const maxBodyBytes = opts.maxBodyBytes ?? MAX_JSON_BODY_BYTES;
  const enforceBodyLimit = opts.enforceBodyLimit ?? true;

  return async (c, next) => {
    const socketIp = opts.resolveSocketIp?.(c.req.raw);
    const clientIp = getClientIp(c.req.raw, env, socketIp);
    const isSecure = isSecureRequest(c.req.raw, env);

    c.set('clientIp' as never, clientIp as never);
    c.set('isSecure' as never, isSecure as never);

    /* 生产环境缺失/非法可信代理 IP 头时 Fail-Closed（仅豁免本机回环 /api/health 探活） */
    if (env.NODE_ENV === 'production' && clientIp === 'unknown') {
      const normalizedSocket = socketIp ? normalizeValidIp(socketIp) : '';
      const isLoopbackHealth =
        c.req.path === '/api/health' && Boolean(normalizedSocket && isLoopbackIp(normalizedSocket));
      if (!isLoopbackHealth) {
        const resp = c.json(
          {
            success: false,
            error: {
              code: ERROR_CODES.INVALID_INPUT,
              message: '缺少可信客户端 IP 请求头',
            },
          },
          400
        );
        c.res = resp;
        applySecurityHeaders(c, isSecure);
        return c.res;
      }
    }

    if (enforceBodyLimit) {
      const rejected = await enforceRequestBodyLimit(c, maxBodyBytes);
      if (rejected) {
        c.res = rejected;
        applySecurityHeaders(c, isSecure);
        return c.res;
      }
    }

    await next();
    applySecurityHeaders(c, isSecure);
  };
}
