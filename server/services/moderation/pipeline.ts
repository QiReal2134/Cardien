/**
 * Four-Layer Content Moderation Pipeline & Site Policy Orchestrator (Cardien v2.0)
 *
 * Orchestrates:
 * - Layer 1: Local deterministic defense (< 3ms): Aho-Corasick forbidden words,
 *   community privacy/spam regexes (CN mobile, checksum-validated 18-digit ID card, vx/QQ/spam),
 *   and 5-min KV duplicate spam detection
 * - Layer 2: AI text/image/semantic defense: Tencent Cloud TMS/IMS (+ OCR AC scan) &
 *   lightweight OpenAI-compatible LLM judge (bullying / doxxing / self_harm / spam / nsfw)
 * - Layer 3: Dynamic 4-mode site policy (`normal`, `strict_anon`, `night_guard` respecting
 *   Asia/Shanghai `HH:MM-HH:MM`, `lockdown`)
 * - Layer 4: Community report auto-fold helper (`>= 3` distinct users) + admin Webhook builders
 *
 * CRITICAL SECURITY INVARIANT:
 * `userMessage` is ALWAYS a sanitized generic category message and NEVER contains exact
 * matched forbidden words, raw regex extracts, or internal AI prompt/keyword details.
 * Detailed hits live exclusively in `internalDetail` for `moderation_logs` and admin UI.
 */

import {
  DEFAULT_MODERATION_MODE,
  DEFAULT_NIGHT_GUARD_WINDOW,
  REPORT_AUTO_FOLD_THRESHOLD,
  STRICT_ANON_NEW_USER_POST_THRESHOLD,
  type ModerationDecision,
  type ModerationMode,
  type ModerationRiskTag,
  type ModerationStage,
  type PostStatus,
} from '@shared/constants';
import type { KvStore } from '../cache-kv.js';
import {
  sendAdminWebhook,
  type AdminWebhookEvent,
  type SendAdminWebhookOptions,
  type SendAdminWebhookResult,
} from '../notify.js';
import {
  AcAutomaton,
  checkDuplicateSpam,
  compileForbiddenWords,
  detectCampusPatterns,
  hasExternalLinks,
  normalizeText,
  type AcMatchHit,
  type CampusPatternHit,
  type DuplicateSpamResult,
  type ForbiddenWordRule,
} from './ac-filter.js';
import {
  moderateImageWithAliyun,
  moderateTextWithAliyun,
  type AliyunGreenConfig,
  type AliyunImageInput,
  type AliyunImageResult,
  type AliyunTextResult,
} from './aliyun-green.js';
import {
  judgeContentWithLlm,
  type LlmJudgeConfig,
  type LlmJudgeResult,
} from './llm-judge.js';
import {
  moderateImageWithTencent,
  moderateTextWithTencent,
  type TencentCmsConfig,
  type TencentImsInput,
  type TencentImsResult,
  type TencentTmsResult,
} from './tencent-cms.js';

export type { ModerationDecision, ModerationMode, ModerationRiskTag, ModerationStage };

export const SELF_HARM_CARE_NOTICE =
  '如果你正在经历难过或困扰的时刻，请记得你并不孤单。可以随时联系信任的家人或朋友，或拨打全国心理援助热线 12356 / 希望24热线 400-161-9995 寻求专业支持。';

export type ModerationTargetType = 'post' | 'comment' | 'chat' | 'media';

export interface ModerationStageLog {
  stage: ModerationStage;
  decision: ModerationDecision;
  riskTags: ModerationRiskTag[];
  detail: Record<string, unknown>;
}

export interface ModerationInternalDetail {
  stages: ModerationStageLog[];
  acHits: AcMatchHit[];
  matchedWords: string[];
  patternHits: CampusPatternHit[];
  duplicateSpam: DuplicateSpamResult | null;
  tmsResult: TencentTmsResult | null;
  imsResults: TencentImsResult[];
  /** Alibaba Cloud Green enhanced-edition text result (Layer 2C). */
  aliyunTextResult: AliyunTextResult | null;
  /** Alibaba Cloud Green enhanced-edition image results (Layer 2D). */
  aliyunImageResults: AliyunImageResult[];
  llmResult: LlmJudgeResult | null;
  riskTags: ModerationRiskTag[];
  appliedMode: ModerationMode;
  modeTriggered: boolean;
  modeReason: string | null;
  /** Admin-only Chinese summary (may cite matched words/categories; NEVER send to normal users). */
  reasonSummary: string | null;
}

export interface ModerationPipelineInput {
  targetType?: ModerationTargetType;
  title?: string;
  content: string;
  /** Optional auxiliary text (e.g. poll options) inspected by regex/external links/AI without mutating sanitizedContent. */
  extraText?: string;
  userId?: string;
  isAnonymous?: boolean;
  /** Author's existing published post count (used by `strict_anon` first-3-posts rule). */
  userPostCount?: number;
  /** Whether the post includes uploaded images. */
  hasImages?: boolean;
  /** Optional images to submit to Tencent IMS during Layer 2. */
  images?: TencentImsInput[];
  /** Whether the target block is a high-sensitivity block (e.g. anonymous). */
  isSensitiveBlock?: boolean;
  /** Admins/moderators may bypass Layer 3 site-mode holds (never bypasses explicit blocks). */
  bypassModeHold?: boolean;
  /** Site moderation mode (default `'strict_anon'`). */
  mode?: ModerationMode;
  /** Night-guard window in Asia/Shanghai `HH:MM-HH:MM` (default `'23:00-07:00'`). */
  nightGuardWindow?: string;
  /** When true, `night_guard` holds only anonymous posts and sensitive blocks instead of all posts. */
  nightGuardOnlyAnonAndSensitive?: boolean;
  /** Own site hostname excluded from external URL detection. */
  ownSiteHostname?: string;
  /** Enabled forbidden word rules or precompiled `AcAutomaton`. */
  forbiddenWords?: readonly ForbiddenWordRule[] | AcAutomaton;
  /** Optional `KvStore` for 5-minute duplicate spam checks. */
  kv?: KvStore | null;
  /** Skip 5-minute duplicate spam check (e.g., admin preview / test endpoint). */
  skipDuplicateCheck?: boolean;
  /** Skip Layer 2 external AI calls (e.g., sync chat path before async Layer 2). */
  skipLayer2?: boolean;
  /** Controls when LLM judge runs if configured: `'auto'` (default), `'always'`, or `'never'`. */
  llmTrigger?: 'auto' | 'always' | 'never';
  /** Optional minimum text length for `'auto'` LLM invocation on real-name content. */
  llmMinAutoChars?: number;
  /** Tencent Cloud TMS/IMS configuration. */
  tencent?: TencentCmsConfig | null;
  /** Alibaba Cloud Content Moderation Enhanced Edition (Green) configuration. */
  aliyun?: AliyunGreenConfig | null;
  /** OpenAI-compatible LLM judge configuration. */
  llm?: LlmJudgeConfig | null;
  /** Current clock override for deterministic `night_guard` testing. */
  now?: Date;
}

export interface ModerationPipelineResult {
  decision: ModerationDecision;
  /** Suggested post status (`'published'` | `'pending'` | `'rejected'`). */
  postStatus: Exclude<PostStatus, 'folded'>;
  sanitizedTitle: string;
  sanitizedContent: string;
  /**
   * Sanitized user-facing category message.
   * GUARANTEED never to leak exact matched forbidden words or internal regex/AI details.
   */
  userMessage: string | null;
  /** Gentle psychological support notice emitted only when `self_harm` risk is detected. */
  careNotice: string | null;
  /** True when admins should be notified immediately via Webhook (e.g., self_harm / doxxing / bullying). */
  shouldAlertAdmin: boolean;
  /** Admin-only structured details for `moderation_logs` and admin review queue. */
  internalDetail: ModerationInternalDetail;
}

const DECISION_PRIORITY: Record<ModerationDecision, number> = {
  pass: 0,
  replace: 1,
  review: 2,
  block: 3,
};

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const WINDOW_RE = /^([01]\d|2[0-3]):([0-5]\d)\s*[-–—~]\s*([01]\d|2[0-3]):([0-5]\d)$/;

const LLM_AUTO_CUE_RE =
  /(?:自杀|轻生|割腕|跳楼|不想活|活不下|告别世界|遗书|开盒|人肉|挂人|造谣|霸凌|欺负|孤立|滚出|去死|全家|住址|宿舍号|曝光)/u;

const TMS_WINDOW_CHARS = 10_000;
const TMS_MAX_CHUNKS = 5;
/** Alibaba Cloud TextModeration caps a single request at 600 characters. */
const ALIYUN_TEXT_WINDOW_CHARS = 600;
const ALIYUN_TEXT_MAX_CHUNKS = 8;
const ALIYUN_IMAGE_CONCURRENCY = 3;
const LLM_WINDOW_CHARS = 4_000;
const LLM_MAX_CHUNKS = 3;
const WINDOW_OVERLAP_CHARS = 200;
const IMS_CONCURRENCY = 3;

const HIGH_RISK_CHAT_RECALL_TAGS: ReadonlySet<ModerationRiskTag> = new Set<ModerationRiskTag>([
  'self_harm',
  'doxxing',
  'privacy',
  'bullying',
  'nsfw',
]);

function hasLlmAutoCue(text: string): boolean {
  if (!text) return false;
  const collapsed = normalizeText(text).replace(/[\s\p{P}\p{S}\p{Z}]+/gu, '');
  return LLM_AUTO_CUE_RE.test(collapsed);
}

/**
 * Splits long text into codepoint-safe overlapping windows so prepending filler
 * cannot hide abusive/illegal text beyond single-request TMS (10k) or LLM (4k) limits.
 */
function sliceOverlappingChunks(
  text: string,
  windowChars: number,
  overlapChars: number,
  maxChunks: number,
): { chunks: string[]; hasUninspectedTail: boolean } {
  if (text.length <= windowChars) {
    return { chunks: [text], hasUninspectedTail: false };
  }

  const chunks: string[] = [];
  const step = Math.max(1, windowChars - overlapChars);
  let cursor = 0;

  while (cursor < text.length && chunks.length < maxChunks) {
    let start = cursor;
    if (start > 0) {
      const code = text.charCodeAt(start);
      // Avoid starting on a low surrogate
      if (code >= 0xdc00 && code <= 0xdfff) start += 1;
    }
    let end = Math.min(text.length, start + windowChars);
    if (end < text.length && end > start) {
      const lastCode = text.charCodeAt(end - 1);
      // Avoid ending on a high surrogate
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
    }
    const piece = text.slice(start, end);
    if (piece.trim()) chunks.push(piece);
    if (end >= text.length) {
      cursor = text.length;
      break;
    }
    cursor = start + step;
  }

  return { chunks, hasUninspectedTail: cursor < text.length };
}

function mergeTmsResult(
  prev: TencentTmsResult | null,
  res: TencentTmsResult,
  keywords: string[],
  riskTags: ModerationRiskTag[],
): TencentTmsResult {
  if (!prev) {
    return { ...res, keywords, riskTags };
  }
  const upgraded = upgradeDecision(prev.decision, res.decision);
  return {
    ...prev,
    failed: Boolean(prev.failed || res.failed),
    decision: upgraded === 'block' ? 'block' : upgraded === 'review' ? 'review' : 'pass',
    label: res.decision !== 'pass' ? (res.label ?? prev.label) : prev.label,
    subLabel: res.decision !== 'pass' ? (res.subLabel ?? prev.subLabel) : prev.subLabel,
    score: Math.max(prev.score, res.score),
    keywords,
    riskTags,
    error: prev.error ?? res.error,
  };
}

async function runChunkedAliyunText(
  config: AliyunGreenConfig,
  text: string,
  userId?: string,
  isChat = false,
): Promise<{ result: AliyunTextResult; hasUninspectedTail: boolean }> {
  const { chunks, hasUninspectedTail } = sliceOverlappingChunks(
    text,
    ALIYUN_TEXT_WINDOW_CHARS,
    WINDOW_OVERLAP_CHARS,
    ALIYUN_TEXT_MAX_CHUNKS,
  );

  let aggregate: AliyunTextResult | null = null;
  const wordSet = new Set<string>();
  const tagSet = new Set<ModerationRiskTag>();
  const resultsByIdx = new Array<AliyunTextResult | undefined>(chunks.length);
  let nextIdx = 0;
  let stopEarly = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (stopEarly) return;
      const idx = nextIdx;
      if (idx >= chunks.length) return;
      nextIdx += 1;

      const res = await moderateTextWithAliyun(config, {
        content: chunks[idx]!,
        userId,
        isChat,
      });
      resultsByIdx[idx] = res;
      if (res.quotaExceeded || (!res.skipped && res.decision === 'block')) {
        stopEarly = true;
        return;
      }
    }
  };

  const concurrency = Math.min(2, chunks.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const res of resultsByIdx) {
    if (!res) continue;
    if (res.skipped) {
      if (res.quotaExceeded) break;
      continue;
    }
    for (const w of res.riskWords) wordSet.add(w);
    for (const tag of res.riskTags) tagSet.add(tag);

    if (!aggregate) {
      aggregate = { ...res, riskWords: [...wordSet], riskTags: [...tagSet] };
    } else {
      const prev: AliyunTextResult = aggregate;
      const upgraded = upgradeDecision(prev.decision, res.decision);
      aggregate = {
        ...prev,
        failed: Boolean(prev.failed || res.failed),
        decision: upgraded === 'block' ? 'block' : upgraded === 'review' ? 'review' : 'pass',
        label: res.decision !== 'pass' ? (res.label ?? prev.label) : prev.label,
        riskLevel: res.decision !== 'pass' ? (res.riskLevel ?? prev.riskLevel) : prev.riskLevel,
        riskTips: res.decision !== 'pass' ? (res.riskTips ?? prev.riskTips) : prev.riskTips,
        score: Math.max(prev.score, res.score),
        riskWords: [...wordSet],
        riskTags: [...tagSet],
        error: prev.error ?? res.error,
      };
    }
    if (aggregate.decision === 'block' || res.quotaExceeded) {
      const uninspected = Boolean(res.quotaExceeded);
      const finalResult =
        uninspected && aggregate.decision === 'pass'
          ? { ...aggregate, decision: 'review' as const }
          : aggregate;
      return { result: finalResult, hasUninspectedTail: uninspected };
    }
  }

  if (!aggregate) {
    return {
      result: {
        skipped: true,
        provider: 'aliyun-green-text',
        decision: 'pass',
        riskWords: [],
        score: 0,
        riskTags: [],
      },
      hasUninspectedTail,
    };
  }

  if (hasUninspectedTail && aggregate.decision === 'pass') {
    return { result: { ...aggregate, decision: 'review' }, hasUninspectedTail: true };
  }
  return { result: aggregate, hasUninspectedTail };
}

async function runChunkedTms(
  config: TencentCmsConfig,
  text: string,
  userId?: string,
): Promise<{ result: TencentTmsResult; hasUninspectedTail: boolean }> {
  const { chunks, hasUninspectedTail } = sliceOverlappingChunks(
    text,
    TMS_WINDOW_CHARS,
    WINDOW_OVERLAP_CHARS,
    TMS_MAX_CHUNKS,
  );
  let aggregate: TencentTmsResult | null = null;
  const keywordSet = new Set<string>();
  const tagSet = new Set<ModerationRiskTag>();
  const resultsByIdx = new Array<TencentTmsResult | undefined>(chunks.length);
  let nextIdx = 0;
  let stopEarly = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (stopEarly) return;
      const idx = nextIdx;
      if (idx >= chunks.length) return;
      nextIdx += 1;

      const res = await moderateTextWithTencent(config, { content: chunks[idx]!, userId });
      resultsByIdx[idx] = res;
      if (!res.skipped && res.decision === 'block') {
        stopEarly = true;
        return;
      }
    }
  };

  const concurrency = Math.min(3, chunks.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const res of resultsByIdx) {
    if (!res || res.skipped) continue;
    for (const kw of res.keywords) keywordSet.add(kw);
    for (const tag of res.riskTags) tagSet.add(tag);

    aggregate = mergeTmsResult(aggregate, res, [...keywordSet], [...tagSet]);
    if (aggregate.decision === 'block') {
      return { result: aggregate, hasUninspectedTail: false };
    }
  }

  if (!aggregate) {
    return {
      result: {
        skipped: true,
        provider: 'tencent-tms',
        decision: 'pass',
        score: 0,
        keywords: [],
        riskTags: [],
      },
      hasUninspectedTail,
    };
  }

  if (hasUninspectedTail && aggregate.decision === 'pass') {
    aggregate = { ...aggregate, decision: 'review' };
  }
  return { result: aggregate, hasUninspectedTail };
}

function mergeLlmResult(
  prev: LlmJudgeResult | null,
  res: LlmJudgeResult,
  tags: LlmJudgeResult['tags'],
): LlmJudgeResult {
  if (!prev) {
    return { ...res, tags };
  }
  const upgraded = upgradeDecision(prev.decision, res.decision);
  return {
    ...prev,
    failed: Boolean(prev.failed || res.failed),
    decision: upgraded === 'block' ? 'block' : upgraded === 'review' ? 'review' : 'pass',
    tags,
    summary: res.decision !== 'pass' && res.summary ? res.summary : prev.summary,
    error: prev.error ?? res.error,
  };
}

async function runChunkedLlm(
  config: LlmJudgeConfig,
  input: { title?: string; content: string; isAnonymous?: boolean; contextHint?: string },
): Promise<{ result: LlmJudgeResult; hasUninspectedTail: boolean }> {
  const combined = [input.title?.trim(), input.content?.trim()].filter(Boolean).join('\n');
  if (combined.length <= LLM_WINDOW_CHARS) {
    const res = await judgeContentWithLlm(config, input);
    return { result: res, hasUninspectedTail: false };
  }

  const { chunks, hasUninspectedTail } = sliceOverlappingChunks(
    combined,
    LLM_WINDOW_CHARS,
    WINDOW_OVERLAP_CHARS,
    LLM_MAX_CHUNKS,
  );
  let aggregate: LlmJudgeResult | null = null;
  const tagSet = new Set<LlmJudgeResult['tags'][number]>();
  const resultsByIdx = new Array<LlmJudgeResult | undefined>(chunks.length);
  let nextIdx = 0;
  let stopEarly = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (stopEarly) return;
      const idx = nextIdx;
      if (idx >= chunks.length) return;
      nextIdx += 1;

      const res = await judgeContentWithLlm(config, {
        content: chunks[idx]!,
        isAnonymous: input.isAnonymous,
        contextHint: input.contextHint,
      });
      resultsByIdx[idx] = res;
      if (!res.skipped && res.decision === 'block') {
        stopEarly = true;
        return;
      }
    }
  };

  const concurrency = Math.min(3, chunks.length);
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const res of resultsByIdx) {
    if (!res || res.skipped) continue;
    for (const tag of res.tags) {
      if (tag !== 'none') tagSet.add(tag);
    }

    const mergedTags: LlmJudgeResult['tags'] = tagSet.size > 0 ? [...tagSet] : ['none'];
    aggregate = mergeLlmResult(aggregate, res, mergedTags);
    if (aggregate.decision === 'block') {
      return { result: aggregate, hasUninspectedTail: false };
    }
  }

  if (!aggregate) {
    return {
      result: {
        skipped: true,
        failed: false,
        decision: 'pass',
        tags: ['none'],
        summary: '',
      },
      hasUninspectedTail,
    };
  }

  if (hasUninspectedTail && aggregate.decision === 'pass') {
    aggregate = {
      ...aggregate,
      decision: 'review',
      summary: aggregate.summary || '超长文本未完全覆盖，已转入人工复核',
    };
  }
  return { result: aggregate, hasUninspectedTail };
}

function upgradeDecision(
  current: ModerationDecision,
  next: ModerationDecision,
): ModerationDecision {
  return DECISION_PRIORITY[next] > DECISION_PRIORITY[current] ? next : current;
}

/**
 * Extracts wall-clock hour/minute in `Asia/Shanghai` (UTC+8) without relying on host ICU locale data.
 */
export function getShanghaiTimeParts(now: Date = new Date()): {
  hour: number;
  minute: number;
  totalMinutes: number;
} {
  const shifted = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

/**
 * Checks whether `now` falls inside an `Asia/Shanghai` `HH:MM-HH:MM` night-guard window.
 * Supports both cross-midnight windows (e.g. `23:00-07:00`) and same-day windows (e.g. `01:00-05:00`).
 */
export function isInNightGuardWindow(
  windowStr: string | null | undefined = DEFAULT_NIGHT_GUARD_WINDOW,
  now: Date = new Date(),
): boolean {
  const raw = String(windowStr || DEFAULT_NIGHT_GUARD_WINDOW).trim();
  const match = WINDOW_RE.exec(raw);
  if (!match) return false;

  const startMin = Number(match[1]) * 60 + Number(match[2]);
  const endMin = Number(match[3]) * 60 + Number(match[4]);
  if (startMin === endMin) return false;

  const { totalMinutes } = getShanghaiTimeParts(now);
  if (startMin < endMin) {
    return totalMinutes >= startMin && totalMinutes < endMin;
  }
  // Cross-midnight window (e.g. 23:00-07:00)
  return totalMinutes >= startMin || totalMinutes < endMin;
}

function addAcCategoryToRiskTags(
  hits: readonly AcMatchHit[],
  tags: Set<ModerationRiskTag>,
): void {
  if (hits.length === 0) return;
  tags.add('forbidden_word');
  for (const h of hits) {
    if (h.category === 'spam') tags.add('spam');
    else if (h.category === 'abuse') tags.add('bullying');
  }
}

function addPatternHitsToRiskTags(
  hits: readonly CampusPatternHit[],
  tags: Set<ModerationRiskTag>,
): void {
  for (const h of hits) {
    if (h.category === 'privacy') tags.add('privacy');
    else if (h.category === 'spam') tags.add('spam');
  }
}

function shouldRunLlmAuto(
  input: ModerationPipelineInput,
  combinedText: string,
  currentDecision: ModerationDecision,
): boolean {
  if (input.isAnonymous) return true;
  if (currentDecision === 'review') return true;
  const hasCloudTextProvider = Boolean(
    (input.tencent?.secretId && input.tencent?.secretKey) ||
      (input.aliyun?.accessKeyId && input.aliyun?.accessKeySecret),
  );
  const minChars =
    typeof input.llmMinAutoChars === 'number' && Number.isFinite(input.llmMinAutoChars)
      ? Math.max(1, Math.floor(input.llmMinAutoChars))
      : hasCloudTextProvider
        ? 80
        : 4;
  if (combinedText.length >= minChars) return true;
  if (hasLlmAutoCue(combinedText)) return true;
  return false;
}

/**
 * Produces a strictly sanitized user-facing message based ONLY on high-level categories.
 * NEVER interpolates matched words, regex extracts, or raw AI outputs.
 */
function buildSanitizedUserMessage(
  decision: ModerationDecision,
  riskTags: readonly ModerationRiskTag[],
  modeTriggered: boolean,
  isDuplicateSpam: boolean,
): string | null {
  if (decision === 'pass' || decision === 'replace') {
    return null;
  }

  const tagSet = new Set<ModerationRiskTag>(riskTags);

  if (decision === 'block') {
    if (tagSet.has('doxxing') || tagSet.has('privacy')) {
      return '内容疑似包含敏感隐私信息，暂无法发布';
    }
    if (tagSet.has('bullying')) {
      return '内容疑似包含不友善或人身攻击信息，暂无法发布';
    }
    if (tagSet.has('spam')) {
      return '内容疑似包含广告或违规引流信息，暂无法发布';
    }
    if (tagSet.has('nsfw')) {
      return '内容包含不当或违规信息，暂无法发布';
    }
    return '内容不符合社区规范，暂无法发布';
  }

  // decision === 'review'
  if (isDuplicateSpam && tagSet.size <= 1) {
    return '检测到短时间内重复相似内容，已转入人工审核队列';
  }

  const hasContentRisk = riskTags.some((t) => t !== 'none');
  if (hasContentRisk) {
    if (tagSet.has('doxxing') || tagSet.has('privacy')) {
      return '内容疑似包含个人隐私或联系方式，已转入人工审核队列';
    }
    if (tagSet.has('spam')) {
      return '内容疑似包含推广或引流信息，已转入人工审核队列';
    }
    return '内容疑似包含不当或敏感信息，已转入人工审核队列';
  }

  if (modeTriggered) {
    return '内容已提交，正在等待管理员审核后展示';
  }

  return '内容已提交，正在等待管理员审核后展示';
}

function buildAdminReasonSummary(detail: {
  acHits: AcMatchHit[];
  patternHits: CampusPatternHit[];
  duplicateSpam: DuplicateSpamResult | null;
  tmsResult: TencentTmsResult | null;
  imsResults: TencentImsResult[];
  aliyunTextResult?: AliyunTextResult | null;
  aliyunImageResults?: AliyunImageResult[];
  llmResult: LlmJudgeResult | null;
  modeTriggered: boolean;
  modeReason: string | null;
}): string | null {
  const parts: string[] = [];

  if (detail.acHits.length > 0) {
    const words = [...new Set(detail.acHits.map((h) => h.word))];
    parts.push(
      `词库命中(${words.slice(0, 5).join('、')}${words.length > 5 ? ' 等' : ''})`,
    );
  }
  if (detail.patternHits.length > 0) {
    const codes = detail.patternHits.map((p) => `${p.code}:${p.maskedSample}`);
    parts.push(`规则命中(${codes.join(', ')})`);
  }
  if (detail.duplicateSpam?.isDuplicate) {
    parts.push(`5分钟重复刷屏(第${detail.duplicateSpam.count}次)`);
  }
  if (detail.tmsResult && !detail.tmsResult.skipped && detail.tmsResult.decision !== 'pass') {
    parts.push(
      `TMS[${detail.tmsResult.decision}]${detail.tmsResult.label ? `:${detail.tmsResult.label}` : ''}`,
    );
  }
  const flaggedIms = detail.imsResults.filter((r) => !r.skipped && r.decision !== 'pass');
  if (flaggedIms.length > 0) {
    parts.push(
      `IMS图片机审[${flaggedIms.map((r) => r.label || r.decision).join(',')}]`,
    );
  }
  if (
    detail.aliyunTextResult &&
    !detail.aliyunTextResult.skipped &&
    detail.aliyunTextResult.decision !== 'pass'
  ) {
    parts.push(
      `阿里云文本[${detail.aliyunTextResult.decision}]${detail.aliyunTextResult.label ? `:${detail.aliyunTextResult.label}` : ''}`,
    );
  }
  const flaggedAliyunImg = (detail.aliyunImageResults ?? []).filter(
    (r) => !r.skipped && r.decision !== 'pass',
  );
  if (flaggedAliyunImg.length > 0) {
    parts.push(
      `阿里云图片机审[${flaggedAliyunImg.map((r) => r.label || r.decision).join(',')}]`,
    );
  }
  if (detail.llmResult && !detail.llmResult.skipped && detail.llmResult.decision !== 'pass') {
    const llmSummary = detail.llmResult.summary || detail.llmResult.tags.join(',');
    parts.push(`LLM[${detail.llmResult.decision}]:${llmSummary}`);
  }
  if (detail.modeTriggered && detail.modeReason) {
    parts.push(`站点审核模式触发(${detail.modeReason})`);
  }

  return parts.length > 0 ? parts.join('；') : null;
}

/**
 * Executes the full four-layer content moderation pipeline.
 */
export async function runModerationPipeline(
  input: ModerationPipelineInput,
): Promise<ModerationPipelineResult> {
  const targetType: ModerationTargetType = input.targetType ?? 'post';
  const mode: ModerationMode = input.mode ?? DEFAULT_MODERATION_MODE;
  const now = input.now ?? new Date();
  const title = String(input.title ?? '');
  const content = String(input.content ?? '');
  const extraText = String(input.extraText ?? '').trim();

  const stages: ModerationStageLog[] = [];
  const riskTagSet = new Set<ModerationRiskTag>();
  let decision: ModerationDecision = 'pass';

  /* -------------------- Layer 1: Local Deterministic (< 3ms) -------------------- */
  const automaton =
    input.forbiddenWords instanceof AcAutomaton
      ? input.forbiddenWords
      : compileForbiddenWords(input.forbiddenWords ?? []);

  const acEval = automaton.evaluate({ title, content }, { collapseNewlines: true });
  const sanitizedTitle = acEval.sanitizedTitle;
  const sanitizedContent = acEval.sanitizedContent;
  const acHits: AcMatchHit[] = [...acEval.hits];

  decision = upgradeDecision(decision, acEval.decision);
  addAcCategoryToRiskTags(acEval.hits, riskTagSet);

  const combinedOrig = [title, content, extraText].filter(Boolean).join('\n');
  const patternHits = detectCampusPatterns(combinedOrig);
  addPatternHitsToRiskTags(patternHits, riskTagSet);
  if (patternHits.length > 0) {
    decision = upgradeDecision(decision, 'review');
  }

  let duplicateSpam: DuplicateSpamResult | null = null;
  if (!input.skipDuplicateCheck && input.kv && input.userId && combinedOrig) {
    duplicateSpam = await checkDuplicateSpam(input.kv, {
      userId: input.userId,
      content: combinedOrig,
      scope: targetType,
    });
    if (duplicateSpam.isDuplicate) {
      riskTagSet.add('spam');
      decision = upgradeDecision(decision, 'review');
    }
  }

  const layer1Tags = [...riskTagSet];
  stages.push({
    stage: 'local_ac',
    decision,
    riskTags: layer1Tags.length > 0 ? layer1Tags : ['none'],
    detail: {
      acHitCount: acHits.length,
      matchedWords: acEval.words,
      patternCodes: patternHits.map((p) => p.code),
      isDuplicateSpam: duplicateSpam?.isDuplicate ?? false,
    },
  });

  /* -------------------- Layer 2: AI Text / Image / LLM Judge -------------------- */
  let tmsResult: TencentTmsResult | null = null;
  const imsResults: TencentImsResult[] = [];
  let aliyunTextResult: AliyunTextResult | null = null;
  const aliyunImageResults: AliyunImageResult[] = [];
  let llmResult: LlmJudgeResult | null = null;

  // Short-circuit AI calls when Layer 1 already blocked (0 external cost)
  if (decision !== 'block' && !input.skipLayer2) {
    const hasTencent = Boolean(input.tencent?.secretId && input.tencent?.secretKey);
    const hasAliyun = Boolean(input.aliyun?.accessKeyId && input.aliyun?.accessKeySecret);
    const hasText = Boolean(combinedOrig.trim());
    const hasImages = Boolean(Array.isArray(input.images) && input.images.length > 0);

    const tmsTask =
      hasTencent && hasText
        ? runChunkedTms(input.tencent!, combinedOrig, input.userId)
        : Promise.resolve(null);

    const imsTask =
      hasTencent && hasImages
        ? (async () => {
            const tencentCfg = input.tencent!;
            const images = input.images!;
            const perCallTimeout = Math.max(500, Math.min(30_000, Math.floor(tencentCfg.timeoutMs ?? 5_000)));
            const deadlineAt = Date.now() + Math.max(8_000, perCallTimeout * 3);
            let nextIdx = 0;
            let blockedEarly = false;
            const collected: TencentImsResult[] = [];

            const worker = async (): Promise<void> => {
              while (true) {
                if (blockedEarly) return;
                const idx = nextIdx;
                if (idx >= images.length) return;
                nextIdx += 1;

                const remainingMs = deadlineAt - Date.now();
                let ims: TencentImsResult;
                if (remainingMs < 500) {
                  ims = {
                    skipped: false,
                    failed: true,
                    provider: 'tencent-ims',
                    decision: tencentCfg.failPolicy ?? 'review',
                    score: 0,
                    ocrTexts: [],
                    ocrHits: [],
                    riskTags: [],
                    error: 'Tencent IMS total deadline budget exceeded',
                  };
                } else {
                  ims = await moderateImageWithTencent(
                    { ...tencentCfg, timeoutMs: Math.min(perCallTimeout, remainingMs) },
                    images[idx],
                  );
                }

                collected.push(ims);
                if (!ims.skipped && ims.decision === 'block') {
                  blockedEarly = true;
                  return;
                }
              }
            };

            const concurrency = Math.min(IMS_CONCURRENCY, images.length);
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
            return collected;
          })()
        : Promise.resolve([] as TencentImsResult[]);

    const aliyunTextTask =
      hasAliyun && hasText
        ? runChunkedAliyunText(
            input.aliyun!,
            combinedOrig,
            input.userId,
            targetType === 'chat',
          )
        : Promise.resolve(null);

    const aliyunImageTask =
      hasAliyun && hasImages
        ? (async () => {
            const aliyunCfg = input.aliyun!;
            const imageInputs: AliyunImageInput[] = input.images!.map((img) => ({
              imageUrl: img.fileUrl,
              imageContentBase64: img.fileUrl
                ? undefined
                : (img.fileContentBase64 ??
                  (img.fileBytes ? Buffer.from(img.fileBytes).toString('base64') : undefined)),
              dataId: img.dataId,
            }));
            const deadlineAt = Date.now() + 10_000;
            let nextIdx = 0;
            let blockedEarly = false;
            const collected: AliyunImageResult[] = [];

            const worker = async (): Promise<void> => {
              while (true) {
                if (blockedEarly) return;
                const idx = nextIdx;
                if (idx >= imageInputs.length) return;
                nextIdx += 1;

                let res: AliyunImageResult;
                const remainingMs = deadlineAt - Date.now();
                if (remainingMs < 500) {
                  res = {
                    skipped: false,
                    failed: true,
                    provider: 'aliyun-green-image',
                    decision: aliyunCfg.failPolicy ?? 'review',
                    score: 0,
                    riskTags: [],
                    error: 'Aliyun image moderation total deadline budget exceeded',
                  };
                } else {
                  res = await moderateImageWithAliyun(
                    { ...aliyunCfg, timeoutMs: Math.min(aliyunCfg.timeoutMs ?? 5_000, remainingMs) },
                    imageInputs[idx],
                  );
                }
                collected.push(res);
                if (res.skipped) {
                  if (res.quotaExceeded) blockedEarly = true;
                  continue;
                }
                if (res.decision === 'block' || res.quotaExceeded) {
                  blockedEarly = true;
                  return;
                }
              }
            };

            const concurrency = Math.min(ALIYUN_IMAGE_CONCURRENCY, imageInputs.length);
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
            return collected;
          })()
        : Promise.resolve([] as AliyunImageResult[]);

    const [tmsSettled, imsSettled, aliyunTextSettled, aliyunImageSettled] =
      await Promise.allSettled([tmsTask, imsTask, aliyunTextTask, aliyunImageTask]);

    // 2A. Tencent Cloud TMS
    if (tmsSettled.status === 'fulfilled' && tmsSettled.value) {
      const tmsRun = tmsSettled.value;
      tmsResult = tmsRun.result;
      if (!tmsResult.skipped) {
        decision = upgradeDecision(decision, tmsResult.decision);
        for (const tag of tmsResult.riskTags) riskTagSet.add(tag);
        stages.push({
          stage: 'tms',
          decision: tmsResult.decision,
          riskTags: tmsResult.riskTags.length > 0 ? tmsResult.riskTags : ['none'],
          detail: {
            label: tmsResult.label ?? null,
            subLabel: tmsResult.subLabel ?? null,
            score: tmsResult.score,
            keywords: tmsResult.keywords,
            failed: tmsResult.failed ?? false,
            error: tmsResult.error ?? null,
            uninspectedTail: tmsRun.hasUninspectedTail,
          },
        });
      }
    } else if (tmsSettled.status === 'rejected') {
      const errMsg = tmsSettled.reason instanceof Error ? tmsSettled.reason.message : String(tmsSettled.reason);
      decision = upgradeDecision(decision, 'review');
      stages.push({
        stage: 'tms',
        decision: 'review',
        riskTags: ['none'],
        detail: { failed: true, error: errMsg },
      });
    }

    // 2B. Tencent Cloud IMS
    if (imsSettled.status === 'fulfilled') {
      for (const ims of imsSettled.value) {
        imsResults.push(ims);
        if (!ims.skipped) {
          decision = upgradeDecision(decision, ims.decision);
          for (const tag of ims.riskTags) riskTagSet.add(tag);

          if (ims.ocrTexts.length > 0) {
            const ocrCombined = ims.ocrTexts.join('\n');
            const ocrAc = automaton.scan(ocrCombined, 'content', { collapseNewlines: true });
            if (ocrAc.hits.length > 0) {
              acHits.push(...ocrAc.hits);
              addAcCategoryToRiskTags(ocrAc.hits, riskTagSet);
              const effectiveOcrDecision: ModerationDecision =
                ocrAc.decision === 'replace' ? 'review' : ocrAc.decision;
              decision = upgradeDecision(decision, effectiveOcrDecision);
            }
            const ocrPatterns = detectCampusPatterns(ocrCombined);
            if (ocrPatterns.length > 0) {
              patternHits.push(...ocrPatterns);
              addPatternHitsToRiskTags(ocrPatterns, riskTagSet);
              decision = upgradeDecision(decision, 'review');
            }
          }

          stages.push({
            stage: 'ims',
            decision: ims.decision,
            riskTags: ims.riskTags.length > 0 ? ims.riskTags : ['none'],
            detail: {
              label: ims.label ?? null,
              score: ims.score,
              ocrCount: ims.ocrTexts.length,
              failed: ims.failed ?? false,
              error: ims.error ?? null,
            },
          });
        }
      }
    } else if (imsSettled.status === 'rejected') {
      const errMsg = imsSettled.reason instanceof Error ? imsSettled.reason.message : String(imsSettled.reason);
      decision = upgradeDecision(decision, 'review');
      stages.push({
        stage: 'ims',
        decision: 'review',
        riskTags: ['none'],
        detail: { failed: true, error: errMsg },
      });
    }

    // 2C. Alibaba Cloud Green TextModeration
    if (aliyunTextSettled.status === 'fulfilled' && aliyunTextSettled.value) {
      const aliyunRun = aliyunTextSettled.value;
      aliyunTextResult = aliyunRun.result;
      if (!aliyunTextResult.skipped) {
        decision = upgradeDecision(decision, aliyunTextResult.decision);
        for (const tag of aliyunTextResult.riskTags) riskTagSet.add(tag);
        stages.push({
          stage: 'aliyun_text',
          decision: aliyunTextResult.decision,
          riskTags: aliyunTextResult.riskTags.length > 0 ? aliyunTextResult.riskTags : ['none'],
          detail: {
            label: aliyunTextResult.label ?? null,
            riskLevel: aliyunTextResult.riskLevel ?? null,
            riskTips: aliyunTextResult.riskTips ?? null,
            riskWords: aliyunTextResult.riskWords,
            failed: aliyunTextResult.failed ?? false,
            error: aliyunTextResult.error ?? null,
            quotaExceeded: aliyunTextResult.quotaExceeded ?? false,
            uninspectedTail: aliyunRun.hasUninspectedTail,
          },
        });
      }
    } else if (aliyunTextSettled.status === 'rejected') {
      const errMsg =
        aliyunTextSettled.reason instanceof Error ? aliyunTextSettled.reason.message : String(aliyunTextSettled.reason);
      decision = upgradeDecision(decision, 'review');
      stages.push({
        stage: 'aliyun_text',
        decision: 'review',
        riskTags: ['none'],
        detail: { failed: true, error: errMsg },
      });
    }

    // 2D. Alibaba Cloud Green ImageModeration
    if (aliyunImageSettled.status === 'fulfilled') {
      for (const res of aliyunImageSettled.value) {
        aliyunImageResults.push(res);
        if (res.skipped) continue;
        decision = upgradeDecision(decision, res.decision);
        for (const tag of res.riskTags) riskTagSet.add(tag);
        stages.push({
          stage: 'aliyun_image',
          decision: res.decision,
          riskTags: res.riskTags.length > 0 ? res.riskTags : ['none'],
          detail: {
            label: res.label ?? null,
            score: res.score,
            failed: res.failed ?? false,
            error: res.error ?? null,
            quotaExceeded: res.quotaExceeded ?? false,
          },
        });
      }
    } else if (aliyunImageSettled.status === 'rejected') {
      const errMsg =
        aliyunImageSettled.reason instanceof Error
          ? aliyunImageSettled.reason.message
          : String(aliyunImageSettled.reason);
      decision = upgradeDecision(decision, 'review');
      stages.push({
        stage: 'aliyun_image',
        decision: 'review',
        riskTags: ['none'],
        detail: { failed: true, error: errMsg },
      });
    }

    // 2E. Lightweight LLM semantic judge (uses original unmasked text with overlapping windowing)
    const llmTrigger = input.llmTrigger ?? 'auto';
    const llmConfigured = Boolean(input.llm?.apiUrl && input.llm?.apiKey);
    const shouldInvokeLlm =
      decision !== 'block' &&
      llmConfigured &&
      combinedOrig.trim().length > 0 &&
      (llmTrigger === 'always' ||
        (llmTrigger === 'auto' && shouldRunLlmAuto(input, combinedOrig, decision)));

    if (shouldInvokeLlm) {
      const llmContent = extraText ? [content, extraText].filter(Boolean).join('\n') : content;
      const llmRun = await runChunkedLlm(input.llm!, {
        title,
        content: llmContent,
        isAnonymous: input.isAnonymous,
        contextHint: targetType,
      });
      llmResult = llmRun.result;
      if (!llmResult.skipped) {
        decision = upgradeDecision(decision, llmResult.decision);
        for (const tag of llmResult.tags) {
          if (tag !== 'none') riskTagSet.add(tag);
        }
        stages.push({
          stage: 'llm',
          decision: llmResult.decision,
          riskTags: llmResult.tags,
          detail: {
            summary: llmResult.summary,
            failed: llmResult.failed,
            error: llmResult.error ?? null,
            uninspectedTail: llmRun.hasUninspectedTail,
          },
        });
      }
    }
  }

  /* -------------------- Layer 3: Dynamic 4-Mode Site Policy -------------------- */
  let modeTriggered = false;
  let modeReason: string | null = null;
  const applyMode =
    decision !== 'block' && !input.bypassModeHold && targetType !== 'chat';

  if (applyMode) {
    if (mode === 'lockdown') {
      modeTriggered = true;
      modeReason = 'lockdown';
    } else if (mode === 'night_guard') {
      const inWindow = isInNightGuardWindow(
        input.nightGuardWindow ?? DEFAULT_NIGHT_GUARD_WINDOW,
        now,
      );
      if (inWindow) {
        if (!input.nightGuardOnlyAnonAndSensitive || input.isAnonymous || input.isSensitiveBlock) {
          modeTriggered = true;
          modeReason = 'night_guard_window';
        }
      }
    } else if (mode === 'strict_anon') {
      const reasons: string[] = [];
      if (input.isAnonymous) reasons.push('anonymous');
      if (
        typeof input.userPostCount === 'number' &&
        input.userPostCount < STRICT_ANON_NEW_USER_POST_THRESHOLD
      ) {
        reasons.push('new_user');
      }
      if (input.hasImages || (input.images && input.images.length > 0)) {
        reasons.push('has_images');
      }
      if (hasExternalLinks(combinedOrig, input.ownSiteHostname)) {
        reasons.push('external_links');
      }
      if (reasons.length > 0) {
        modeTriggered = true;
        modeReason = `strict_anon:${reasons.join(',')}`;
      }
    }

    if (modeTriggered) {
      decision = upgradeDecision(decision, 'review');
    }
  }

  const riskTags: ModerationRiskTag[] =
    riskTagSet.size > 0 ? [...riskTagSet] : ['none'];
  const postStatus: Exclude<PostStatus, 'folded'> =
    decision === 'block' ? 'rejected' : decision === 'review' ? 'pending' : 'published';

  const hasSelfHarm = riskTagSet.has('self_harm');
  const shouldAlertAdmin =
    hasSelfHarm ||
    riskTagSet.has('doxxing') ||
    riskTagSet.has('bullying') ||
    (decision === 'block' &&
      (riskTagSet.has('privacy') || riskTagSet.has('nsfw') || riskTagSet.has('forbidden_word')));

  const userMessage = buildSanitizedUserMessage(
    decision,
    riskTags,
    modeTriggered,
    duplicateSpam?.isDuplicate ?? false,
  );

  const reasonSummary = buildAdminReasonSummary({
    acHits,
    patternHits,
    duplicateSpam,
    tmsResult,
    imsResults,
    aliyunTextResult,
    aliyunImageResults,
    llmResult,
    modeTriggered,
    modeReason,
  });

  const matchedWords = [...new Set(acHits.map((h) => h.word))];

  return {
    decision,
    postStatus,
    sanitizedTitle,
    sanitizedContent,
    userMessage,
    careNotice: hasSelfHarm ? SELF_HARM_CARE_NOTICE : null,
    shouldAlertAdmin,
    internalDetail: {
      stages,
      acHits,
      matchedWords,
      patternHits,
      duplicateSpam,
      tmsResult,
      imsResults,
      aliyunTextResult,
      aliyunImageResults,
      llmResult,
      riskTags,
      appliedMode: mode,
      modeTriggered,
      modeReason,
      reasonSummary,
    },
  };
}

/* ==========================================================================
   Layer 4 & Async Chat Helpers + Injectable ModerationService Factory
   ========================================================================== */

export interface ReportThresholdEvaluation {
  shouldAutoFold: boolean;
  targetStatus: 'folded' | null;
  threshold: number;
}

/**
 * Layer 4 community auto-fold check: folds content when distinct real-name non-banned
 * reporters reach `threshold` (default 3).
 */
export function evaluateReportThreshold(
  distinctReporterCount: number,
  threshold: number = REPORT_AUTO_FOLD_THRESHOLD,
): ReportThresholdEvaluation {
  const safeThreshold = Math.max(1, Math.floor(threshold));
  const shouldAutoFold = distinctReporterCount >= safeThreshold;
  return {
    shouldAutoFold,
    targetStatus: shouldAutoFold ? 'folded' : null,
    threshold: safeThreshold,
  };
}

export function buildReportAutofoldWebhookEvent(params: {
  targetType: string;
  targetId: string;
  reportCount: number;
  reasons?: string[];
  adminUrl?: string;
}): AdminWebhookEvent {
  return {
    type: 'report_autofold',
    severity: 'high',
    title: '内容触发社区多人举报自动折叠',
    summary: `目标 ${params.targetType} (#${params.targetId}) 已收到 ${params.reportCount} 位不同用户举报，系统已自动折叠转待审，请尽快核查。`,
    targetType: params.targetType,
    targetId: params.targetId,
    reportCount: params.reportCount,
    tags: params.reasons && params.reasons.length > 0 ? params.reasons : ['community_report'],
    adminUrl: params.adminUrl,
  };
}

export function buildHighRiskModerationWebhookEvent(params: {
  result: ModerationPipelineResult;
  targetType: string;
  targetId?: string;
  adminUrl?: string;
}): AdminWebhookEvent {
  const tags = params.result.internalDetail.riskTags.filter((t) => t !== 'none');
  const isSelfHarm = tags.includes('self_harm');
  return {
    type: isSelfHarm ? 'self_harm_alert' : 'high_risk_content',
    severity: isSelfHarm ? 'critical' : 'high',
    title: isSelfHarm ? '【高危关怀】检测到疑似自伤倾诉内容' : '检测到高风险待处理内容',
    summary:
      params.result.internalDetail.reasonSummary ??
      `四层审查触发 ${params.result.decision} 决策，请管理员尽快复核。`,
    targetType: params.targetType,
    targetId: params.targetId,
    tags: tags.length > 0 ? tags : [params.result.decision],
    adminUrl: params.adminUrl,
  };
}

export interface AsyncChatModerationResult {
  shouldRecall: boolean;
  shouldAlertAdmin: boolean;
  decision: ModerationDecision;
  riskTags: ModerationRiskTag[];
  tmsResult: TencentTmsResult | null;
  aliyunTextResult: AliyunTextResult | null;
  llmResult: LlmJudgeResult | null;
}

/**
 * Asynchronous Layer 2 moderation for chatroom messages (runs after sync Layer 1
 * so real-time chat stays low-latency while high-risk messages are auto-recalled).
 */
export async function runAsyncChatLayer2Moderation(params: {
  content: string;
  userId?: string;
  tencent?: TencentCmsConfig | null;
  aliyun?: AliyunGreenConfig | null;
  llm?: LlmJudgeConfig | null;
}): Promise<AsyncChatModerationResult> {
  const text = String(params.content ?? '').trim();
  if (!text) {
    return {
      shouldRecall: false,
      shouldAlertAdmin: false,
      decision: 'pass',
      riskTags: ['none'],
      tmsResult: null,
      aliyunTextResult: null,
      llmResult: null,
    };
  }

  let decision: ModerationDecision = 'pass';
  const tagSet = new Set<ModerationRiskTag>();

  let tmsResult: TencentTmsResult | null = null;
  if (params.tencent?.secretId && params.tencent?.secretKey) {
    const tmsRun = await runChunkedTms(params.tencent, text, params.userId);
    tmsResult = tmsRun.result;
    if (!tmsResult.skipped) {
      decision = upgradeDecision(decision, tmsResult.decision);
      for (const tag of tmsResult.riskTags) tagSet.add(tag);
    }
  }

  let aliyunTextResult: AliyunTextResult | null = null;
  if (
    decision !== 'block' &&
    params.aliyun?.accessKeyId &&
    params.aliyun?.accessKeySecret
  ) {
    const aliyunRun = await runChunkedAliyunText(params.aliyun, text, params.userId, true);
    aliyunTextResult = aliyunRun.result;
    if (!aliyunTextResult.skipped) {
      decision = upgradeDecision(decision, aliyunTextResult.decision);
      for (const tag of aliyunTextResult.riskTags) tagSet.add(tag);
    }
  }

  const hasCloudTextProvider = Boolean(
    (params.tencent?.secretId && params.tencent?.secretKey) ||
      (params.aliyun?.accessKeyId && params.aliyun?.accessKeySecret),
  );
  let llmResult: LlmJudgeResult | null = null;
  if (
    decision !== 'block' &&
    params.llm?.apiUrl &&
    params.llm?.apiKey &&
    (decision === 'review' ||
      text.length >= (hasCloudTextProvider ? 60 : 4) ||
      hasLlmAutoCue(text))
  ) {
    const llmRun = await runChunkedLlm(params.llm, {
      content: text,
      contextHint: 'chat',
    });
    llmResult = llmRun.result;
    if (!llmResult.skipped) {
      decision = upgradeDecision(decision, llmResult.decision);
      for (const tag of llmResult.tags) {
        if (tag !== 'none') tagSet.add(tag);
      }
    }
  }

  const riskTags: ModerationRiskTag[] = tagSet.size > 0 ? [...tagSet] : ['none'];
  const hasHighRiskRecallTag = riskTags.some((t) => HIGH_RISK_CHAT_RECALL_TAGS.has(t));
  const shouldRecall =
    decision === 'block' || (decision === 'review' && hasHighRiskRecallTag);
  const shouldAlertAdmin =
    tagSet.has('self_harm') || tagSet.has('doxxing') || tagSet.has('privacy');

  return {
    shouldRecall,
    shouldAlertAdmin,
    decision,
    riskTags,
    tmsResult,
    aliyunTextResult,
    llmResult,
  };
}

export interface ModerationServiceConfig {
  kv?: KvStore | null;
  tencent?: TencentCmsConfig | null;
  aliyun?: AliyunGreenConfig | null;
  llm?: LlmJudgeConfig | null;
  adminWebhookUrl?: string | null;
  ownSiteHostname?: string;
  webhookOptions?: SendAdminWebhookOptions;
}

export interface ModerationService {
  moderateContent(
    input: Omit<ModerationPipelineInput, 'kv' | 'tencent' | 'aliyun' | 'llm' | 'ownSiteHostname'> & {
      kv?: KvStore | null;
      tencent?: TencentCmsConfig | null;
      aliyun?: AliyunGreenConfig | null;
      llm?: LlmJudgeConfig | null;
      ownSiteHostname?: string;
    },
  ): Promise<ModerationPipelineResult>;
  moderateImage(
    input: TencentImsInput & {
      forbiddenWords?: readonly ForbiddenWordRule[] | AcAutomaton;
    },
  ): Promise<{
    decision: ModerationDecision;
    ims: TencentImsResult;
    aliyun: AliyunImageResult | null;
    ocrAcHits: AcMatchHit[];
    ocrPatternHits: CampusPatternHit[];
    riskTags: ModerationRiskTag[];
    userMessage: string | null;
  }>;
  moderateChatAsync(params: {
    content: string;
    userId?: string;
  }): Promise<AsyncChatModerationResult>;
  notifyHighRisk(params: {
    result: ModerationPipelineResult;
    targetType: string;
    targetId?: string;
    adminUrl?: string;
  }): Promise<SendAdminWebhookResult>;
  notifyChatHighRisk(params: {
    result: AsyncChatModerationResult;
    messageId: string;
    roomId: string;
    adminUrl?: string;
  }): Promise<SendAdminWebhookResult>;
  notifyReportAutofold(params: {
    targetType: string;
    targetId: string;
    reportCount: number;
    reasons?: string[];
    adminUrl?: string;
  }): Promise<SendAdminWebhookResult>;
}

/**
 * Creates a reusable, dependency-injectable `ModerationService` for `server/app.ts` and tests.
 */
export function createModerationService(config: ModerationServiceConfig = {}): ModerationService {
  return {
    async moderateContent(input) {
      return runModerationPipeline({
        ...input,
        kv: input.kv !== undefined ? input.kv : config.kv,
        tencent: input.tencent !== undefined ? input.tencent : config.tencent,
        aliyun: input.aliyun !== undefined ? input.aliyun : config.aliyun,
        llm: input.llm !== undefined ? input.llm : config.llm,
        ownSiteHostname: input.ownSiteHostname ?? config.ownSiteHostname,
      });
    },

    async moderateImage(input) {
      const ims = await moderateImageWithTencent(config.tencent, input);
      let decision: ModerationDecision = ims.decision;
      const tagSet = new Set<ModerationRiskTag>(ims.riskTags);
      let ocrAcHits: AcMatchHit[] = [];
      let ocrPatternHits: CampusPatternHit[] = [];

      // Alibaba Cloud Green fallback: run when Tencent IMS was skipped or failed.
      let aliyun: AliyunImageResult | null = null;
      if ((ims.skipped || ims.failed) && config.aliyun?.accessKeyId && config.aliyun?.accessKeySecret) {
        const imageContentBase64 = input.fileUrl
          ? undefined
          : (input.fileContentBase64 ??
            (input.fileBytes ? Buffer.from(input.fileBytes).toString('base64') : undefined));
        aliyun = await moderateImageWithAliyun(config.aliyun, {
          imageUrl: input.fileUrl,
          imageContentBase64,
          dataId: input.dataId,
        });
        if (!aliyun.skipped) {
          if (ims.failed && !aliyun.failed) {
            decision = aliyun.decision;
          } else {
            decision = upgradeDecision(decision, aliyun.decision);
          }
          for (const tag of aliyun.riskTags) tagSet.add(tag);
        }
      }

      if (ims.ocrTexts.length > 0) {
        const ocrCombined = ims.ocrTexts.join('\n');
        if (input.forbiddenWords) {
          const automaton =
            input.forbiddenWords instanceof AcAutomaton
              ? input.forbiddenWords
              : compileForbiddenWords(input.forbiddenWords);
          const scan = automaton.scan(ocrCombined, 'content', { collapseNewlines: true });
          ocrAcHits = scan.hits;
          addAcCategoryToRiskTags(scan.hits, tagSet);
          // Text inside raster images cannot be masked with '***', so upgrade 'replace' -> 'review'
          const effectiveOcrDecision: ModerationDecision =
            scan.decision === 'replace' ? 'review' : scan.decision;
          decision = upgradeDecision(decision, effectiveOcrDecision);
        }
        ocrPatternHits = detectCampusPatterns(ocrCombined);
        if (ocrPatternHits.length > 0) {
          addPatternHitsToRiskTags(ocrPatternHits, tagSet);
          decision = upgradeDecision(decision, 'review');
        }
      }

      const riskTags: ModerationRiskTag[] = tagSet.size > 0 ? [...tagSet] : ['none'];
      const userMessage = buildSanitizedUserMessage(decision, riskTags, false, false);
      return {
        decision,
        ims,
        aliyun,
        ocrAcHits,
        ocrPatternHits,
        riskTags,
        userMessage,
      };
    },

    async moderateChatAsync(params) {
      return runAsyncChatLayer2Moderation({
        ...params,
        tencent: config.tencent,
        aliyun: config.aliyun,
        llm: config.llm,
      });
    },

    async notifyHighRisk(params) {
      if (!params.result.shouldAlertAdmin) {
        return { ok: false, skipped: true };
      }
      const event = buildHighRiskModerationWebhookEvent(params);
      const isSelfHarm = params.result.internalDetail.riskTags.includes('self_harm');
      const webhookOpts: SendAdminWebhookOptions = {
        ...config.webhookOptions,
        kv: config.webhookOptions?.kv !== undefined ? config.webhookOptions.kv : config.kv,
        cooldownSeconds: isSelfHarm
          ? 0
          : (config.webhookOptions?.cooldownSeconds ?? 60),
      };
      return sendAdminWebhook(config.adminWebhookUrl, event, webhookOpts);
    },

    async notifyChatHighRisk(params) {
      if (!params.result.shouldAlertAdmin) {
        return { ok: false, skipped: true };
      }
      const tags = params.result.riskTags.filter((t) => t !== 'none');
      const isSelfHarm = tags.includes('self_harm');
      const event: AdminWebhookEvent = {
        type: isSelfHarm ? 'self_harm_alert' : 'high_risk_content',
        severity: isSelfHarm ? 'critical' : 'high',
        title: isSelfHarm ? '【高危关怀】聊天室检测到疑似自伤倾诉内容' : '聊天室检测到高风险内容',
        summary:
          params.result.llmResult?.summary ||
          `聊天室(${params.roomId})异步复核触发 ${params.result.decision}，请管理员尽快核查。`,
        targetType: 'chat_message',
        targetId: params.messageId,
        tags: tags.length > 0 ? tags : [params.result.decision],
        adminUrl: params.adminUrl,
      };
      const webhookOpts: SendAdminWebhookOptions = {
        ...config.webhookOptions,
        kv: config.webhookOptions?.kv !== undefined ? config.webhookOptions.kv : config.kv,
        cooldownSeconds: isSelfHarm ? 0 : (config.webhookOptions?.cooldownSeconds ?? 60),
      };
      return sendAdminWebhook(config.adminWebhookUrl, event, webhookOpts);
    },

    async notifyReportAutofold(params) {
      const event = buildReportAutofoldWebhookEvent(params);
      return sendAdminWebhook(config.adminWebhookUrl, event, config.webhookOptions);
    },
  };
}
