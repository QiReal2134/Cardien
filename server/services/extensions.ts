/**
 * Runtime Extensions (Dynamic Webhooks & Widgets) + Email Reply/Newsletter Dispatchers
 */

import { createHmac } from 'node:crypto';
import net from 'node:net';
import { eq, and, asc, gt, inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db/client';
import { emailSubscriptions, runtimeExtensions } from '../db/schema';
import type { MailSender } from './mailer';

export type WebhookEventName =
  | 'post.published'
  | 'post.commented'
  | 'user.registered'
  | 'report.created';

export function isPrivateOrReservedIp(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean || clean === 'localhost' || clean.endsWith('.local') || clean.endsWith('.internal')) {
    return true;
  }
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    const [a, b] = clean.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b! >= 16 && b! <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b! >= 64 && b! <= 127) return true;
  } else if (ipVer === 6) {
    if (clean === '::1' || clean === '::' || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe80:')) {
      return true;
    }
  }
  return false;
}

export function isSafeExternalUrl(raw: string, allowHttp = true): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && (!allowHttp || u.protocol !== 'http:')) return false;
    if (u.username || u.password) return false;
    if (isPrivateOrReservedIp(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export async function dispatchRuntimeWebhooks(
  db: DbExecutor,
  event: WebhookEventName,
  payload: Record<string, unknown>,
  opts: { fetchFn?: typeof fetch; allowPrivateInTest?: boolean; delivery?: DeliveryProgress } = {},
): Promise<void> {
  const hooks = await db
    .select()
    .from(runtimeExtensions)
    .where(and(eq(runtimeExtensions.kind, 'webhook'), eq(runtimeExtensions.enabled, true)));

  if (hooks.length === 0) {
    if (opts.delivery) opts.delivery.hooksDone = true;
    return;
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const bodyStr = JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    data: payload,
  });

  const { delivery } = opts;
  const results = await Promise.allSettled(
    hooks.map(async (hook) => {
      if (delivery?.sentHooks?.includes(hook.id)) return;
      const cfg = (hook.configJson ?? {}) as Record<string, unknown>;
      const url = typeof cfg.url === 'string' ? cfg.url.trim() : '';
      const events = Array.isArray(cfg.events) ? cfg.events.map(String) : [];
      if (events.length > 0 && !events.includes(event) && !events.includes('*')) return;
      if (!url) return;
      if (!opts.allowPrivateInTest && !isSafeExternalUrl(url, true)) {
        await db
          .update(runtimeExtensions)
          .set({ lastStatus: 'blocked', lastError: 'Target URL blocked by SSRF guard', lastTriggeredAt: new Date(), updatedAt: new Date() })
          .where(eq(runtimeExtensions.id, hook.id));
        return;
      }

      const secret = typeof cfg.secret === 'string' ? cfg.secret : '';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Cardien-Event': event,
      };
      if (delivery) headers['Idempotency-Key'] = `${event}:${String(payload.postId)}:${hook.id}`;
      if (secret) {
        const sig = createHmac('sha256', secret).update(bodyStr).digest('hex');
        headers['X-Cardien-Signature'] = `sha256=${sig}`;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5_000);
      try {
        const res = await fetchFn(url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: controller.signal,
        });
        await db
          .update(runtimeExtensions)
          .set({
            lastStatus: res.ok ? `http_${res.status}` : `error_${res.status}`,
            lastError: res.ok ? null : `HTTP ${res.status}`,
            lastTriggeredAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(runtimeExtensions.id, hook.id));
        if (delivery && res.ok) (delivery.sentHooks ??= []).push(hook.id);
        return res.ok;
      } catch (err) {
        await db
          .update(runtimeExtensions)
          .set({
            lastStatus: 'failed',
            lastError: err instanceof Error ? err.message.slice(0, 200) : 'Request failed',
            lastTriggeredAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(runtimeExtensions.id, hook.id));
        return false;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  if (delivery) delivery.hooksDone = results.every(r => r.status === 'fulfilled' && r.value !== false);
}

export interface DeliveryProgress extends Record<string, unknown> {
  sentHooks?: string[];
  hooksDone?: boolean;
  mailAfter?: string;
  failedMail?: string[];
  mailDone?: boolean;
}

export async function notifyNewsletterSubscribers(
  db: DbExecutor,
  mailSender: MailSender | undefined,
  opts: {
    siteName: string;
    siteOrigin: string;
    postTitle: string;
    postUrl: string;
    excerpt: string;
    progress?: DeliveryProgress;
    checkpoint?: () => Promise<void>;
  },
): Promise<number> {
  const state = opts.progress ?? {};
  if (state.mailDone) return 0;
  if (!mailSender?.enabled) {
    state.mailDone = true;
    return 0;
  }
  const base = opts.siteOrigin ? opts.siteOrigin.replace(/\/+$/, '') : '';
  let sentCount = 0;
  const failed = new Set(state.failedMail);
  const deliver = async (retryIds?: string[]) => {
    const subs = await db
      .select({ id: emailSubscriptions.id, email: emailSubscriptions.email, unsubscribeToken: emailSubscriptions.unsubscribeToken })
      .from(emailSubscriptions)
      .where(and(
        eq(emailSubscriptions.status, 'active'),
        retryIds ? inArray(emailSubscriptions.id, retryIds)
          : state.mailAfter ? gt(emailSubscriptions.id, state.mailAfter) : undefined,
      ))
      .orderBy(asc(emailSubscriptions.id))
      .limit(8);
    // Re-read active subscriptions on retry so an unsubscribe stops delivery.
    for (const id of retryIds ?? []) failed.delete(id);
    const results = await Promise.allSettled(subs.map(async (sub) => {
      const unsubUrl = `${base}/api/newsletter/unsubscribe?token=${encodeURIComponent(sub.unsubscribeToken)}`;
      return mailSender.send({
        to: sub.email,
        subject: `[${opts.siteName}] 新文章发布：${opts.postTitle}`,
        text: `${opts.postTitle}\n\n${opts.excerpt}\n\n阅读全文：${opts.postUrl}\n\n退订链接：${unsubUrl}`,
      });
    }));
    results.forEach((result, index) => {
      if (result.status === 'fulfilled' && result.value.accepted) sentCount++;
      else failed.add(subs[index]!.id);
    });
    if (!retryIds && subs.length) state.mailAfter = subs[subs.length - 1]!.id;
    state.failedMail = [...failed];
    await opts.checkpoint?.();
    return subs.length;
  };
  const retries = [...failed];
  for (let i = 0; i < retries.length; i += 8) await deliver(retries.slice(i, i + 8));
  while (await deliver() === 8) { /* continue from the last delivered id */ }
  state.mailDone = failed.size === 0;
  if (failed.size) console.warn('[newsletter] delivery failures', { count: failed.size });
  return sentCount;
}
