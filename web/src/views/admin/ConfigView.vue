<script setup lang="ts">
import { confirmAction } from '@web/composables/useConfirm';
import { useUnsavedChanges } from '@web/composables/useUnsavedChanges';
import { computed, onMounted, ref, toRaw } from 'vue';
import {
  DEFAULT_NIGHT_GUARD_WINDOW,
  DEFAULT_SITE_CONFIG,
  FEEDBACK_CATEGORIES,
  MAX_CREDIT_DESCRIPTION_LENGTH,
  MAX_CREDIT_ENTRIES,
  MAX_CREDIT_NAME_LENGTH,
  REPORT_REASON_CODES,
  type CreditEntry,
  type FeedbackCategory,
  type LoginWallMode,
  type ModerationMode,
  type PosterSlide,
  type ReportReasonCode,
  type SiteConfig,
} from '@shared/constants';
import { api, ApiError, uploadFileToPresignedUrl } from '@web/api/client';
import { compressImageForUpload } from '@web/utils/image-compress';
import { useSiteStore } from '@web/stores/site';

const MAX_POSTER_SLIDES = 10;

const site = useSiteStore();

function cloneConfig(cfg: SiteConfig): SiteConfig {
  return {
    ...cfg,
    recommendWeights: { ...cfg.recommendWeights },
    recommendTypeBonus: { ...cfg.recommendTypeBonus },
    posterSlides: (cfg.posterSlides || []).map((s) => ({ ...s })),
    reportReasonLabels: { ...cfg.reportReasonLabels },
    feedbackCategoryLabels: { ...cfg.feedbackCategoryLabels },
    credits: (cfg.credits || []).map((c) => ({ ...c })),
  };
}

const form = ref<SiteConfig>(cloneConfig(DEFAULT_SITE_CONFIG));

const loading = ref(false);
const saving = ref(false);

const LOGIN_WALL_OPTIONS: Array<{ value: LoginWallMode; label: string }> = [
  { value: 'none', label: '开放浏览' },
  { value: 'soft', label: '软登录墙' },
  { value: 'hard', label: '硬登录墙' },
];

const MODERATION_OPTIONS: Array<{ value: ModerationMode; label: string }> = [
  { value: 'normal', label: '常规' },
  { value: 'strict_anon', label: '严格匿名' },
  { value: 'night_guard', label: '夜间托管' },
  { value: 'lockdown', label: '全站先审' },
];

function isSafePosterUrl(raw: string): boolean {
  if (raw.startsWith('/')) {
    return !raw.startsWith('//');
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function hydrateFormConfig(cfg: Partial<SiteConfig>): SiteConfig {
  return cloneConfig({
    ...DEFAULT_SITE_CONFIG,
    ...cfg,
    recommendWeights: {
      ...DEFAULT_SITE_CONFIG.recommendWeights,
      ...(cfg.recommendWeights || {}),
    },
    recommendTypeBonus: {
      ...DEFAULT_SITE_CONFIG.recommendTypeBonus,
      ...(cfg.recommendTypeBonus || {}),
    },
    posterSlides: Array.isArray(cfg.posterSlides)
      ? cfg.posterSlides.map((s) => ({ url: String(s?.url || ''), link: String(s?.link || '') }))
      : DEFAULT_SITE_CONFIG.posterSlides.map((s) => ({ ...s })),
    reportReasonLabels: {
      ...DEFAULT_SITE_CONFIG.reportReasonLabels,
      ...(cfg.reportReasonLabels || {}),
    },
    feedbackCategoryLabels: {
      ...DEFAULT_SITE_CONFIG.feedbackCategoryLabels,
      ...(cfg.feedbackCategoryLabels || {}),
    },
    credits: Array.isArray(cfg.credits)
      ? cfg.credits.map((c) => ({
          name: String(c?.name || ''),
          description: String(c?.description || ''),
          avatarUrl: String(c?.avatarUrl || ''),
        }))
      : [],
  });
}

let nextSlideUid = 1;
const slideUidMap = new WeakMap<PosterSlide, number>();
function getSlideKey(slide: PosterSlide): number {
  const raw = toRaw(slide);
  let uid = slideUidMap.get(raw);
  if (uid === undefined) {
    uid = nextSlideUid++;
    slideUidMap.set(raw, uid);
  }
  return uid;
}

function addPosterSlide() {
  if (form.value.posterSlides.length >= MAX_POSTER_SLIDES) return;
  form.value.posterSlides.push({ url: '', link: '' });
}

function removePosterSlide(idx: number) {
  form.value.posterSlides.splice(idx, 1);
}

/* ---------- 鸣谢名单 ---------- */

let nextCreditUid = 1;
const creditUidMap = new WeakMap<CreditEntry, number>();
function getCreditKey(entry: CreditEntry): number {
  const raw = toRaw(entry);
  let uid = creditUidMap.get(raw);
  if (uid === undefined) {
    uid = nextCreditUid++;
    creditUidMap.set(raw, uid);
  }
  return uid;
}

function addCredit() {
  if (form.value.credits.length >= MAX_CREDIT_ENTRIES) return;
  form.value.credits.push({ name: '', description: '', avatarUrl: '' });
}

function removeCredit(idx: number) {
  form.value.credits.splice(idx, 1);
}

const creditUploading = ref<Set<number>>(new Set());
const slideUploading = ref<Map<number, number>>(new Map());

async function uploadPublicImage(
  file: File,
  opts: {
    targetMaxBytes: number;
    maxDimension: number;
    purpose?: 'post' | 'poster';
    onProgress?: (percent: number) => void;
  }
): Promise<string> {
  const compressed = await compressImageForUpload(file, {
    targetMaxBytes: opts.targetMaxBytes,
    maxDimension: opts.maxDimension,
    createPreviewUrl: false,
    onProgress: (p) => opts.onProgress?.(Math.round(p.percent * 0.35)),
  });
  const presign = await api.presignUpload({
    sha256: compressed.sha256,
    sizeBytes: compressed.sizeBytes,
    mimeType: compressed.mimeType,
    visibility: 'public',
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
    filename: `${compressed.sha256.slice(0, 12)}.${compressed.extension}`,
  });

  if (!presign.deduplicated) {
    if (!presign.uploadUrl) throw new Error('服务端未返回上传地址');
    await uploadFileToPresignedUrl(
      presign.uploadUrl,
      compressed.blob,
      compressed.mimeType,
      (pct) => opts.onProgress?.(40 + Math.round(pct * 0.45)),
      presign.requiredHeaders
    );
    opts.onProgress?.(90);
    const done = await api.completeUpload({ mediaId: presign.mediaId });
    if (done.status === 'blocked') {
      throw new Error(done.message || '图片未通过安全审核');
    }
    if (done.status !== 'approved' || !done.url) {
      throw new Error(
        done.status === 'review' ? '图片已提交审核，通过后请重新上传' : '未获取到图片地址'
      );
    }
    return done.url;
  }

  if (presign.url && presign.status === 'approved') {
    return presign.url;
  }
  throw new Error('图片已存在但尚未公开，请稍后重试');
}

async function uploadPosterSlide(slide: PosterSlide, file: File) {
  const uid = getSlideKey(slide);
  if (slideUploading.value.has(uid)) return;
  slideUploading.value.set(uid, 5);
  try {
    const url = await uploadPublicImage(file, {
      targetMaxBytes: 250 * 1024,
      maxDimension: 1920,
      purpose: 'poster',
      onProgress: (pct) => slideUploading.value.set(uid, pct),
    });
    const target = form.value.posterSlides.find((s) => getSlideKey(s) === uid);
    if (target) target.url = url;
    site.notify('海报已上传', 'success');
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '海报上传失败', 'error');
  } finally {
    slideUploading.value.delete(uid);
  }
}

function onPosterFileChange(slide: PosterSlide, e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  void uploadPosterSlide(slide, file);
}

function onNewPosterFileChange(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file || form.value.posterSlides.length >= MAX_POSTER_SLIDES) return;
  const slide: PosterSlide = { url: '', link: '' };
  form.value.posterSlides.push(slide);
  const reactiveSlide = form.value.posterSlides[form.value.posterSlides.length - 1]!;
  void uploadPosterSlide(reactiveSlide, file);
}

async function uploadCreditAvatar(credit: CreditEntry, file: File) {
  const uid = getCreditKey(credit);
  if (creditUploading.value.has(uid)) return;
  creditUploading.value.add(uid);
  try {
    const url = await uploadPublicImage(file, {
      targetMaxBytes: 120 * 1024,
      maxDimension: 640,
    });
    const target = form.value.credits.find((c) => getCreditKey(c) === uid);
    if (target) target.avatarUrl = url;
    site.notify('头像已上传', 'success');
  } catch (err) {
    site.notify(err instanceof Error ? err.message : '头像上传失败', 'error');
  } finally {
    creditUploading.value.delete(uid);
  }
}

function onCreditAvatarChange(credit: CreditEntry, e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  void uploadCreditAvatar(credit, file);
}

const loadError = ref('');
const configLoaded = ref(false);
const original = ref('');
const dirty = computed(() => configLoaded.value && JSON.stringify(form.value) !== original.value);
const busy = computed(() => loading.value || saving.value || slideUploading.value.size > 0 || creditUploading.value.size > 0);
useUnsavedChanges(() => dirty.value, '离开后未保存的配置将丢失。');

async function resetConfig() {
  if (!dirty.value || busy.value) return;
  if (await confirmAction({ title: '重置配置？', message: '未保存的更改将丢失。', confirmText: '重置', danger: true })) {
    form.value = JSON.parse(original.value);
  }
}

async function loadConfig() {
  loading.value = true;
  loadError.value = '';
  try {
    const cfg = await api.getConfig();
    form.value = hydrateFormConfig(cfg);
    original.value = JSON.stringify(form.value);
    configLoaded.value = true;
  } catch (err) {
    const msg = err instanceof ApiError ? err.message : '加载失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    loading.value = false;
  }
}

async function saveConfig() {
  if (busy.value || !dirty.value) return;
  const win = form.value.nightGuardWindow.trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(win)) {
    site.notify('时段格式须为 HH:MM-HH:MM', 'warning');
    return;
  }

  const cleanedSlides: PosterSlide[] = form.value.posterSlides
    .map((s) => ({ url: s.url.trim(), link: s.link.trim() }))
    .filter((s) => s.url.length > 0)
    .slice(0, MAX_POSTER_SLIDES);

  for (const slide of cleanedSlides) {
    if (!isSafePosterUrl(slide.url)) {
      site.notify('海报图片地址须为 https:// 或站内相对路径', 'warning');
      return;
    }
    if (slide.link && !isSafePosterUrl(slide.link)) {
      site.notify('海报跳转链接须为 https:// 或站内相对路径', 'warning');
      return;
    }
  }

  const cleanedCredits: CreditEntry[] = form.value.credits
    .map((c) => ({
      name: c.name.trim().slice(0, MAX_CREDIT_NAME_LENGTH),
      description: c.description.trim().slice(0, MAX_CREDIT_DESCRIPTION_LENGTH),
      avatarUrl: c.avatarUrl.trim(),
    }))
    .filter((c) => c.name.length > 0)
    .slice(0, MAX_CREDIT_ENTRIES);

  for (const credit of cleanedCredits) {
    if (credit.avatarUrl && !isSafePosterUrl(credit.avatarUrl)) {
      site.notify('鸣谢头像地址须为 https:// 或站内相对路径', 'warning');
      return;
    }
  }

  saving.value = true;
  try {
    const res = await api.adminUpdateConfig({
      siteName: form.value.siteName,
      siteIntro: form.value.siteIntro,
      siteTheme: form.value.siteTheme,
      loginWall: form.value.loginWall,
      allowAnonymous: form.value.allowAnonymous,
      perPage: form.value.perPage,
      posterEnabled: form.value.posterEnabled,
      posterSlides: cleanedSlides,
      moderationMode: form.value.moderationMode,
      nightGuardWindow: win,
      chatRoomName: form.value.chatRoomName,
      reportReasonLabels: { ...form.value.reportReasonLabels },
      feedbackCategoryLabels: { ...form.value.feedbackCategoryLabels },
      creditsEnabled: form.value.creditsEnabled,
      creditsTitle: form.value.creditsTitle.trim() || '鸣谢',
      credits: cleanedCredits,
      requireInviteCode: form.value.requireInviteCode,
    });
    if (res.config) {
      form.value = hydrateFormConfig(res.config);
      site.applyConfig(res.config);
    } else {
      form.value.posterSlides = cleanedSlides;
      form.value.credits = cleanedCredits;
      site.applyConfig({ ...form.value, posterSlides: cleanedSlides, credits: cleanedCredits });
    }
    original.value = JSON.stringify(form.value);
    site.notify('已保存', 'success');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    saving.value = false;
  }
}

onMounted(loadConfig);
</script>

<template>
  <div class="config-page flex flex-col gap-5 max-w-[880px]">
    <Transition name="ds-expand">
      <t-alert v-if="loadError" theme="error" :message="`加载站点配置失败：${loadError}`">
        <template #operation>
          <t-button size="small" variant="outline" @click="loadConfig">重试</t-button>
        </template>
      </t-alert>
    </Transition>

    <div class="flex flex-col gap-5" :inert="saving || loading">
    <t-card title="基础信息" :bordered="true" :loading="loading">
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label class="block min-w-0">
            <span class="block text-[0.8125rem] font-semibold mb-1.5">站点名称</span>
            <t-input v-model="form.siteName" :maxlength="40" />
          </label>
        </div>
        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">默认主题</div>
          <t-radio-group v-model="form.siteTheme" variant="default-filled">
            <t-radio-button value="light">明亮</t-radio-button>
            <t-radio-button value="dark">暗色</t-radio-button>
          </t-radio-group>
        </div>
        <div class="md:col-span-2">
          <label class="block min-w-0">
            <span class="block text-[0.8125rem] font-semibold mb-1.5">站点简介</span>
            <t-textarea v-model="form.siteIntro" :maxlength="160" :autosize="{ minRows: 2, maxRows: 4 }" />
          </label>
        </div>
        <div class="flex items-center justify-between px-3 py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)]">
          <span class="text-[0.8125rem] font-semibold">允许匿名</span>
          <t-switch v-model="form.allowAnonymous" aria-label="允许匿名" />
        </div>
        <div class="flex items-center justify-between px-3 py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)]">
          <span class="text-[0.8125rem] font-semibold">注册需邀请码</span>
          <t-switch v-model="form.requireInviteCode" aria-label="注册需邀请码" />
        </div>
      </div>
    </t-card>

    <t-card title="首页海报" :bordered="true" :loading="loading">
      <template #actions>
        <div class="flex items-center gap-3">
          <t-tag size="small" variant="light" class="tabular-nums">
            {{ form.posterSlides.length }}/{{ MAX_POSTER_SLIDES }}
          </t-tag>
          <t-switch v-model="form.posterEnabled" aria-label="启用首页海报" />
        </div>
      </template>

      <div class="flex flex-col gap-3">
        <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-3 relative">
          <div
            v-for="(slide, idx) in form.posterSlides"
            :key="getSlideKey(slide)"
            class="p-2.5 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col sm:flex-row sm:items-center gap-2.5"
          >
            <div
              class="w-24 h-9 rounded-[var(--ds-radius-sm)] border border-[var(--ds-color-border)] overflow-hidden shrink-0 flex items-center justify-center"
              style="background: var(--ds-color-surface-soft)"
            >
              <img
                v-if="slide.url && isSafePosterUrl(slide.url)"
                :src="slide.url"
                alt=""
                width="96"
                height="36"
                loading="lazy"
                decoding="async"
                class="w-full h-full object-cover block"
              />
              <span v-else class="text-[0.6875rem] text-[var(--ds-color-text-3)]">无图片</span>
            </div>
            <div class="flex-1 min-w-0 grid grid-cols-1 sm:grid-cols-2 gap-2 items-center">
              <div class="flex items-center gap-1.5 min-w-0">
                <label class="block min-w-0 flex-1">
                  <span class="sr-only">海报 {{ idx + 1 }} 图片地址</span>
                  <t-input
                    v-model="slide.url"
                    :maxlength="500"
                    placeholder="图片地址"
                    class="flex-1 min-w-0"
                  />
                </label>
                <label
                  class="ds-btn ds-btn--sm cursor-pointer shrink-0 tabular-nums"
                  :class="{ 'opacity-60 pointer-events-none': slideUploading.has(getSlideKey(slide)) }"
                >
                  {{
                    slideUploading.has(getSlideKey(slide))
                      ? `上传中 ${slideUploading.get(getSlideKey(slide)) ?? 0}%`
                      : '上传'
                  }}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    class="hidden"
                    :disabled="slideUploading.has(getSlideKey(slide))"
                    @change="onPosterFileChange(slide, $event)"
                  />
                </label>
              </div>
              <label class="block min-w-0 flex-1">
                <span class="sr-only">海报 {{ idx + 1 }} 跳转链接</span>
                <t-input
                  v-model="slide.link"
                  :maxlength="500"
                  placeholder="跳转链接"
                />
              </label>
            </div>
            <t-button
              size="small"
              variant="text"
              theme="danger"
              class="self-end sm:self-center shrink-0"
              @click="removePosterSlide(idx)"
            >
              删除
            </t-button>
          </div>
        </TransitionGroup>

        <div class="flex items-center gap-2 flex-wrap">
          <t-button
            size="small"
            variant="outline"
            :disabled="form.posterSlides.length >= MAX_POSTER_SLIDES"
            @click="addPosterSlide"
          >
            添加海报
          </t-button>
          <label
            class="ds-btn ds-btn--sm cursor-pointer"
            :class="{ 'opacity-50 pointer-events-none': form.posterSlides.length >= MAX_POSTER_SLIDES }"
          >
            上传海报
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              class="hidden"
              :disabled="form.posterSlides.length >= MAX_POSTER_SLIDES"
              @change="onNewPosterFileChange"
            />
          </label>
        </div>
      </div>
    </t-card>

    <t-card title="鸣谢" :bordered="true" :loading="loading">
      <template #actions>
        <div class="flex items-center gap-3">
          <t-tag size="small" variant="light" class="tabular-nums">
            {{ form.credits.length }}/{{ MAX_CREDIT_ENTRIES }}
          </t-tag>
          <t-switch v-model="form.creditsEnabled" aria-label="启用鸣谢" />
        </div>
      </template>

      <div class="flex flex-col gap-3">
        <div class="max-w-[320px]">
          <label class="block min-w-0">
            <span class="block text-[0.8125rem] font-semibold mb-1.5">鸣谢标题</span>
            <t-input v-model="form.creditsTitle" :maxlength="24" placeholder="鸣谢" />
          </label>
        </div>

        <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-3 relative">
          <div
            v-for="(credit, idx) in form.credits"
            :key="getCreditKey(credit)"
            class="p-3 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col sm:flex-row gap-3"
          >
            <div class="flex-1 min-w-0 flex flex-col gap-2">
              <label class="block min-w-0 flex-1">
                <span class="sr-only">鸣谢 {{ idx + 1 }} 姓名</span>
                <t-input
                  v-model="credit.name"
                  :maxlength="MAX_CREDIT_NAME_LENGTH"
                  placeholder="姓名"
                />
              </label>
              <label class="block min-w-0 flex-1">
                <span class="sr-only">鸣谢 {{ idx + 1 }} 说明</span>
                <t-textarea
                  v-model="credit.description"
                  :maxlength="MAX_CREDIT_DESCRIPTION_LENGTH"
                  :autosize="{ minRows: 2, maxRows: 6 }"
                  placeholder="说明"
                />
              </label>
              <div class="flex items-center gap-2">
                <label class="block min-w-0 flex-1">
                  <span class="sr-only">鸣谢 {{ idx + 1 }} 头像地址</span>
                  <t-input
                    v-model="credit.avatarUrl"
                    :maxlength="500"
                    placeholder="头像地址"
                    class="flex-1"
                  />
                </label>
                <label class="ds-btn ds-btn--sm cursor-pointer shrink-0">
                  {{ creditUploading.has(getCreditKey(credit)) ? '上传中…' : '上传' }}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp,image/gif"
                    class="hidden"
                    :disabled="creditUploading.has(getCreditKey(credit))"
                    @change="onCreditAvatarChange(credit, $event)"
                  />
                </label>
              </div>
            </div>

            <div class="flex sm:flex-col items-center justify-between sm:justify-start gap-2 shrink-0">
              <div class="w-20 h-20 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] overflow-hidden flex items-center justify-center" style="background: var(--ds-color-surface-soft)">
                <img
                  v-if="credit.avatarUrl && isSafePosterUrl(credit.avatarUrl)"
                  :src="credit.avatarUrl"
                  alt=""
                  width="80"
                  height="80"
                  loading="lazy"
                  decoding="async"
                  class="w-full h-full object-cover block"
                />
                <span v-else class="text-[0.6875rem] text-[var(--ds-color-text-3)]">无头像</span>
              </div>
              <t-button size="small" variant="text" theme="danger" @click="removeCredit(idx)">
                删除
              </t-button>
            </div>
          </div>
        </TransitionGroup>

        <div>
          <t-button
            size="small"
            variant="outline"
            :disabled="form.credits.length >= MAX_CREDIT_ENTRIES"
            @click="addCredit"
          >
            添加鸣谢
          </t-button>
        </div>
      </div>
    </t-card>

    <t-card title="文案" :bordered="true" :loading="loading">
      <div class="flex flex-col gap-4">
        <div class="max-w-[320px]">
          <label class="block min-w-0">
            <span class="block text-[0.8125rem] font-semibold mb-1.5">聊天室名称</span>
            <t-input v-model="form.chatRoomName" :maxlength="24" />
          </label>
        </div>

        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">举报理由</div>
          <div class="label-grid">
            <div v-for="code in REPORT_REASON_CODES" :key="code" class="min-w-0 flex flex-col gap-1">
              <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] w-28 shrink-0 truncate">{{ code }}</code>
              <label class="block min-w-0 flex-1">
                <span class="sr-only">举报理由：{{ DEFAULT_SITE_CONFIG.reportReasonLabels[code] }}</span>
                <t-input v-model="form.reportReasonLabels[code as ReportReasonCode]" :maxlength="40" />
              </label>
            </div>
          </div>
        </div>

        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">反馈分类</div>
          <div class="label-grid">
            <div v-for="cat in FEEDBACK_CATEGORIES" :key="cat" class="min-w-0 flex flex-col gap-1">
              <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] w-28 shrink-0 truncate">{{ cat }}</code>
              <label class="block min-w-0 flex-1">
                <span class="sr-only">反馈分类：{{ DEFAULT_SITE_CONFIG.feedbackCategoryLabels[cat] }}</span>
                <t-input v-model="form.feedbackCategoryLabels[cat as FeedbackCategory]" :maxlength="40" />
              </label>
            </div>
          </div>
        </div>
      </div>
    </t-card>

    <t-card title="登录墙" :bordered="true" :loading="loading">
      <div class="max-w-full overflow-x-auto no-scrollbar">
        <t-radio-group v-model="form.loginWall" variant="default-filled">
          <t-radio-button v-for="opt in LOGIN_WALL_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </t-radio-button>
        </t-radio-group>
      </div>
    </t-card>

    <t-card title="内容审核" :bordered="true" :loading="loading">
      <div class="flex flex-col gap-4">
        <div class="max-w-full overflow-x-auto no-scrollbar">
          <t-radio-group v-model="form.moderationMode" variant="default-filled">
            <t-radio-button v-for="opt in MODERATION_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </t-radio-button>
          </t-radio-group>
        </div>

        <div class="max-w-[260px]">
          <label class="block min-w-0">
            <span class="block text-[0.8125rem] font-semibold mb-1.5">夜间时段 (HH:MM-HH:MM)</span>
            <t-input v-model="form.nightGuardWindow" :placeholder="DEFAULT_NIGHT_GUARD_WINDOW" />
          </label>
        </div>
      </div>
    </t-card>

    </div>
    <div class="sticky bottom-0 z-10 flex flex-wrap items-center gap-4 py-3 bg-[var(--ds-color-bg)]">
      <span v-if="dirty" role="status" class="text-sm text-[var(--ds-color-text-3)]">未保存</span>
      <t-button class="ml-auto" variant="outline" :disabled="busy || !dirty" @click="resetConfig">重置</t-button>
      <t-button theme="primary" :loading="saving" :disabled="busy || !dirty" @click="saveConfig">保存</t-button>
    </div>
  </div>
</template>

<style scoped>
.label-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 250px), 1fr));
  gap: 12px;
}
.config-page :deep(input), .config-page :deep(textarea) { scroll-margin-block: 80px; }
</style>
