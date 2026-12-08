/* ==========================================================================
   SMS Delivery · Registration verification codes
   Generic webhook provider with a development-only fallback.
   ========================================================================== */

import { lookup } from 'node:dns/promises';
import type { AppEnv } from '../env';

export interface SmsSendInput {
  phone: string;
  code: string;
}

export interface SmsSendResult {
  devCode?: string;
}

export interface SmsSender {
  send(input: SmsSendInput): Promise<SmsSendResult>;
}

export class SmsDeliveryError extends Error {
  constructor(message = '短信发送失败，请稍后重试') {
    super(message);
    this.name = 'SmsDeliveryError';
  }
}

const SUCCESS_CODE_STR_RE = /^(0|200|ok|success)$/i;

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  // IPv6 loopback / link-local (fe80::/10) / ULA (fc00::/7) / IPv4-mapped private
  if (
    host === '::1' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:1' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }
  if (host.includes(':')) {
    if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) {
      return true;
    }
  }
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice('::ffff:'.length);
    if (mapped.includes('.')) {
      return isPrivateOrLoopbackHost(mapped);
    }
    // Hex-encoded IPv4-mapped IPv6 (WHATWG URL normalizes ::ffff:127.0.0.1 -> ::ffff:7f00:1)
    const hexParts = mapped.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0] || '0', 16);
      const lo = Number.parseInt(hexParts[1] || '0', 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrLoopbackHost(ipv4);
      }
    }
    return true;
  }

  return false;
}

function isIpLiteral(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/^\[|\]$/g, '');
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
}

async function validateSmsWebhookUrl(
  rawUrl: string,
  isProd: boolean,
  checkDns: boolean,
): Promise<string> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SmsDeliveryError('短信服务配置无效，请联系管理员');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SmsDeliveryError('短信服务配置无效，请联系管理员');
  }
  if (isProd && parsed.protocol !== 'https:') {
    throw new SmsDeliveryError('生产环境短信服务地址必须使用 HTTPS');
  }
  if (isProd && isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new SmsDeliveryError('短信服务地址不合法，请联系管理员');
  }
  if (isProd && checkDns && !isIpLiteral(parsed.hostname)) {
    try {
      const resolved = await lookup(parsed.hostname, { all: true });
      if (resolved.some((entry) => isPrivateOrLoopbackHost(entry.address))) {
        throw new SmsDeliveryError('短信服务地址不合法，请联系管理员');
      }
    } catch (err) {
      if (err instanceof SmsDeliveryError) throw err;
      throw new SmsDeliveryError('短信服务地址解析失败，请联系管理员');
    }
  }
  return parsed.toString();
}

function isProviderErrorPayload(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  if (obj.success === false || obj.ok === false || obj.code === false) {
    return true;
  }
  if (typeof obj.errcode === 'number' && obj.errcode !== 0) {
    return true;
  }
  if (typeof obj.code === 'number' && obj.code !== 0 && obj.code !== 200) {
    return true;
  }
  if (typeof obj.code === 'string' && !SUCCESS_CODE_STR_RE.test(obj.code.trim())) {
    return true;
  }
  return false;
}

export function createSmsSender(env: AppEnv, fetchFn: typeof fetch = fetch): SmsSender {
  const rawWebhookUrl = env.SMS_WEBHOOK_URL.trim();
  const webhookToken = env.SMS_WEBHOOK_TOKEN.trim();
  const isProd = env.NODE_ENV === 'production';

  return {
    async send({ phone, code }): Promise<SmsSendResult> {
      if (!rawWebhookUrl) {
        if (isProd) {
          throw new SmsDeliveryError('短信服务未配置，请联系管理员');
        }
        console.info(`[sms:dev] ${phone} verification code: ${code}`);
        return env.SMS_DEV_ECHO ? { devCode: code } : {};
      }

      const webhookUrl = await validateSmsWebhookUrl(rawWebhookUrl, isProd, fetchFn === fetch);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const response = await fetchFn(webhookUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(webhookToken ? { Authorization: `Bearer ${webhookToken}` } : {}),
          },
          body: JSON.stringify({ phone, to: phone, code }),
          redirect: 'error',
          signal: controller.signal,
        });

        if (!response.ok) {
          console.error(`[sms] provider returned HTTP ${response.status}`);
          throw new SmsDeliveryError();
        }

        const text = await response.text();
        if (text.trim()) {
          try {
            const payload: unknown = JSON.parse(text);
            if (isProviderErrorPayload(payload)) {
              console.error('[sms] provider returned application error in HTTP 200 payload');
              throw new SmsDeliveryError();
            }
          } catch (err) {
            if (err instanceof SmsDeliveryError) throw err;
            // Non-JSON provider responses are accepted when HTTP status is successful.
          }
        }

        return {};
      } catch (err) {
        if (err instanceof SmsDeliveryError) throw err;
        const reason =
          err instanceof Error
            ? err.name === 'AbortError'
              ? 'request timed out after 8000ms'
              : err.message
            : 'unknown network error';
        console.error(`[sms] delivery failed: ${reason}`);
        throw new SmsDeliveryError();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
