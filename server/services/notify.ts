/**
 * Admin Webhook Notification Service (Rippling v2.0)
 *
 * Sends structured Markdown/text alert payloads compatible with:
 * - WeCom (企业微信机器人)
 * - Feishu / Lark (飞书自定义机器人)
 * - DingTalk (钉钉自定义机器人)
 * - Generic JSON webhooks
 *
 * Strict timeout & full error isolation guarantee webhook failures never disrupt API requests.
 */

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

export function detectWebhookPlatform(webhookUrl: string): WebhookPlatform {
  try {
    const parsed = new URL(webhookUrl);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('qyapi.weixin.qq.com')) return 'wecom';
    if (host.includes('open.feishu.cn') || host.includes('open.larksuite.com')) return 'feishu';
    if (host.includes('oapi.dingtalk.com')) return 'dingtalk';
    return 'generic';
  } catch {
    return 'generic';
  }
}

function buildMarkdownLines(event: AdminWebhookEvent): string {
  const severity: WebhookSeverity = event.severity ?? 'warning';
  const severityTag = SEVERITY_LABEL[severity] ?? '注意';
  const ts = event.timestamp ?? new Date().toISOString();

  const lines: string[] = [
    `### [Rippling ${severityTag}] ${event.title}`,
    `> **事件类型**：${event.type}`,
    `> **说明**：${event.summary}`,
  ];

  if (event.targetType || event.targetId) {
    lines.push(
      `> **目标对象**：${event.targetType ?? 'unknown'}${event.targetId ? ` (#${event.targetId})` : ''}`,
    );
  }
  if (typeof event.reportCount === 'number') {
    lines.push(`> **举报人数**：${event.reportCount}`);
  }
  if (event.tags && event.tags.length > 0) {
    lines.push(`> **风险标签**：${event.tags.join(', ')}`);
  }
  if (event.meta) {
    for (const [k, v] of Object.entries(event.meta)) {
      if (v !== undefined && v !== null && v !== '') {
        lines.push(`> **${k}**：${String(v)}`);
      }
    }
  }
  if (event.adminUrl) {
    lines.push(`> **快速处理**：[前往审核后台](${event.adminUrl})`);
  }
  lines.push(`> **时间**：${ts}`);

  return lines.join('\n');
}

function buildPlainText(event: AdminWebhookEvent): string {
  const severity: WebhookSeverity = event.severity ?? 'warning';
  const severityTag = SEVERITY_LABEL[severity] ?? '注意';
  const ts = event.timestamp ?? new Date().toISOString();

  const lines: string[] = [
    `[Rippling ${severityTag}] ${event.title}`,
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
          title: `[Rippling] ${event.title}`,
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
  } catch {
    return { ok: false, skipped: true, error: 'Invalid webhook URL' };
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
        'User-Agent': 'Rippling-v2-Notifier/1.0',
      },
      body: JSON.stringify(payload),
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
