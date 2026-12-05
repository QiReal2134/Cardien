/**
 * Four-Layer Content Moderation Pipeline & Site Policy Orchestrator (Rippling v2.0)
 *
 * Orchestrates:
 * - Layer 1: Local deterministic defense (< 3ms): Aho-Corasick forbidden words,
 *   campus privacy/spam regexes (CN mobile, checksum-validated 18-digit ID card, vx/QQ/spam),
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
  type AcMatchHit,
  type CampusPatternHit,
  type DuplicateSpamResult,
  type ForbiddenWordRule,
} from './ac-filter.js';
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
  '如果你正在经历难过或困扰的时刻，请记得你并不孤单。可以随时联系学校心理辅导室、信任的老师或家人，或拨打全国心理援助热线 12356 / 希望24热线 400-161-9995 寻求温柔的支持。';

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
  userId?: string;
  isAnonymous?: boolean;
  /** Author's existing published post count (used by `strict_anon` first-3-posts rule). */
  userPostCount?: number;
  /** Whether the post includes uploaded images. */
  hasImages?: boolean;
  /** Optional images to submit to Tencent IMS during Layer 2. */
  images?: TencentImsInput[];
  /** Whether the target block is a high-sensitivity block (e.g. confession/anonymous). */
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
  /** Tencent Cloud TMS/IMS configuration. */
  tencent?: TencentCmsConfig | null;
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
  if (combinedText.length >= 80) return true;
  if (LLM_AUTO_CUE_RE.test(combinedText)) return true;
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

  const stages: ModerationStageLog[] = [];
  const riskTagSet = new Set<ModerationRiskTag>();
  let decision: ModerationDecision = 'pass';

  /* -------------------- Layer 1: Local Deterministic (< 3ms) -------------------- */
  const automaton =
    input.forbiddenWords instanceof AcAutomaton
      ? input.forbiddenWords
      : compileForbiddenWords(input.forbiddenWords ?? []);

  const acEval = automaton.evaluate({ title, content });
  const sanitizedTitle = acEval.sanitizedTitle;
  const sanitizedContent = acEval.sanitizedContent;
  const acHits: AcMatchHit[] = [...acEval.hits];

  decision = upgradeDecision(decision, acEval.decision);
  addAcCategoryToRiskTags(acEval.hits, riskTagSet);

  const combinedOrig = [title, content].filter(Boolean).join('\n');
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
  let llmResult: LlmJudgeResult | null = null;

  const combinedSanitized = [sanitizedTitle, sanitizedContent].filter(Boolean).join('\n');

  // Short-circuit AI calls when Layer 1 already blocked (0 external cost)
  if (decision !== 'block' && !input.skipLayer2) {
    // 2A. Tencent Cloud TMS (text)
    if (input.tencent?.secretId && input.tencent?.secretKey && combinedSanitized.trim()) {
      tmsResult = await moderateTextWithTencent(input.tencent, {
        content: combinedSanitized,
        userId: input.userId,
      });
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
          },
        });
      }
    }

    // 2B. Tencent Cloud IMS (images + OCR fed back through AC filter)
    if (
      decision !== 'block' &&
      input.tencent?.secretId &&
      input.tencent?.secretKey &&
      Array.isArray(input.images) &&
      input.images.length > 0
    ) {
      for (const imgInput of input.images) {
        const ims = await moderateImageWithTencent(input.tencent, imgInput);
        imsResults.push(ims);
        if (!ims.skipped) {
          decision = upgradeDecision(decision, ims.decision);
          for (const tag of ims.riskTags) riskTagSet.add(tag);

          // Feed OCR text back into local AC + campus regex detectors
          if (ims.ocrTexts.length > 0) {
            const ocrCombined = ims.ocrTexts.join('\n');
            const ocrAc = automaton.scan(ocrCombined, 'content');
            if (ocrAc.hits.length > 0) {
              acHits.push(...ocrAc.hits);
              addAcCategoryToRiskTags(ocrAc.hits, riskTagSet);
              decision = upgradeDecision(decision, ocrAc.decision);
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
          if (decision === 'block') break;
        }
      }
    }

    // 2C. Lightweight LLM semantic judge (bullying / doxxing / self_harm / spam / nsfw)
    const llmTrigger = input.llmTrigger ?? 'auto';
    const llmConfigured = Boolean(input.llm?.apiUrl && input.llm?.apiKey);
    const shouldInvokeLlm =
      decision !== 'block' &&
      llmConfigured &&
      combinedSanitized.trim().length > 0 &&
      (llmTrigger === 'always' ||
        (llmTrigger === 'auto' && shouldRunLlmAuto(input, combinedSanitized, decision)));

    if (shouldInvokeLlm) {
      llmResult = await judgeContentWithLlm(input.llm, {
        title: sanitizedTitle,
        content: sanitizedContent,
        isAnonymous: input.isAnonymous,
        contextHint: targetType,
      });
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
    (decision === 'block' && (riskTagSet.has('nsfw') || riskTagSet.has('forbidden_word')));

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
  decision: ModerationDecision;
  riskTags: ModerationRiskTag[];
  tmsResult: TencentTmsResult | null;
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
  llm?: LlmJudgeConfig | null;
}): Promise<AsyncChatModerationResult> {
  const text = String(params.content ?? '').trim();
  if (!text) {
    return {
      shouldRecall: false,
      decision: 'pass',
      riskTags: ['none'],
      tmsResult: null,
      llmResult: null,
    };
  }

  let decision: ModerationDecision = 'pass';
  const tagSet = new Set<ModerationRiskTag>();

  let tmsResult: TencentTmsResult | null = null;
  if (params.tencent?.secretId && params.tencent?.secretKey) {
    tmsResult = await moderateTextWithTencent(params.tencent, {
      content: text,
      userId: params.userId,
    });
    if (!tmsResult.skipped) {
      decision = upgradeDecision(decision, tmsResult.decision);
      for (const tag of tmsResult.riskTags) tagSet.add(tag);
    }
  }

  let llmResult: LlmJudgeResult | null = null;
  if (
    decision !== 'block' &&
    params.llm?.apiUrl &&
    params.llm?.apiKey &&
    (decision === 'review' || text.length >= 60 || LLM_AUTO_CUE_RE.test(text))
  ) {
    llmResult = await judgeContentWithLlm(params.llm, {
      content: text,
      contextHint: 'chat',
    });
    if (!llmResult.skipped) {
      decision = upgradeDecision(decision, llmResult.decision);
      for (const tag of llmResult.tags) {
        if (tag !== 'none') tagSet.add(tag);
      }
    }
  }

  const riskTags: ModerationRiskTag[] = tagSet.size > 0 ? [...tagSet] : ['none'];
  return {
    shouldRecall: decision === 'block',
    decision,
    riskTags,
    tmsResult,
    llmResult,
  };
}

export interface ModerationServiceConfig {
  kv?: KvStore | null;
  tencent?: TencentCmsConfig | null;
  llm?: LlmJudgeConfig | null;
  adminWebhookUrl?: string | null;
  ownSiteHostname?: string;
  webhookOptions?: SendAdminWebhookOptions;
}

export interface ModerationService {
  moderateContent(
    input: Omit<ModerationPipelineInput, 'kv' | 'tencent' | 'llm' | 'ownSiteHostname'> & {
      kv?: KvStore | null;
      tencent?: TencentCmsConfig | null;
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

      if (ims.ocrTexts.length > 0) {
        const ocrCombined = ims.ocrTexts.join('\n');
        if (input.forbiddenWords) {
          const automaton =
            input.forbiddenWords instanceof AcAutomaton
              ? input.forbiddenWords
              : compileForbiddenWords(input.forbiddenWords);
          const scan = automaton.scan(ocrCombined, 'content');
          ocrAcHits = scan.hits;
          addAcCategoryToRiskTags(scan.hits, tagSet);
          decision = upgradeDecision(decision, scan.decision);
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
        llm: config.llm,
      });
    },

    async notifyHighRisk(params) {
      if (!params.result.shouldAlertAdmin) {
        return { ok: false, skipped: true };
      }
      const event = buildHighRiskModerationWebhookEvent(params);
      return sendAdminWebhook(config.adminWebhookUrl, event, config.webhookOptions);
    },

    async notifyReportAutofold(params) {
      const event = buildReportAutofoldWebhookEvent(params);
      return sendAdminWebhook(config.adminWebhookUrl, event, config.webhookOptions);
    },
  };
}
