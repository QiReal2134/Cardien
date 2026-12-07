/**
 * Layer 2A Content Moderation: Tencent Cloud TMS (Text) & IMS (Image + OCR) Adapter
 *
 * Implements native TC3-HMAC-SHA256 signing via `node:crypto` + `fetch` (zero SDK bloat).
 * When `secretId` / `secretKey` are not configured, cleanly returns `{ skipped: true, decision: 'pass' }`.
 */

import { createHash, createHmac } from 'node:crypto';
import type { ModerationRiskTag } from '@shared/constants';

export type TencentModerationDecision = 'pass' | 'review' | 'block';

export interface TencentCmsConfig {
  secretId?: string;
  secretKey?: string;
  /** Tencent Cloud region (default `'ap-guangzhou'`). */
  region?: string;
  /** Optional TMS business strategy ID (`BizType`). */
  tmsBizType?: string;
  /** Optional IMS business strategy ID (`BizType`). */
  imsBizType?: string;
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
  /** Fallback decision on API/network error (default `'review'`). */
  failPolicy?: 'review' | 'pass';
  /** Injectable fetch implementation for unit testing. */
  fetchFn?: typeof fetch;
  /** Clock provider (epoch ms) for deterministic signature testing. */
  now?: () => number;
}

export interface Tc3SignParams {
  secretId: string;
  secretKey: string;
  service: 'tms' | 'ims' | string;
  host: string;
  action: string;
  version: string;
  region: string;
  payload: string;
  timestampSec: number;
}

export interface TencentTmsInput {
  content: string;
  dataId?: string;
  userId?: string;
  bizType?: string;
}

export interface TencentTmsResult {
  skipped: boolean;
  failed?: boolean;
  provider: 'tencent-tms';
  decision: TencentModerationDecision;
  label?: string;
  subLabel?: string;
  score: number;
  keywords: string[];
  riskTags: ModerationRiskTag[];
  requestId?: string;
  error?: string;
}

export interface TencentImsInput {
  /** Public or presigned URL of the image (e.g. R2 short-lived presigned read URL). */
  fileUrl?: string;
  /** Base64-encoded image bytes (alternative to `fileUrl`). */
  fileContentBase64?: string;
  /** Raw image bytes (automatically encoded to base64 if `fileContentBase64` is omitted). */
  fileBytes?: Uint8Array;
  dataId?: string;
  bizType?: string;
}

export interface TencentImsOcrHit {
  text: string;
  decision: TencentModerationDecision;
  label?: string;
  score: number;
  keywords: string[];
}

export interface TencentImsResult {
  skipped: boolean;
  failed?: boolean;
  provider: 'tencent-ims';
  decision: TencentModerationDecision;
  label?: string;
  subLabel?: string;
  score: number;
  /** All OCR text segments extracted from the image by IMS. */
  ocrTexts: string[];
  ocrHits: TencentImsOcrHit[];
  riskTags: ModerationRiskTag[];
  requestId?: string;
  error?: string;
}

const TMS_HOST = 'tms.tencentcloudapi.com';
const IMS_HOST = 'ims.tencentcloudapi.com';
const CMS_API_VERSION = '2020-12-29';
const DEFAULT_REGION = 'ap-guangzhou';
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TMS_TEXT_CHARS = 10_000;
/** 腾讯云 IMS `FileContent`（Base64）单请求上限 5 MB；超出必然被服务端拒绝。 */
const MAX_IMS_BASE64_CHARS = 5 * 1024 * 1024;

function sha256HexLocal(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function hmacSha256Hex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data, 'utf8').digest('hex');
}

/**
 * Computes standard Tencent Cloud API v3 `TC3-HMAC-SHA256` request headers.
 */
export function buildTc3AuthorizationHeaders(params: Tc3SignParams): Record<string, string> {
  const contentType = 'application/json; charset=utf-8';
  const actionLower = params.action.toLowerCase();
  const date = new Date(params.timestampSec * 1000).toISOString().slice(0, 10);

  const canonicalHeaders =
    `content-type:${contentType}\n` +
    `host:${params.host}\n` +
    `x-tc-action:${actionLower}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const hashedRequestPayload = sha256HexLocal(params.payload);

  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedRequestPayload,
  ].join('\n');

  const credentialScope = `${date}/${params.service}/tc3_request`;
  const hashedCanonicalRequest = sha256HexLocal(canonicalRequest);
  const stringToSign = [
    'TC3-HMAC-SHA256',
    String(params.timestampSec),
    credentialScope,
    hashedCanonicalRequest,
  ].join('\n');

  const secretDate = hmacSha256(`TC3${params.secretKey}`, date);
  const secretService = hmacSha256(secretDate, params.service);
  const secretSigning = hmacSha256(secretService, 'tc3_request');
  const signature = hmacSha256Hex(secretSigning, stringToSign);

  const authorization =
    `TC3-HMAC-SHA256 Credential=${params.secretId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    Authorization: authorization,
    'Content-Type': contentType,
    Host: params.host,
    'X-TC-Action': params.action,
    'X-TC-Timestamp': String(params.timestampSec),
    'X-TC-Version': params.version,
    'X-TC-Region': params.region,
  };
}

const DECISION_RANK: Record<TencentModerationDecision, number> = {
  pass: 0,
  review: 1,
  block: 2,
};

function maxTencentDecision(
  a: TencentModerationDecision,
  b: TencentModerationDecision,
): TencentModerationDecision {
  return DECISION_RANK[b] > DECISION_RANK[a] ? b : a;
}

/**
 * Codepoint-safe UTF-16 truncation that never splits a surrogate pair.
 */
function truncateUtf16Safe(str: string, maxChars: number): string {
  if (str.length <= maxChars) return str;
  if (maxChars <= 0) return '';
  const lastCode = str.charCodeAt(maxChars - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return str.slice(0, maxChars - 1);
  }
  return str.slice(0, maxChars);
}

function mapSuggestion(suggestion: unknown): TencentModerationDecision {
  const s = String(suggestion ?? '').trim().toLowerCase();
  if (s === 'block') return 'block';
  if (s === 'review') return 'review';
  if (s === 'pass') return 'pass';
  return 'review';
}

function mapTencentLabelToRiskTags(label: string | undefined): ModerationRiskTag[] {
  const l = String(label ?? '').trim().toLowerCase();
  if (!l || l === 'normal') return [];
  if (l.includes('porn') || l.includes('sexy') || l.includes('erotic')) return ['nsfw'];
  if (l.includes('abuse') || l.includes('insult') || l.includes('bully')) return ['bullying'];
  if (l.includes('ad') || l.includes('spam') || l.includes('flood')) return ['spam'];
  if (l.includes('privacy') || l.includes('dox')) return ['privacy'];
  if (l.includes('suicide') || l.includes('self')) return ['self_harm'];
  if (l.includes('polity') || l.includes('terror') || l.includes('illegal') || l.includes('contraband')) {
    return ['forbidden_word'];
  }
  return ['forbidden_word'];
}

async function callTencentApi<TResponse>(
  config: TencentCmsConfig,
  opts: {
    service: 'tms' | 'ims';
    host: string;
    action: string;
    body: Record<string, unknown>;
  },
): Promise<{ ok: true; data: TResponse; requestId?: string } | { ok: false; error: string }> {
  const secretId = config.secretId?.trim() ?? '';
  const secretKey = config.secretKey?.trim() ?? '';
  const region = config.region?.trim() || DEFAULT_REGION;
  const timeoutMs = Math.max(500, Math.min(30_000, Math.floor(config.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
  const fetchFn = config.fetchFn ?? fetch;
  const nowMs = (config.now ?? Date.now)();
  const timestampSec = Math.floor(nowMs / 1000);

  const payload = JSON.stringify(opts.body);
  const headers = buildTc3AuthorizationHeaders({
    secretId,
    secretKey,
    service: opts.service,
    host: opts.host,
    action: opts.action,
    version: CMS_API_VERSION,
    region,
    payload,
    timestampSec,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(`https://${opts.host}/`, {
      method: 'POST',
      headers,
      body: payload,
      signal: controller.signal,
    });

    if (!res.ok) {
      return { ok: false, error: `Tencent ${opts.service.toUpperCase()} HTTP ${res.status}` };
    }

    const json = (await res.json()) as {
      Response?: TResponse & {
        RequestId?: string;
        Error?: { Code?: string; Message?: string };
      };
    };

    const resp = json?.Response;
    if (!resp) {
      return { ok: false, error: 'Malformed Tencent Cloud response (missing Response)' };
    }
    if (resp.Error) {
      return {
        ok: false,
        error: `${resp.Error.Code ?? 'APIError'}: ${resp.Error.Message ?? 'Unknown Tencent API error'}`,
      };
    }

    return { ok: true, data: resp, requestId: resp.RequestId };
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? `Tencent ${opts.service.toUpperCase()} timed out after ${timeoutMs}ms`
          : err.message
        : 'Unknown Tencent Cloud network error';
    return { ok: false, error: message };
  } finally {
    clearTimeout(timer);
  }
}

interface RawTmsResponse {
  Suggestion?: string;
  Label?: string;
  SubLabel?: string;
  Score?: number;
  Keywords?: string[];
  DetailResults?: Array<{
    Label?: string;
    Suggestion?: string;
    Keywords?: string[];
    Score?: number;
  }>;
}

/**
 * Moderates text via Tencent Cloud TMS (`TextModeration`).
 * Returns `{ skipped: true, decision: 'pass' }` when credentials are absent or text is empty.
 */
export async function moderateTextWithTencent(
  config: TencentCmsConfig | null | undefined,
  input: TencentTmsInput,
): Promise<TencentTmsResult> {
  const secretId = config?.secretId?.trim();
  const secretKey = config?.secretKey?.trim();
  const text = String(input.content ?? '').trim();

  if (!secretId || !secretKey || !text) {
    return {
      skipped: true,
      provider: 'tencent-tms',
      decision: 'pass',
      score: 0,
      keywords: [],
      riskTags: [],
    };
  }

  const clipped = truncateUtf16Safe(text, MAX_TMS_TEXT_CHARS);
  const body: Record<string, unknown> = {
    Content: Buffer.from(clipped, 'utf8').toString('base64'),
  };
  const bizType = input.bizType ?? config?.tmsBizType;
  if (bizType) body.BizType = bizType;
  if (input.dataId) body.DataId = input.dataId;
  if (input.userId) body.User = { UserId: input.userId };

  const call = await callTencentApi<RawTmsResponse>(config!, {
    service: 'tms',
    host: TMS_HOST,
    action: 'TextModeration',
    body,
  });

  if (!call.ok) {
    const failDecision: TencentModerationDecision = config?.failPolicy ?? 'review';
    return {
      skipped: false,
      failed: true,
      provider: 'tencent-tms',
      decision: failDecision,
      score: 0,
      keywords: [],
      riskTags: [],
      error: call.error,
    };
  }

  const resp = call.data;
  let decision = mapSuggestion(resp.Suggestion);
  const keywordSet = new Set<string>(Array.isArray(resp.Keywords) ? resp.Keywords : []);
  const tagSet = new Set<ModerationRiskTag>(
    decision !== 'pass' ? mapTencentLabelToRiskTags(resp.Label) : [],
  );

  if (Array.isArray(resp.DetailResults)) {
    for (const detail of resp.DetailResults) {
      if (Array.isArray(detail.Keywords)) {
        for (const kw of detail.Keywords) {
          if (kw) keywordSet.add(kw);
        }
      }
      if (detail.Suggestion) {
        const detailDec = mapSuggestion(detail.Suggestion);
        decision = maxTencentDecision(decision, detailDec);
        if (detailDec !== 'pass') {
          for (const tag of mapTencentLabelToRiskTags(detail.Label)) {
            tagSet.add(tag);
          }
        }
      }
    }
  }

  return {
    skipped: false,
    failed: false,
    provider: 'tencent-tms',
    decision,
    label: resp.Label,
    subLabel: resp.SubLabel,
    score: typeof resp.Score === 'number' ? resp.Score : 0,
    keywords: [...keywordSet],
    riskTags: [...tagSet],
    requestId: call.requestId,
  };
}

interface RawImsOcrDetail {
  Text?: string;
  Suggestion?: string;
  Label?: string;
  SubLabel?: string;
  Score?: number;
  Keywords?: string[];
  LibId?: string;
  LibName?: string;
}

interface RawImsOcrResult {
  Scene?: string;
  Suggestion?: string;
  Label?: string;
  SubLabel?: string;
  Score?: number;
  Text?: string;
  Keywords?: string[];
  Details?: RawImsOcrDetail[];
}

export interface TencentImsRawResponse {
  Suggestion?: string;
  Label?: string;
  SubLabel?: string;
  Score?: number;
  LabelResults?: Array<{
    Scene?: string;
    Suggestion?: string;
    Label?: string;
    SubLabel?: string;
    Score?: number;
  }>;
  /** Real Tencent Cloud IMS 2020-12-29 OCR response field. */
  OcrResults?: RawImsOcrResult[];
  /** Legacy / mock fallback OCR response field. */
  TextResults?: Array<{
    Text?: string;
    Suggestion?: string;
    Label?: string;
    Score?: number;
    Keywords?: string[];
  }>;
}

/**
 * Moderates an image (visual content + OCR text) via Tencent Cloud IMS (`ImageModeration`).
 * Returns `{ skipped: true, decision: 'pass' }` when credentials are absent.
 */
export async function moderateImageWithTencent(
  config: TencentCmsConfig | null | undefined,
  input: TencentImsInput,
): Promise<TencentImsResult> {
  const secretId = config?.secretId?.trim();
  const secretKey = config?.secretKey?.trim();

  if (!secretId || !secretKey) {
    return {
      skipped: true,
      provider: 'tencent-ims',
      decision: 'pass',
      score: 0,
      ocrTexts: [],
      ocrHits: [],
      riskTags: [],
    };
  }

  const base64Content = input.fileUrl
    ? undefined
    : (input.fileContentBase64 ??
      (input.fileBytes ? Buffer.from(input.fileBytes).toString('base64') : undefined));

  if (!input.fileUrl && !base64Content) {
    return {
      skipped: true,
      provider: 'tencent-ims',
      decision: 'pass',
      score: 0,
      ocrTexts: [],
      ocrHits: [],
      riskTags: [],
    };
  }

  /* 3.75~5 MiB 图片 Base64 后会超过腾讯 IMS 5 MB 上限；仅当走 FileContent 时校验 */
  if (!input.fileUrl && base64Content && base64Content.length > MAX_IMS_BASE64_CHARS) {
    return {
      skipped: false,
      failed: true,
      provider: 'tencent-ims',
      decision: config?.failPolicy ?? 'review',
      score: 0,
      ocrTexts: [],
      ocrHits: [],
      riskTags: [],
      error: `Image base64 payload (${base64Content.length} chars) exceeds Tencent IMS 5 MB limit`,
    };
  }

  const body: Record<string, unknown> = {};
  if (input.fileUrl) {
    body.FileUrl = input.fileUrl;
  } else if (base64Content) {
    body.FileContent = base64Content;
  }
  const bizType = input.bizType ?? config?.imsBizType;
  if (bizType) body.BizType = bizType;
  if (input.dataId) body.DataId = input.dataId;

  const call = await callTencentApi<TencentImsRawResponse>(config!, {
    service: 'ims',
    host: IMS_HOST,
    action: 'ImageModeration',
    body,
  });

  if (!call.ok) {
    const failDecision: TencentModerationDecision = config?.failPolicy ?? 'review';
    return {
      skipped: false,
      failed: true,
      provider: 'tencent-ims',
      decision: failDecision,
      score: 0,
      ocrTexts: [],
      ocrHits: [],
      riskTags: [],
      error: call.error,
    };
  }

  const resp = call.data;
  let decision = mapSuggestion(resp.Suggestion);
  const tagSet = new Set<ModerationRiskTag>(
    decision !== 'pass' ? mapTencentLabelToRiskTags(resp.Label) : [],
  );
  const ocrTextSet = new Set<string>();
  const ocrHits: TencentImsOcrHit[] = [];

  if (Array.isArray(resp.LabelResults)) {
    for (const item of resp.LabelResults) {
      if (item.Suggestion) {
        const itemDec = mapSuggestion(item.Suggestion);
        decision = maxTencentDecision(decision, itemDec);
        if (itemDec !== 'pass') {
          for (const tag of mapTencentLabelToRiskTags(item.Label)) {
            tagSet.add(tag);
          }
        }
      }
    }
  }

  // Primary Tencent Cloud IMS 2020-12-29 OCR field: OcrResults
  if (Array.isArray(resp.OcrResults)) {
    for (const ocr of resp.OcrResults) {
      const topText = String(ocr.Text ?? '').trim();
      if (topText) ocrTextSet.add(topText);

      const topDec: TencentModerationDecision = ocr.Suggestion ? mapSuggestion(ocr.Suggestion) : 'pass';
      decision = maxTencentDecision(decision, topDec);
      if (topDec !== 'pass') {
        for (const tag of mapTencentLabelToRiskTags(ocr.Label)) {
          tagSet.add(tag);
        }
      }

      const details = Array.isArray(ocr.Details) ? ocr.Details : [];
      if (details.length > 0) {
        for (const detail of details) {
          const detailText = String(detail.Text ?? '').trim();
          if (detailText) ocrTextSet.add(detailText);

          const detailDec: TencentModerationDecision = detail.Suggestion
            ? mapSuggestion(detail.Suggestion)
            : topDec;
          decision = maxTencentDecision(decision, detailDec);

          const keywords = Array.isArray(detail.Keywords) ? detail.Keywords.filter(Boolean) : [];
          const label = detail.Label ?? ocr.Label;
          const score =
            typeof detail.Score === 'number'
              ? detail.Score
              : typeof ocr.Score === 'number'
                ? ocr.Score
                : 0;

          if (detailDec !== 'pass' || keywords.length > 0) {
            ocrHits.push({
              text: detailText || topText,
              decision: detailDec,
              label,
              score,
              keywords,
            });
            for (const tag of mapTencentLabelToRiskTags(label)) {
              tagSet.add(tag);
            }
          }
        }
      } else {
        const keywords = Array.isArray(ocr.Keywords) ? ocr.Keywords.filter(Boolean) : [];
        if (topDec !== 'pass' || keywords.length > 0) {
          ocrHits.push({
            text: topText,
            decision: topDec,
            label: ocr.Label,
            score: typeof ocr.Score === 'number' ? ocr.Score : 0,
            keywords,
          });
          for (const tag of mapTencentLabelToRiskTags(ocr.Label)) {
            tagSet.add(tag);
          }
        }
      }
    }
  }

  // Backward-compatible fallback: TextResults
  if (Array.isArray(resp.TextResults)) {
    for (const ocr of resp.TextResults) {
      const text = String(ocr.Text ?? '').trim();
      if (text) ocrTextSet.add(text);
      const ocrDec = ocr.Suggestion ? mapSuggestion(ocr.Suggestion) : 'pass';
      decision = maxTencentDecision(decision, ocrDec);

      const keywords = Array.isArray(ocr.Keywords) ? ocr.Keywords.filter(Boolean) : [];
      if (ocrDec !== 'pass' || keywords.length > 0) {
        ocrHits.push({
          text,
          decision: ocrDec,
          label: ocr.Label,
          score: typeof ocr.Score === 'number' ? ocr.Score : 0,
          keywords,
        });
        for (const tag of mapTencentLabelToRiskTags(ocr.Label)) {
          tagSet.add(tag);
        }
      }
    }
  }

  return {
    skipped: false,
    failed: false,
    provider: 'tencent-ims',
    decision,
    label: resp.Label,
    subLabel: resp.SubLabel,
    score: typeof resp.Score === 'number' ? resp.Score : 0,
    ocrTexts: [...ocrTextSet],
    ocrHits,
    riskTags: [...tagSet],
    requestId: call.requestId,
  };
}
