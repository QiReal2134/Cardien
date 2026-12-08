/**
 * Layer 2C Content Moderation: Alibaba Cloud Content Moderation Enhanced Edition
 * (内容安全增强版 · Green 2022-03-02) Text + Image Adapter
 *
 * Implements native Alibaba Cloud RPC V1 `HMAC-SHA1` signing via `node:crypto` + `fetch`
 * (zero SDK bloat, mirrors the Tencent CMS adapter style).
 *
 * When `accessKeyId` / `accessKeySecret` are not configured, cleanly returns
 * `{ skipped: true, decision: 'pass' }` — the pipeline behaves exactly as before.
 *
 * COST SAFETY (critical — this product has NO spend cap):
 * - `dailyTextLimit` / `dailyImageLimit` are enforced via a fixed-window KV counter
 *   (Asia/Shanghai day boundary). Once the cap is reached the adapter returns
 *   `{ skipped: true, decision: 'pass' }` WITHOUT calling the API, so the account can
 *   never silently fall through to pay-as-you-go billing.
 * - Only HTTP 200 responses are billed by Alibaba Cloud; error paths cost nothing.
 * - `textService` / `imageService` default to the cheapest tiers
 *   (`comment_detection` 7.5 CNY/10k, `baselineCheck` 15 CNY/10k).
 */

import { createHmac, randomUUID } from 'node:crypto';
import type { ModerationRiskTag } from '@shared/constants';
import type { KvStore } from '../cache-kv.js';

export type AliyunModerationDecision = 'pass' | 'review' | 'block';

export interface AliyunGreenConfig {
  accessKeyId?: string;
  accessKeySecret?: string;
  /** Public endpoint (default `https://green-cip.cn-shanghai.aliyuncs.com`). */
  endpoint?: string;
  /** Text service for public comments/posts (default `'comment_detection'`). */
  textService?: string;
  /** Text service for private chat (default `'chat_detection'`). */
  chatService?: string;
  /** Image service (default `'baselineCheck'`). */
  imageService?: string;
  /** Hard daily cap on text API calls (default 20000). `0` disables the provider. */
  dailyTextLimit?: number;
  /** Hard daily cap on image API calls (default 5000). `0` disables the provider. */
  dailyImageLimit?: number;
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Fallback decision on API/network error (default `'review'`). */
  failPolicy?: 'review' | 'pass';
  /** KV store used for daily quota accounting. Omit to disable quota enforcement. */
  kv?: KvStore | null;
  /** Injectable fetch implementation for unit testing. */
  fetchFn?: typeof fetch;
  /** Clock provider (epoch ms) for deterministic signature/quota testing. */
  now?: () => number;
}

export interface AliyunTextInput {
  content: string;
  dataId?: string;
  userId?: string;
  /** Use the private-chat service instead of the public-comment service. */
  isChat?: boolean;
  service?: string;
}

export interface AliyunTextResult {
  skipped: boolean;
  failed?: boolean;
  provider: 'aliyun-green-text';
  decision: AliyunModerationDecision;
  label?: string;
  riskLevel?: string;
  riskTips?: string;
  riskWords: string[];
  score: number;
  riskTags: ModerationRiskTag[];
  requestId?: string;
  error?: string;
  /** True when the call was suppressed by the daily spend guard. */
  quotaExceeded?: boolean;
}

export interface AliyunImageInput {
  /** Public or presigned URL of the image. */
  imageUrl?: string;
  /** Base64-encoded image bytes (alternative to `imageUrl`). */
  imageContentBase64?: string;
  dataId?: string;
  service?: string;
}

export interface AliyunImageResult {
  skipped: boolean;
  failed?: boolean;
  provider: 'aliyun-green-image';
  decision: AliyunModerationDecision;
  label?: string;
  subLabel?: string;
  score: number;
  riskTags: ModerationRiskTag[];
  requestId?: string;
  error?: string;
  quotaExceeded?: boolean;
}

export interface AliyunSignParams {
  accessKeyId: string;
  accessKeySecret: string;
  action: string;
  version: string;
  /** Business parameters (already stringified). */
  params: Record<string, string>;
  timestamp: Date;
  nonce: string;
}

const DEFAULT_ENDPOINT = 'https://green-cip.cn-shanghai.aliyuncs.com';
const API_VERSION = '2022-03-02';
const DEFAULT_TIMEOUT_MS = 5000;
/** Alibaba Cloud caps a single text moderation request at 600 characters. */
const MAX_TEXT_CHARS = 600;
/** Safety bound for base64 image payloads (Alibaba Cloud rejects oversized bodies). */
const MAX_IMAGE_BASE64_CHARS = 5 * 1024 * 1024;

const DECISION_RANK: Record<AliyunModerationDecision, number> = {
  pass: 0,
  review: 1,
  block: 2,
};

function maxDecision(a: AliyunModerationDecision, b: AliyunModerationDecision): AliyunModerationDecision {
  return DECISION_RANK[b] > DECISION_RANK[a] ? b : a;
}

/**
 * RFC 3986 percent-encoding as required by Alibaba Cloud RPC V1 signing.
 *
 * Must match Java's `URLEncoder.encode(...)` + the official replacements, otherwise
 * URLs containing `!` `'` `(` `)` (common in CDN/OSS image paths) produce
 * `SignatureDoesNotMatch`. Verified against the live API.
 */
function percentEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~')
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/**
 * Builds the `application/x-www-form-urlencoded` body for an Alibaba Cloud RPC V1
 * request, including the `Signature` parameter.
 */
export function buildAliyunRpcBody(params: AliyunSignParams): string {
  const allParams: Record<string, string> = {
    AccessKeyId: params.accessKeyId,
    Action: params.action,
    Format: 'JSON',
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: params.nonce,
    SignatureVersion: '1.0',
    Timestamp: params.timestamp.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: params.version,
    ...params.params,
  };

  const canonicalQuery = Object.keys(allParams)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(allParams[k])}`)
    .join('&');

  const stringToSign = `POST&${percentEncode('/')}&${percentEncode(canonicalQuery)}`;
  const signature = createHmac('sha1', `${params.accessKeySecret}&`)
    .update(stringToSign, 'utf8')
    .digest('base64');

  return `${canonicalQuery}&Signature=${percentEncode(signature)}`;
}

function mapAliyunLabelToRiskTags(label: string | undefined): ModerationRiskTag[] {
  const l = String(label ?? '').trim().toLowerCase();
  if (!l || l === 'nonlabel' || l === 'normal' || l === 'none') return [];
  if (l.includes('sexual') || l.includes('porn') || l.includes('sexy')) return ['nsfw'];
  if (l.includes('cyberbullying') || l.includes('profanity') || l.includes('abuse')) return ['bullying'];
  if (l.includes('ad') || l.includes('spam') || l.includes('nonsense')) return ['spam'];
  if (l.includes('privacy')) return ['privacy'];
  if (l.includes('self_harm') || l.includes('suicide')) return ['self_harm'];
  // political_content / violence / contraband / religion / negative_content / C_customized
  return ['forbidden_word'];
}

/** Maps Alibaba Cloud's `riskLevel` to a pipeline decision. */
function mapRiskLevel(riskLevel: string | undefined): AliyunModerationDecision {
  const level = String(riskLevel ?? '').trim().toLowerCase();
  if (level === 'high') return 'block';
  if (level === 'medium') return 'review';
  // low / none / nonLabel / unknown -> pass (low risk is treated as safe per Alibaba guidance)
  return 'pass';
}

/** Asia/Shanghai `YYYY-MM-DD` used as the daily quota window key. */
function shanghaiDayKey(nowMs: number): string {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

interface QuotaCheck {
  allowed: boolean;
  exceeded: boolean;
}

/**
 * Fixed-window daily counter. Returns `exceeded: true` once the cap is hit so the
 * caller can skip the API call entirely (spend guard).
 */
async function checkDailyQuota(
  kv: KvStore | null | undefined,
  kind: 'text' | 'image',
  limit: number,
  nowMs: number,
): Promise<QuotaCheck> {
  if (limit <= 0) return { allowed: false, exceeded: true };
  if (!kv) return { allowed: true, exceeded: false };
  try {
    const key = `moderation:aliyun:${kind}:${shanghaiDayKey(nowMs)}`;
    const used = await kv.incrWithTtl(key, 86_400, 1);
    return { allowed: used <= limit, exceeded: used > limit };
  } catch {
    // Quota accounting must never break moderation: fail open but stay bounded by the API itself.
    return { allowed: true, exceeded: false };
  }
}

interface RawTextResponse {
  Code?: number;
  Message?: string;
  RequestId?: string;
  Data?: {
    // Alibaba Cloud returns lowercase keys in practice (`labels` / `reason` /
    // `descriptions`); the PascalCase variants are kept for forward compatibility.
    Labels?: string;
    labels?: string;
    Reason?: string;
    reason?: string;
    Descriptions?: string;
    descriptions?: string;
    AccountId?: string;
    accountId?: string;
  };
}

interface RawImageLabel {
  Label?: string;
  label?: string;
  /** Enhanced edition returns a per-label risk level; `Confidence` is the 1.0-edition shape. */
  RiskLevel?: string;
  riskLevel?: string;
  Confidence?: number;
  confidence?: number;
  Description?: string;
  description?: string;
}

interface RawImageResponse {
  Code?: number;
  Msg?: string;
  Message?: string;
  RequestId?: string;
  Data?: {
    DataId?: string;
    /** Top-level verdict: `none` / `low` / `medium` / `high`. */
    RiskLevel?: string;
    riskLevel?: string;
    Result?: RawImageLabel[];
    Results?: Array<{ Service?: string; Result?: RawImageLabel[] }>;
  };
}

async function callAliyunApi<TResponse>(
  config: AliyunGreenConfig,
  opts: { action: string; params: Record<string, string> },
): Promise<{ ok: true; data: TResponse; requestId?: string } | { ok: false; error: string }> {
  const accessKeyId = config.accessKeyId?.trim() ?? '';
  const accessKeySecret = config.accessKeySecret?.trim() ?? '';
  const endpoint = (config.endpoint?.trim() || DEFAULT_ENDPOINT).replace(/\/+$/, '');
  const timeoutMs = Math.max(500, Math.min(30_000, Math.floor(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
  const fetchFn = config.fetchFn ?? fetch;
  const nowMs = (config.now ?? Date.now)();

  const body = buildAliyunRpcBody({
    accessKeyId,
    accessKeySecret,
    action: opts.action,
    version: API_VERSION,
    params: opts.params,
    timestamp: new Date(nowMs),
    nonce: randomUUID(),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, error: `Aliyun Green non-JSON response (HTTP ${res.status})` };
    }
    const data = parsed as TResponse & { Code?: number; Message?: string; RequestId?: string };
    const code = typeof data.Code === 'number' ? data.Code : res.status;
    if (code !== 200) {
      return { ok: false, error: `Aliyun Green code=${code} message=${data.Message ?? ''}`.trim() };
    }
    return { ok: true, data: parsed as TResponse, requestId: data.RequestId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Aliyun Green request failed: ${message}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Moderates text via `TextModeration` (enhanced edition).
 */
export async function moderateTextWithAliyun(
  config: AliyunGreenConfig,
  input: AliyunTextInput,
): Promise<AliyunTextResult> {
  const base: AliyunTextResult = {
    skipped: true,
    provider: 'aliyun-green-text',
    decision: 'pass',
    riskWords: [],
    score: 0,
    riskTags: [],
  };

  if (!config.accessKeyId?.trim() || !config.accessKeySecret?.trim()) return base;

  const content = String(input.content ?? '').trim();
  if (!content) return base;
  if (content.length > MAX_TEXT_CHARS) {
    return { ...base, skipped: false, failed: true, decision: config.failPolicy ?? 'review',
      error: `text exceeds ${MAX_TEXT_CHARS} chars; chunk before calling` };
  }

  const nowMs = (config.now ?? Date.now)();
  const textLimit = config.dailyTextLimit ?? 20_000;
  const quota = await checkDailyQuota(config.kv, 'text', textLimit, nowMs);
  if (!quota.allowed) {
    if (textLimit <= 0) {
      return { ...base, quotaExceeded: quota.exceeded, error: 'daily text quota disabled' };
    }
    return {
      ...base,
      skipped: false,
      failed: true,
      decision: config.failPolicy ?? 'review',
      quotaExceeded: quota.exceeded,
      error: 'daily text quota reached',
    };
  }

  const service = input.service
    ?? (input.isChat ? config.chatService : config.textService)
    ?? (input.isChat ? 'chat_detection' : 'comment_detection');

  const serviceParameters: Record<string, string> = { content };
  if (input.userId) serviceParameters.accountId = String(input.userId);
  if (input.dataId) serviceParameters.dataId = String(input.dataId);

  const call = await callAliyunApi<RawTextResponse>(config, {
    action: 'TextModeration',
    params: { Service: service, ServiceParameters: JSON.stringify(serviceParameters) },
  });

  if (!call.ok) {
    return {
      ...base,
      skipped: false,
      failed: true,
      decision: config.failPolicy ?? 'review',
      error: call.error,
    };
  }

  const resp = call.data;
  // Real responses use lowercase `labels` / `reason`; accept both casings.
  const labels = String(resp.Data?.labels ?? resp.Data?.Labels ?? '').trim();
  const rawReason = resp.Data?.reason ?? resp.Data?.Reason;
  let riskLevel: string | undefined;
  let riskTips: string | undefined;
  const riskWords: string[] = [];
  if (rawReason) {
    try {
      const reason = JSON.parse(rawReason) as {
        riskLevel?: string;
        riskTips?: string;
        riskWords?: string | string[];
      };
      riskLevel = reason.riskLevel;
      riskTips = reason.riskTips;
      if (typeof reason.riskWords === 'string') {
        for (const w of reason.riskWords.split(',')) {
          const t = w.trim();
          if (t) riskWords.push(t);
        }
      } else if (Array.isArray(reason.riskWords)) {
        for (const w of reason.riskWords) {
          const t = String(w).trim();
          if (t) riskWords.push(t);
        }
      }
    } catch {
      riskLevel = undefined;
    }
  }

  const tagSet = new Set<ModerationRiskTag>();
  for (const label of labels.split(',').map((s) => s.trim()).filter(Boolean)) {
    for (const tag of mapAliyunLabelToRiskTags(label)) tagSet.add(tag);
  }

  const decision = mapRiskLevel(riskLevel);
  return {
    skipped: false,
    failed: false,
    provider: 'aliyun-green-text',
    decision,
    label: labels || undefined,
    riskLevel,
    riskTips,
    riskWords,
    score: decision === 'block' ? 100 : decision === 'review' ? 60 : 0,
    riskTags: decision === 'pass' ? [] : [...tagSet],
    requestId: call.requestId,
  };
}

/**
 * Moderates an image via `ImageModeration` (enhanced edition, synchronous).
 */
export async function moderateImageWithAliyun(
  config: AliyunGreenConfig,
  input: AliyunImageInput,
): Promise<AliyunImageResult> {
  const base: AliyunImageResult = {
    skipped: true,
    provider: 'aliyun-green-image',
    decision: 'pass',
    score: 0,
    riskTags: [],
  };

  if (!config.accessKeyId?.trim() || !config.accessKeySecret?.trim()) return base;

  const imageUrl = input.imageUrl?.trim();
  const imageContentBase64 = input.imageContentBase64?.trim();
  if (!imageUrl && !imageContentBase64) return base;
  if (imageContentBase64 && imageContentBase64.length > MAX_IMAGE_BASE64_CHARS) {
    return { ...base, skipped: false, failed: true, decision: config.failPolicy ?? 'review',
      error: 'image payload too large' };
  }

  const nowMs = (config.now ?? Date.now)();
  const imageLimit = config.dailyImageLimit ?? 5_000;
  const quota = await checkDailyQuota(config.kv, 'image', imageLimit, nowMs);
  if (!quota.allowed) {
    if (imageLimit <= 0) {
      return { ...base, quotaExceeded: quota.exceeded, error: 'daily image quota disabled' };
    }
    return {
      ...base,
      skipped: false,
      failed: true,
      decision: config.failPolicy ?? 'review',
      quotaExceeded: quota.exceeded,
      error: 'daily image quota reached',
    };
  }

  const service = input.service ?? config.imageService ?? 'baselineCheck';
  const serviceParameters: Record<string, string> = {};
  // Verified against the live API: inline bytes must use `imageBase64Str`.
  // (`imageContent` / `imageBase64` are rejected with "parameter is null(imageUrl、ossBucketName)".)
  if (imageUrl) serviceParameters.imageUrl = imageUrl;
  else if (imageContentBase64) serviceParameters.imageBase64Str = imageContentBase64;
  if (input.dataId) serviceParameters.dataId = String(input.dataId);

  const call = await callAliyunApi<RawImageResponse>(config, {
    action: 'ImageModeration',
    params: { Service: service, ServiceParameters: JSON.stringify(serviceParameters) },
  });

  if (!call.ok) {
    return {
      ...base,
      skipped: false,
      failed: true,
      decision: config.failPolicy ?? 'review',
      error: call.error,
    };
  }

  const resp = call.data;
  const labels: RawImageLabel[] = [
    ...(Array.isArray(resp.Data?.Result) ? resp.Data.Result : []),
    ...(Array.isArray(resp.Data?.Results)
      ? resp.Data.Results.flatMap((r) => (Array.isArray(r.Result) ? r.Result : []))
      : []),
  ];

  let decision: AliyunModerationDecision = 'pass';
  let topLabel: string | undefined;
  let topConfidence = 0;
  const tagSet = new Set<ModerationRiskTag>();

  for (const item of labels) {
    const label = String(item.Label ?? item.label ?? '').trim();
    if (!label || label === 'nonLabel' || label === 'none') continue;

    // The enhanced edition reports a per-label `RiskLevel`; fall back to the
    // 1.0-edition numeric `Confidence` when present.
    const itemRiskLevel = String(item.RiskLevel ?? item.riskLevel ?? '').trim();
    const numericConfidence =
      typeof item.Confidence === 'number'
        ? item.Confidence
        : typeof item.confidence === 'number'
          ? item.confidence
          : undefined;

    let itemDecision: AliyunModerationDecision;
    let itemScore: number;
    if (itemRiskLevel) {
      itemDecision = mapRiskLevel(itemRiskLevel);
      itemScore = itemDecision === 'block' ? 100 : itemDecision === 'review' ? 60 : 0;
    } else if (numericConfidence !== undefined) {
      itemDecision =
        numericConfidence >= 90 ? 'block' : numericConfidence >= 60 ? 'review' : 'pass';
      itemScore = numericConfidence;
    } else {
      itemDecision = 'pass';
      itemScore = 0;
    }

    decision = maxDecision(decision, itemDecision);
    if (itemScore >= topConfidence) {
      topConfidence = itemScore;
      topLabel = label;
    }
    if (itemDecision !== 'pass') {
      for (const tag of mapAliyunLabelToRiskTags(label)) tagSet.add(tag);
    }
  }

  // A top-level `Data.RiskLevel` is authoritative when every label was filtered out.
  const topRiskLevel = String(resp.Data?.RiskLevel ?? resp.Data?.riskLevel ?? '').trim();
  if (topRiskLevel && decision === 'pass') {
    const topDecision = mapRiskLevel(topRiskLevel);
    if (topDecision !== 'pass') {
      decision = topDecision;
      topConfidence = topDecision === 'block' ? 100 : 60;
      if (!topLabel) topLabel = topRiskLevel;
    }
  }

  return {
    skipped: false,
    failed: false,
    provider: 'aliyun-green-image',
    decision,
    label: topLabel,
    subLabel: topRiskLevel || undefined,
    score: topConfidence,
    riskTags: decision === 'pass' ? [] : [...tagSet],
    requestId: call.requestId,
  };
}
