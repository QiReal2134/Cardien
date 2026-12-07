/**
 * Admin Webhook Notification Service (Cardien v2.0)
 *
 * Sends structured Markdown/text alert payloads compatible with:
 * - WeCom (企业微信机器人)
 * - Feishu / Lark (飞书自定义机器人)
 * - DingTalk (钉钉自定义机器人)
 * - Generic JSON webhooks
 *
 * Strict timeout & full error isolation guarantee webhook failures never disrupt API requests.
 */

import { lookup } from 'node:dns/promises';
import type { KvStore } from './cache-kv.js';

export type WebhookPlatform = 'wecom' | 'feishu' | 'dingtalk' | 'generic';

export type WebhookSeverity = 'info' | 'warning' | 'high' | 'critical';

export type AdminWebhookEventType =
  | 'report_autofold'
  | 'high_risk_content'
  | 'self_harm_alert'
  | 'review_queue_backlog'
  | 'moderation_block'
  | 'security_alert'
  | 'system';

export interface AdminWebhookEvent {
  type: AdminWebhookEventType | string;
  title: string;
  summary: string;
  severity?: WebhookSeverity;
  targetType?: string;
  targetId?: string;
  tags?: string[];
  reportCount?: number;
  adminUrl?: string;
  meta?: Record<string, string | number | boolean | null | undefined>;
  timestamp?: string;
}

export interface SendAdminWebhookOptions {
  /** Override auto-detected webhook platform. */
  platform?: WebhookPlatform;
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Injectable fetch implementation for unit tests. */
  fetchFn?: typeof fetch;
  /** Optional KV store for alert deduplication/cooldown throttling. */
  kv?: KvStore | null;
  /** Cooldown window in seconds; when > 0 and `kv` is provided, duplicate non-critical alerts are throttled. */
  cooldownSeconds?: number;
  /** Optional custom cooldown deduplication key. */
  dedupKey?: string;
}

export interface SendAdminWebhookResult {
  ok: boolean;
  skipped?: boolean;
  platform?: WebhookPlatform;
  status?: number;
  error?: string;
}

const SEVERITY_LABEL: Record<WebhookSeverity, string> = {
  info: '提示',
  warning: '注意',
  high: '高危',
  critical: '紧急',
};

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

  if (host.includes(':')) {
    if (host === '::1' || host === '::' || host === '0:0:0:0:0:0:0:1') return true;
    /* Link-local fe80::/10 (fe80..febf) and Unique Local fc00::/7 (fc00..fdff) */
    if (/^fe[89ab][0-9a-f]:/i.test(host) || /^f[cd][0-9a-f]{2}:/i.test(host)) return true;
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length);
      if (mapped.includes('.')) {
        return isPrivateOrLoopbackHost(mapped);
      }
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
  }

  return false;
}

function isIpLiteral(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/^\[|\]$/g, '');
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
}

function escapeMarkdownText(raw: string): string {
  return String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/([\\[\]()*_`>#])/g, '\\$1');
}

function sanitizeAdminMarkdownUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed.toString().replace(/[)\s<>]/g, (ch) => encodeURIComponent(ch));
  } catch {
    return null;
  }
}

export function detectWebhookPlatform(webhookUrl: string): WebhookPlatform {
  try {
    const parsed = new URL(webhookUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'qyapi.weixin.qq.com') return 'wecom';
    if (host === 'open.feishu.cn' || host === 'open.larksuite.com') return 'feishu';
    if (host === 'oapi.dingtalk.com') return 'dingtalk';
    return 'generic';
  } catch {
    return 'generic';
  }
}

function buildMarkdownLines(event: AdminWebhookEvent): string {
  const severity: WebhookSeverity = event.severity ?? 'warning';
  const severityTag = SEVERITY_LABEL[severity] ?? '注意';
  const ts = escapeMarkdownText(event.timestamp ?? new Date().toISOString());

  const lines: string[] = [
    `### [Cardien ${severityTag}] ${escapeMarkdownText(event.title)}`,
    `> **事件类型**：${escapeMarkdownText(event.type)}`,
    `> **说明**：${escapeMarkdownText(event.summary)}`,
  ];

  if (event.targetType || event.targetId) {
    const safeType = escapeMarkdownText(event.targetType ?? 'unknown');
    const safeId = event.targetId ? ` (#${escapeMarkdownText(event.targetId)})` : '';
    lines.push(`> **目标对象**：${safeType}${safeId}`);
  }
  if (typeof event.reportCount === 'number') {
    lines.push(`> **举报人数**：${event.reportCount}`);
  }
  if (event.tags && event.tags.length > 0) {
    lines.push(`> **风险标签**：${event.tags.map(escapeMarkdownText).join(', ')}`);
  }
  if (event.meta) {
    for (const [k, v] of Object.entries(event.meta)) {
      if (v !== undefined && v !== null && v !== '') {
        lines.push(`> **${escapeMarkdownText(k)}**：${escapeMarkdownText(String(v))}`);
      }
    }
  }
  if (event.adminUrl) {
    const safeUrl = sanitizeAdminMarkdownUrl(event.adminUrl);
    if (safeUrl) {
      lines.push(`> **快速处理**：[前往审核后台](${safeUrl})`);
    }
  }
  lines.push(`> **时间**：${ts}`);

  return lines.join('\n');
}

function buildPlainText(event: AdminWebhookEvent): string {
  const severity: WebhookSeverity = event.severity ?? 'warning';
  const severityTag = SEVERITY_LABEL[severity] ?? '注意';
  const ts = event.timestamp ?? new Date().toISOString();

  const lines: string[] = [
    `[Cardien ${severityTag}] ${event.title}`,
    `事件类型：${event.type}`,
    `说明：${event.summary}`,
  ];

  if (event.targetType || event.targetId) {
    lines.push(
      `目标对象：${event.targetType ?? 'unknown'}${event.targetId ? ` (#${event.targetId})` : ''}`,
    );
  }
  if (typeof event.reportCount === 'number') {
    lines.push(`举报人数：${event.reportCount}`);
  }
  if (event.tags && event.tags.length > 0) {
    lines.push(`风险标签：${event.tags.join(', ')}`);
  }
  if (event.meta) {
    for (const [k, v] of Object.entries(event.meta)) {
      if (v !== undefined && v !== null && v !== '') {
        lines.push(`${k}：${String(v)}`);
      }
    }
  }
  if (event.adminUrl) {
    lines.push(`快速处理：${event.adminUrl}`);
  }
  lines.push(`时间：${ts}`);

  return lines.join('\n');
}

export function formatWebhookPayload(
  platform: WebhookPlatform,
  event: AdminWebhookEvent,
): Record<string, unknown> {
  const markdown = buildMarkdownLines(event);
  const text = buildPlainText(event);

  switch (platform) {
    case 'wecom':
      return {
        msgtype: 'markdown',
        markdown: {
          content: markdown,
        },
      };
    case 'dingtalk':
      return {
        msgtype: 'markdown',
        markdown: {
          title: `[Cardien] ${String(event.title ?? '').replace(/[\r\n]+/g, ' ')}`,
          text: markdown,
        },
      };
    case 'feishu':
      return {
        msg_type: 'text',
        content: {
          text,
        },
      };
    case 'generic':
    default:
      return {
        event: event.type,
        severity: event.severity ?? 'warning',
        title: event.title,
        summary: event.summary,
        targetType: event.targetType ?? null,
        targetId: event.targetId ?? null,
        tags: event.tags ?? [],
        reportCount: event.reportCount ?? null,
        adminUrl: event.adminUrl ?? null,
        meta: event.meta ?? {},
        timestamp: event.timestamp ?? new Date().toISOString(),
        text,
        markdown,
      };
  }
}

/**
 * Dispatches an admin alert webhook with timeout and error isolation.
 * Never throws; returns a structured result object.
 */
export async function sendAdminWebhook(
  webhookUrl: string | null | undefined,
  event: AdminWebhookEvent,
  options: SendAdminWebhookOptions = {},
): Promise<SendAdminWebhookResult> {
  const rawUrl = typeof webhookUrl === 'string' ? webhookUrl.trim() : '';
  if (!rawUrl) {
    return { ok: false, skipped: true };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { ok: false, skipped: true, error: 'Unsupported webhook URL protocol' };
    }
    const isProd = typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
    if (isProd && isPrivateOrLoopbackHost(parsedUrl.hostname)) {
      return { ok: false, skipped: true, error: 'Private or loopback webhook host is blocked in production' };
    }
    /* DNS-resolved IP SSRF guard in production (skip when custom fetchFn is injected for unit tests) */
    if (isProd && !options.fetchFn && !isIpLiteral(parsedUrl.hostname)) {
      try {
        const resolved = await lookup(parsedUrl.hostname, { all: true });
        if (resolved.some((entry) => isPrivateOrLoopbackHost(entry.address))) {
          return {
            ok: false,
            skipped: true,
            error: 'Webhook hostname resolved to a private or loopback IP in production',
          };
        }
      } catch {
        return { ok: false, skipped: true, error: 'Webhook hostname DNS resolution failed' };
      }
    }
  } catch {
    return { ok: false, skipped: true, error: 'Invalid webhook URL' };
  }

  const isCriticalSelfHarm =
    event.type === 'self_harm_alert' ||
    event.severity === 'critical' ||
    (Array.isArray(event.tags) && event.tags.includes('self_harm'));

  if (
    !isCriticalSelfHarm &&
    options.kv &&
    typeof options.cooldownSeconds === 'number' &&
    Number.isFinite(options.cooldownSeconds) &&
    options.cooldownSeconds > 0
  ) {
    try {
      const cdKey = `wh:cd:${options.dedupKey ?? `${event.type}:${event.targetType ?? ''}:${event.targetId ?? ''}`}`;
      const hitCount = await options.kv.incrWithTtl(cdKey, options.cooldownSeconds, 1);
      if (hitCount > 1) {
        return { ok: false, skipped: true, error: 'Throttled by webhook cooldown' };
      }
    } catch {
      // KV errors must never prevent critical admin alerts from dispatching
    }
  }

  const platform = options.platform ?? detectWebhookPlatform(rawUrl);
  const payload = formatWebhookPayload(platform, event);
  const timeoutMs = Math.max(500, Math.min(30_000, Math.floor(options.timeoutMs ?? 5000)));
  const fetchFn = options.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(parsedUrl.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'User-Agent': 'Cardien-v2-Notifier/1.0',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: controller.signal,
    });

    if (!res.ok) {
      return {
        ok: false,
        platform,
        status: res.status,
        error: `Webhook HTTP ${res.status}`,
      };
    }

    const bodyText = await res.text().catch(() => '');
    if (bodyText.trim()) {
      try {
        const data: unknown = JSON.parse(bodyText);
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const obj = data as Record<string, unknown>;
          if (typeof obj.errcode === 'number' && obj.errcode !== 0) {
            return {
              ok: false,
              platform,
              status: res.status,
              error: `Webhook errcode ${obj.errcode}${typeof obj.errmsg === 'string' ? `: ${obj.errmsg}` : ''}`,
            };
          }
          if (typeof obj.code === 'number' && obj.code !== 0) {
            return {
              ok: false,
              platform,
              status: res.status,
              error: `Webhook code ${obj.code}${typeof obj.msg === 'string' ? `: ${obj.msg}` : ''}`,
            };
          }
          if (typeof obj.StatusCode === 'number' && obj.StatusCode !== 0) {
            return {
              ok: false,
              platform,
              status: res.status,
              error: `Webhook StatusCode ${obj.StatusCode}${typeof obj.StatusMessage === 'string' ? `: ${obj.StatusMessage}` : ''}`,
            };
          }
        }
      } catch {
        // Non-JSON response on HTTP 2xx is accepted for generic webhooks
      }
    }

    return {
      ok: true,
      platform,
      status: res.status,
    };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? `Webhook request timed out after ${timeoutMs}ms`
          : err.message
        : 'Unknown webhook error';
    return {
      ok: false,
      platform,
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}
