<script setup lang="ts">
import AdminSwitch from './AdminSwitch.vue';
import { hasGxscPlugin } from '@web/installed';
import { confirmAction } from '@web/composables/useConfirm';
import { useUnsavedChanges } from '@web/composables/useUnsavedChanges';
import { computed, onMounted, onUnmounted, ref, toRaw } from 'vue';
import { RouterLink } from 'vue-router';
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
} from '@shared/constants';
import {
  api,
  ApiError,
  uploadFileToPresignedUrl,
  type SiteConfigUpdatePayload,
} from '@web/api/client';
import { compressImageForUpload } from '@web/utils/image-compress';
import { sanitizeUrl } from '@web/utils/text';
import {
  useSiteStore,
  type PartialSiteConfigInput,
  type RegistrationMode,
  type SiteConfigState,
} from '@web/stores/site';

const MAX_POSTER_SLIDES = 10;

type ConfigFormState = Omit<SiteConfigState, 'plugins'>;

const site = useSiteStore();
const chatEnabled = computed(() => site.isPluginEnabled('chat'));
const invitesEnabled = computed(() => site.isPluginEnabled('invites'));

function cloneConfig(cfg: ConfigFormState): ConfigFormState {
  return {
    ...cfg,
    registrationMode: cfg.registrationMode,
    recommendWeights: { ...cfg.recommendWeights },
    recommendTypeBonus: { ...cfg.recommendTypeBonus },
    posterSlides: (cfg.posterSlides || []).map((s) => ({ ...s })),
    reportReasonLabels: { ...cfg.reportReasonLabels },
    feedbackCategoryLabels: { ...cfg.feedbackCategoryLabels },
    credits: (cfg.credits || []).map((c) => ({ ...c })),
  };
}

const form = ref<ConfigFormState>(hydrateFormConfig(DEFAULT_SITE_CONFIG as PartialSiteConfigInput));

const loading = ref(false);
const saving = ref(false);

const LOGIN_WALL_OPTIONS: Array<{ value: LoginWallMode; label: string }> = [
  { value: 'none', label: '开放浏览' },
  { value: 'soft', label: '软登录墙' },
  { value: 'hard', label: '硬登录墙' },
];

const REGISTRATION_MODE_OPTIONS: Array<{ value: RegistrationMode; label: string }> = [
  { value: 'account', label: '账号密码' },
  { value: 'sms', label: '短信验证码' },
];

const MODERATION_OPTIONS: Array<{ value: ModerationMode; label: string }> = [
  { value: 'normal', label: '常规' },
  { value: 'strict_anon', label: '严格匿名' },
  { value: 'night_guard', label: '夜间托管' },
  { value: 'lockdown', label: '全站先审' },
];

function isSafePosterUrl(raw: string): boolean {
  const safe = sanitizeUrl(raw, true);
  return Boolean(safe && !/[\s\\]/.test(safe));
}

function isSafePosterLink(raw: string): boolean {
  const safe = sanitizeUrl(raw, false);
  if (!safe || /[\s\\]/.test(safe)) return false;
  if (safe.startsWith('/')) {
    const lower = safe.toLowerCase();
    if (lower === '/api' || lower.startsWith('/api/')) return false;
    try {
      const decoded = decodeURIComponent(lower);
      if (decoded === '/api' || decoded.startsWith('/api/')) return false;
    } catch {
      return false;
    }
    return true;
  }
  return /^https:\/\//i.test(safe);
}

function hydrateFormConfig(cfg: PartialSiteConfigInput): ConfigFormState {
  const { plugins: _defaultPlugins, ...baseDefaults } = DEFAULT_SITE_CONFIG as PartialSiteConfigInput;
  const { plugins: _cfgPlugins, ...restCfg } = cfg;
  const registrationMode: RegistrationMode =
    cfg.registrationMode === 'account' || cfg.registrationMode === 'sms'
      ? cfg.registrationMode
      : 'sms';
  return cloneConfig({
    ...(baseDefaults as ConfigFormState),
    ...(restCfg as Partial<ConfigFormState>),
    registrationMode,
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
let isUnmounted = false;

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
      throw new Error(done.status === 'review' ? '图片审核中' : '未获取到图片地址');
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
      onProgress: (pct) => {
        if (!isUnmounted) slideUploading.value.set(uid, pct);
      },
    });
    if (isUnmounted) return;
    const target = form.value.posterSlides.find((s) => getSlideKey(s) === uid);
    if (target) target.url = url;
    site.notify('海报已上传', 'success');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof Error ? err.message : '海报上传失败', 'error');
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
    if (isUnmounted) return;
    const target = form.value.credits.find((c) => getCreditKey(c) === uid);
    if (target) target.avatarUrl = url;
    site.notify('头像已上传', 'success');
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof Error ? err.message : '头像上传失败', 'error');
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
    if (isUnmounted) return;
    site.applyConfig(cfg, { fromServer: true });
    form.value = hydrateFormConfig(cfg);
    original.value = JSON.stringify(form.value);
    configLoaded.value = true;
  } catch (err) {
    if (isUnmounted) return;
    const msg = err instanceof ApiError ? err.message : '加载失败';
    loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted) loading.value = false;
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
    if (slide.link && !isSafePosterLink(slide.link)) {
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
    const payload: PartialSiteConfigInput = {
      siteName: form.value.siteName,
      siteMode: form.value.siteMode,
      siteIntro: form.value.siteIntro,
      siteTheme: form.value.siteTheme,
      loginWall: form.value.loginWall,
      registrationMode: form.value.registrationMode,
      allowAnonymous: form.value.allowAnonymous,
      perPage: form.value.perPage,
      posterEnabled: form.value.posterEnabled,
      posterSlides: cleanedSlides,
      moderationMode: form.value.moderationMode,
      nightGuardWindow: win,
      ...(chatEnabled.value ? { chatRoomName: form.value.chatRoomName } : {}),
      reportReasonLabels: { ...form.value.reportReasonLabels },
      feedbackCategoryLabels: { ...form.value.feedbackCategoryLabels },
      creditsEnabled: form.value.creditsEnabled,
      creditsTitle: form.value.creditsTitle.trim() || '鸣谢',
      credits: cleanedCredits,
      ...(invitesEnabled.value || (!hasGxscPlugin && site.config.requireInviteCode)
        ? { requireInviteCode: form.value.requireInviteCode } : {}),
    };
    // Only send edited fields; another admin may have changed a different setting.
    const baseline: ConfigFormState = JSON.parse(original.value);
    const changed = Object.fromEntries(Object.entries(payload).filter(([key]) => {
      const k = key as keyof ConfigFormState;
      return JSON.stringify(form.value[k]) !== JSON.stringify(baseline[k]);
    }));
    const res = await api.adminUpdateConfig(changed as SiteConfigUpdatePayload);
    if (!res.config) throw new Error('保存失败');
    form.value = hydrateFormConfig(res.config);
    site.applyConfig(res.config, { fromServer: true });
    original.value = JSON.stringify(form.value);
    site.notify('已保存', 'success');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '保存失败', 'error');
  } finally {
    saving.value = false;
  }
}

onMounted(loadConfig);
onUnmounted(() => {
  isUnmounted = true;
});
</script>

<template>
  <div class="config-page">
    <Transition name="ds-expand">
      <t-alert v-if="loadError" theme="error" :message="`加载站点配置失败：${loadError}`">
        <template #operation>
          <t-button size="small" variant="outline" @click="loadConfig">重试</t-button>
        </template>
      </t-alert>
    </Transition>

    <div class="flex flex-col gap-4" :inert="saving || loading || !configLoaded">
      <t-card :bordered="true" :loading="loading">
        <div class="settings-pair">
          <section>
            <h2>基础信息</h2>
            <div class="site-fields">
              <div class="col-span-full">
                <span class="field-label">站点模式</span>
                <t-radio-group v-model="form.siteMode" aria-label="站点模式">
                  <t-radio-button value="forum">社区论坛</t-radio-button>
                  <t-radio-button value="blog">个人博客</t-radio-button>
                </t-radio-group>
              </div>
              <label :class="{ 'col-span-full': !chatEnabled }">
                <span class="field-label">站点名称</span>
                <t-input v-model="form.siteName" :maxlength="40" />
              </label>
              <label v-if="chatEnabled">
                <span class="field-label">聊天室名称</span>
                <t-input v-model="form.chatRoomName" :maxlength="24" />
              </label>
              <label class="col-span-full">
                <span class="field-label">站点简介</span>
                <t-textarea v-model="form.siteIntro" :maxlength="160" :autosize="{ minRows: 2, maxRows: 4 }" />
              </label>
              <div class="col-span-full">
                <span class="field-label">默认主题</span>
                <t-radio-group v-model="form.siteTheme" variant="default-filled" aria-label="默认主题">
                  <t-radio-button value="light">浅色</t-radio-button>
                  <t-radio-button value="dark">深色</t-radio-button>
                </t-radio-group>
              </div>
            </div>
          </section>

          <section>
            <h2>访问与审核</h2>
            <div class="flex flex-col gap-4">
              <div>
                <span class="field-label">登录墙</span>
                <t-radio-group v-model="form.loginWall" aria-label="登录墙" class="options">
                  <t-radio v-for="opt in LOGIN_WALL_OPTIONS" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </t-radio>
                </t-radio-group>
              </div>
              <div>
                <span class="field-label">注册方式</span>
                <t-radio-group v-model="form.registrationMode" aria-label="注册方式" class="options">
                  <t-radio v-for="opt in REGISTRATION_MODE_OPTIONS" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </t-radio>
                </t-radio-group>
              </div>
              <div>
                <span class="field-label">内容审核</span>
                <t-radio-group v-model="form.moderationMode" aria-label="内容审核" class="options">
                  <t-radio v-for="opt in MODERATION_OPTIONS" :key="opt.value" :value="opt.value">
                    {{ opt.label }}
                  </t-radio>
                </t-radio-group>
              </div>
              <label>
                <span class="field-label">夜间时段</span>
                <t-input v-model="form.nightGuardWindow" :placeholder="DEFAULT_NIGHT_GUARD_WINDOW" />
              </label>
            </div>
          </section>
        </div>
        <div class="switches">
          <div>
            <span>允许匿名</span>
            <AdminSwitch v-model="form.allowAnonymous" aria-label="允许匿名" />
          </div>
          <div v-if="invitesEnabled || (!hasGxscPlugin && site.config.requireInviteCode)">
            <span>注册需邀请码</span>
            <AdminSwitch v-model="form.requireInviteCode" aria-label="注册需邀请码" />
          </div>
        </div>
      </t-card>

      <t-card v-if="hasGxscPlugin" :bordered="true">
        <div class="flex items-center justify-between gap-3">
          <span class="text-sm font-medium text-[var(--ds-color-text)]">GXSC 扩展</span>
          <RouterLink to="/admin/plugins" class="ds-btn ds-btn--sm">前往配置</RouterLink>
        </div>
      </t-card>

      <t-card :bordered="true" :loading="loading">
        <div class="settings-pair">
          <section>
            <header>
              <h2>首页海报</h2>
              <div class="flex items-center gap-3">
                <t-tag size="small" variant="light" class="tabular-nums">
                  {{ form.posterSlides.length }}/{{ MAX_POSTER_SLIDES }}
                </t-tag>
                <AdminSwitch v-model="form.posterEnabled" aria-label="启用首页海报" />
              </div>
            </header>

            <div class="flex flex-col gap-3">
              <TransitionGroup name="ds-list" tag="div" class="media-list relative">
                <div
                  v-for="(slide, idx) in form.posterSlides"
                  :key="getSlideKey(slide)"
                  class="poster-row"
                >
                  <div
                    class="poster-preview"
                    style="background: var(--ds-color-surface-soft)"
                  >
                    <img
                      v-if="slide.url && isSafePosterUrl(slide.url)"
                      :src="slide.url.trim()"
                      alt=""
                      width="96"
                      height="36"
                      loading="lazy"
                      decoding="async"
                      class="w-full h-full object-cover block"
                    />
                    <span v-else class="text-[0.6875rem] text-[var(--ds-color-text-3)]">无图片</span>
                  </div>
                  <div class="poster-fields">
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
                          class="sr-only"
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
                    class="poster-remove"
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
                    class="sr-only"
                    :disabled="form.posterSlides.length >= MAX_POSTER_SLIDES"
                    @change="onNewPosterFileChange"
                  />
                </label>
              </div>
            </div>
          </section>

          <section>
            <header>
              <h2>鸣谢</h2>
              <div class="flex items-center gap-3">
                <t-tag size="small" variant="light" class="tabular-nums">
                  {{ form.credits.length }}/{{ MAX_CREDIT_ENTRIES }}
                </t-tag>
                <AdminSwitch v-model="form.creditsEnabled" aria-label="启用鸣谢" />
              </div>
            </header>

            <div class="flex flex-col gap-3">
              <div class="min-w-0">
                <label class="block min-w-0">
                  <span class="block text-[0.8125rem] font-semibold mb-1.5">鸣谢标题</span>
                  <t-input v-model="form.creditsTitle" :maxlength="24" />
                </label>
              </div>

              <TransitionGroup name="ds-list" tag="div" class="media-list relative">
                <div
                  v-for="(credit, idx) in form.credits"
                  :key="getCreditKey(credit)"
                  class="credit-row"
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
                          class="sr-only"
                          :disabled="creditUploading.has(getCreditKey(credit))"
                          @change="onCreditAvatarChange(credit, $event)"
                        />
                      </label>
                    </div>
                  </div>

                  <div class="credit-avatar">
                    <div class="avatar-preview" style="background: var(--ds-color-surface-soft)">
                      <img
                        v-if="credit.avatarUrl && isSafePosterUrl(credit.avatarUrl)"
                        :src="credit.avatarUrl.trim()"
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
          </section>
        </div>
      </t-card>

      <t-card title="文案" :bordered="true" :loading="loading">
        <div class="flex flex-col gap-5">
          <div>
            <div class="field-label">举报理由</div>
            <div class="label-grid">
              <div v-for="code in REPORT_REASON_CODES" :key="code" class="min-w-0 flex flex-col gap-1">
                <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] truncate">{{ code }}</code>
                <label class="block min-w-0 flex-1">
                  <span class="sr-only">举报理由：{{ DEFAULT_SITE_CONFIG.reportReasonLabels[code] }}</span>
                  <t-input v-model="form.reportReasonLabels[code as ReportReasonCode]" :maxlength="40" />
                </label>
              </div>
            </div>
          </div>

          <div>
            <div class="field-label">反馈分类</div>
            <div class="label-grid">
              <div v-for="cat in FEEDBACK_CATEGORIES" :key="cat" class="min-w-0 flex flex-col gap-1">
                <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] truncate">{{ cat }}</code>
                <label class="block min-w-0 flex-1">
                  <span class="sr-only">反馈分类：{{ DEFAULT_SITE_CONFIG.feedbackCategoryLabels[cat] }}</span>
                  <t-input v-model="form.feedbackCategoryLabels[cat as FeedbackCategory]" :maxlength="40" />
                </label>
              </div>
            </div>
          </div>
        </div>
      </t-card>
    </div>
    <div class="save-bar">
      <span v-if="dirty" role="status" class="text-sm text-[var(--ds-color-text-3)]">未保存</span>
      <t-button class="ml-auto" variant="outline" :disabled="busy || !dirty" @click="resetConfig">重置</t-button>
      <t-button theme="primary" :loading="saving" :disabled="busy || !dirty" @click="saveConfig">保存</t-button>
    </div>
  </div>
</template>

<style scoped>
.config-page { container-type: inline-size; }
.config-page :deep(input), .config-page :deep(textarea) { scroll-margin-block: 80px; }
.config-page :deep(.t-alert) { margin-bottom: 16px; }
.settings-pair, .switches {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: clamp(32px, 4cqi, 64px);
}
.settings-pair > section {
  min-width: 0;
  container-type: inline-size;
}
.settings-pair { position: relative; }
.settings-pair::before {
  content: '';
  position: absolute;
  inset: 0 auto 0 50%;
  border-left: 1px solid var(--ds-color-border);
}
.settings-pair header, .switches > div, .save-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.settings-pair header, section > h2 { margin-bottom: 16px; }
.settings-pair h2 {
  font-size: 1rem;
  font-weight: 600;
  color: var(--ds-color-text);
}
.field-label, .switches {
  font-size: 0.8125rem;
  color: var(--ds-color-text-2);
  font-weight: 500;
}
.field-label { display: block; margin-bottom: 6px; }
.site-fields, .label-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.site-fields > * { min-width: 0; }
.label-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
.options { gap: 8px 16px; }
.options :deep(.t-radio) { margin: 0; }
.switches {
  padding-top: 12px;
  margin-top: 18px;
  border-top: 1px solid var(--ds-color-border);
}
.media-list:empty { display: none; }
.media-list > div + div {
  border-top: 1px solid var(--ds-color-border);
  margin-top: 14px;
  padding-top: 14px;
}
.poster-row, .credit-row {
  display: flex;
  align-items: center;
  gap: 12px;
}
.poster-fields {
  display: grid;
  gap: 8px;
  flex: 1;
  min-width: 0;
}
.poster-preview, .avatar-preview {
  flex-shrink: 0;
  overflow: hidden;
  display: grid;
  place-items: center;
  width: 100px;
  aspect-ratio: 8 / 3;
  border-radius: var(--ds-radius-sm);
}
.avatar-preview { width: 76px; aspect-ratio: 1; border-radius: 50%; }
.credit-avatar { display: grid; justify-items: center; gap: 8px; }
.config-page :deep(.ds-btn:focus-within) {
  outline: 2px solid var(--ds-color-focus);
  outline-offset: 2px;
}
.save-bar {
  position: sticky;
  bottom: 0;
  z-index: 10;
  margin-top: 12px;
  padding: 12px 0 max(12px, env(safe-area-inset-bottom));
  background: var(--ds-color-bg);
  border-top: 1px solid var(--ds-color-border);
}
@container (max-width: 860px) {
  .settings-pair { grid-template-columns: minmax(0, 1fr); row-gap: 20px; }
  .settings-pair > section + section { border-top: 1px solid var(--ds-color-border); padding-top: 20px; }
  .settings-pair::before { display: none; }
}
@container (max-width: 440px) {
  .site-fields, .switches { grid-template-columns: minmax(0, 1fr); }
  .poster-row, .credit-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
  .poster-fields, .credit-row > :first-child { grid-column: 1 / -1; grid-row: 2; }
  .poster-remove { grid-column: 2; grid-row: 1; }
  .credit-avatar { grid-column: 1 / -1; display: flex; justify-content: space-between; }
  .avatar-preview { width: 52px; }
}
</style>
