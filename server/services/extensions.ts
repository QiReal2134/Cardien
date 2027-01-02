/**
 * Runtime Extensions (Dynamic Webhooks & Widgets) + Email Reply/Newsletter Dispatchers
 */

import { createHmac } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { eq, and, asc, gt, inArray } from 'drizzle-orm';
import type { DbExecutor } from '../db/client';
import { emailSubscriptions, runtimeExtensions } from '../db/schema';
import { POST_KIND_LABELS, type PostKind } from '../../shared/post-kind';
import type { MailSender } from './mailer';

export type WebhookEventName =
  | 'post.published'
  | 'post.commented'
  | 'user.registered'
  | 'report.created';

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family?: number }>>;

function isPrivateOrReservedIpv4Parts(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Hextets(raw: string): Uint16Array | null {
  const input = raw.trim().toLowerCase();
  if (!input || input.includes('%')) return null;

  let working = input;
  const lastColon = working.lastIndexOf(':');
  let ipv4Tail: [number, number] | null = null;
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = working.slice(lastColon + 1);
    if (net.isIP(v4) !== 4) return null;
    const parts = v4.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    ipv4Tail = [((parts[0]! << 8) | parts[1]!) >>> 0, ((parts[2]! << 8) | parts[3]!) >>> 0];
    working = working.slice(0, lastColon);
    if (working.endsWith(':')) {
      working += ':';
    }
  }

  const dblIdx = working.indexOf('::');
  if (dblIdx !== -1 && working.indexOf('::', dblIdx + 2) !== -1) return null;

  const parseGroups = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(Number.parseInt(p, 16));
    }
    return out;
  };

  const targetGroups = ipv4Tail ? 6 : 8;
  let groups: number[];
  if (dblIdx !== -1) {
    const left = parseGroups(working.slice(0, dblIdx));
    const right = parseGroups(working.slice(dblIdx + 2));
    if (!left || !right) return null;
    const missing = targetGroups - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const parsed = parseGroups(working);
    if (!parsed || parsed.length !== targetGroups) return null;
    groups = parsed;
  }

  if (ipv4Tail) groups.push(ipv4Tail[0], ipv4Tail[1]);
  if (groups.length !== 8) return null;
  return Uint16Array.from(groups);
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const g = parseIpv6Hextets(host);
  if (!g) return true; // Fail closed on malformed IPv6

  const allZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // Unspecified `::`, loopback `::1`, and deprecated IPv4-compatible `::/96`
  if (allZeroPrefix5 && g[5] === 0) return true;
  // IPv4-mapped `::ffff:0:0/96`
  if (allZeroPrefix5 && g[5] === 0xffff) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    return isPrivateOrReservedIpv4Parts(a, b);
  }
  // IPv4-translated `::ffff:0:0:0/96`
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    const a = (g[6]! >> 8) & 0xff;
    const b = g[6]! & 0xff;
    return isPrivateOrReservedIpv4Parts(a, b);
  }
  // NAT64 well-known `64:ff9b::/96` and local-use `64:ff9b:1::/48`
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 1) return true;
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const a = (g[6]! >> 8) & 0xff;
      const b = g[6]! & 0xff;
      return isPrivateOrReservedIpv4Parts(a, b);
    }
  }
  // 6to4 `2002::/16` (embedded IPv4 in g[1..2])
  if (g[0] === 0x2002) {
    const a = (g[1]! >> 8) & 0xff;
    const b = g[1]! & 0xff;
    return isPrivateOrReservedIpv4Parts(a, b);
  }
  // Discard prefix `100::/64`
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // Unique Local `fc00::/7` (fc00..fdff)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // Link-local `fe80::/10` (fe80..febf)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // Deprecated site-local `fec0::/10`
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  // Multicast `ff00::/8`
  if ((g[0]! & 0xff00) === 0xff00) return true;

  return false;
}

function isIpLiteral(hostname: string): boolean {
  const clean = hostname.trim().replace(/^\[|\]$/g, '');
  return net.isIP(clean) !== 0 || clean.includes(':');
}

export function isPrivateOrReservedIp(hostname: string): boolean {
  const stripped = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!stripped || stripped.includes('%')) return true;
  const clean = stripped.replace(/\.+$/, '');
  if (
    !clean ||
    clean === 'localhost' ||
    clean.endsWith('.localhost') ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    clean.endsWith('.arpa')
  ) {
    return true;
  }

  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    const parts = clean.split('.').map(Number);
    return isPrivateOrReservedIpv4Parts(parts[0]!, parts[1]!);
  }
  if (ipVer === 6 || clean.includes(':')) {
    return isPrivateOrReservedIpv6(clean);
  }

  // Reject single-label internal hostnames (e.g. `redis`, `metadata`) and non-canonical numeric IPv4 forms
  if (!clean.includes('.')) return true;
  if (/^(0x[0-9a-f]+|\d+)(\.(0x[0-9a-f]+|\d+)){1,3}$/i.test(clean)) {
    try {
      const normalized = new URL(`http://${clean}`).hostname;
      if (normalized && normalized !== clean) {
        return isPrivateOrReservedIp(normalized);
      }
    } catch {
      return true;
    }
    return true;
  }

  return false;
}

export function isSafeExternalUrl(raw: string, allowHttp = true): boolean {
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return false;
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

export async function resolveAndValidateExternalUrl(
  raw: string,
  opts: {
    allowHttp?: boolean;
    lookupFn?: DnsLookupFn;
    skipDnsLookup?: boolean;
  } = {},
): Promise<{ ok: true; url: URL } | { ok: false; reason: string }> {
  const allowHttp = opts.allowHttp ?? true;
  if (!isSafeExternalUrl(raw, allowHttp)) {
    return { ok: false, reason: 'Target URL blocked by SSRF guard' };
  }
  const url = new URL(raw);
  const host = url.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!opts.skipDnsLookup && !isIpLiteral(host)) {
    try {
      const resolved = await (opts.lookupFn ?? dns.lookup)(host, { all: true });
      if (!Array.isArray(resolved) || resolved.length === 0) {
        return { ok: false, reason: 'Target hostname resolved to no addresses' };
      }
      if (resolved.some((entry) => !entry?.address || isPrivateOrReservedIp(entry.address))) {
        return { ok: false, reason: 'Target hostname resolved to a private or reserved IP' };
      }
    } catch {
      return { ok: false, reason: 'Target hostname DNS resolution failed' };
    }
  }
  return { ok: true, url };
}

export async function deliverWebhookToExtension(
  db: DbExecutor,
  hook: typeof runtimeExtensions.$inferSelect,
  event: WebhookEventName,
  payload: Record<string, unknown>,
  opts: {
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
    allowPrivateInTest?: boolean;
    delivery?: DeliveryProgress;
    ignoreEventFilter?: boolean;
  } = {},
): Promise<boolean | undefined> {
  const { delivery } = opts;
  if (delivery?.sentHooks?.includes(hook.id)) return;
  const cfg = (hook.configJson ?? {}) as Record<string, unknown>;
  const url = typeof cfg.url === 'string' ? cfg.url.trim() : '';
  const events = Array.isArray(cfg.events) ? cfg.events.map(String) : [];
  if (!opts.ignoreEventFilter && events.length > 0 && !events.includes(event) && !events.includes('*')) return;
  if (!url) {
    if (opts.ignoreEventFilter) {
      await db
        .update(runtimeExtensions)
        .set({ lastStatus: 'failed', lastError: 'Webhook URL is empty', lastTriggeredAt: new Date(), updatedAt: new Date() })
        .where(eq(runtimeExtensions.id, hook.id));
      return false;
    }
    return;
  }
  if (!opts.allowPrivateInTest) {
    const check = await resolveAndValidateExternalUrl(url, {
      allowHttp: true,
      lookupFn: opts.lookupFn,
      skipDnsLookup: Boolean(opts.fetchFn && !opts.lookupFn),
    });
    if (!check.ok) {
      await db
        .update(runtimeExtensions)
        .set({ lastStatus: 'blocked', lastError: 'Target URL blocked by SSRF guard', lastTriggeredAt: new Date(), updatedAt: new Date() })
        .where(eq(runtimeExtensions.id, hook.id));
      return opts.ignoreEventFilter ? false : undefined;
    }
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const bodyStr = JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    data: payload,
  });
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
      redirect: 'error',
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
}

export async function dispatchRuntimeWebhooks(
  db: DbExecutor,
  event: WebhookEventName,
  payload: Record<string, unknown>,
  opts: {
    fetchFn?: typeof fetch;
    lookupFn?: DnsLookupFn;
    allowPrivateInTest?: boolean;
    delivery?: DeliveryProgress;
  } = {},
): Promise<void> {
  const hooks = await db
    .select()
    .from(runtimeExtensions)
    .where(and(eq(runtimeExtensions.kind, 'webhook'), eq(runtimeExtensions.enabled, true)));

  if (hooks.length === 0) {
    if (opts.delivery) opts.delivery.hooksDone = true;
    return;
  }

  const { delivery } = opts;
  const results = await Promise.allSettled(
    hooks.map((hook) => deliverWebhookToExtension(db, hook, event, payload, opts)),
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
    postKind?: PostKind;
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
        subject: `[${opts.siteName}] 新${POST_KIND_LABELS[opts.postKind ?? 'article']} · ${opts.postTitle}`,
        text: `${opts.postKind === 'moment' ? '' : opts.postTitle + '\n\n'}${opts.excerpt}\n\n阅读全文：${opts.postUrl}\n\n退订链接：${unsubUrl}`,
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
