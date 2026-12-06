<script setup lang="ts">
import { onMounted, ref, toRaw } from 'vue';
import {
  DEFAULT_NIGHT_GUARD_WINDOW,
  DEFAULT_SITE_CONFIG,
  FEEDBACK_CATEGORIES,
  REPORT_REASON_CODES,
  type FeedbackCategory,
  type LoginWallMode,
  type ModerationMode,
  type PosterSlide,
  type ReportReasonCode,
  type SiteConfig,
} from '@shared/constants';
import { api, ApiError } from '@web/api/client';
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

const loadError = ref('');
const configLoaded = ref(false);

async function loadConfig() {
  loading.value = true;
  loadError.value = '';
  try {
    const cfg = await api.getConfig();
    form.value = hydrateFormConfig(cfg);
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
  if (saving.value) return;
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
      studentIdHint: form.value.studentIdHint,
      chatRoomName: form.value.chatRoomName,
      reportReasonLabels: { ...form.value.reportReasonLabels },
      feedbackCategoryLabels: { ...form.value.feedbackCategoryLabels },
    });
    if (res.config) {
      form.value = hydrateFormConfig(res.config);
      site.applyConfig(res.config);
    } else {
      form.value.posterSlides = cleanedSlides;
      site.applyConfig({ ...form.value, posterSlides: cleanedSlides });
    }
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
  <div class="flex flex-col gap-5 max-w-[880px]">
    <Transition name="ds-expand">
      <t-alert v-if="loadError" theme="error" :message="`加载站点配置失败：${loadError}`">
        <template #operation>
          <t-button size="small" variant="outline" @click="loadConfig">重试</t-button>
        </template>
      </t-alert>
    </Transition>

    <t-card title="基础信息" :bordered="true" :loading="loading">
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">站点名称</div>
          <t-input v-model="form.siteName" :maxlength="40" />
        </div>
        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">默认主题</div>
          <t-radio-group v-model="form.siteTheme" variant="default-filled">
            <t-radio-button value="light">明亮</t-radio-button>
            <t-radio-button value="dark">暗色</t-radio-button>
          </t-radio-group>
        </div>
        <div class="md:col-span-2">
          <div class="text-[0.8125rem] font-semibold mb-1.5">站点简介</div>
          <t-textarea v-model="form.siteIntro" :maxlength="160" :autosize="{ minRows: 2, maxRows: 4 }" />
        </div>
        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">学号输入提示</div>
          <t-input v-model="form.studentIdHint" :maxlength="120" />
        </div>
        <div class="flex items-center justify-between px-3 py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)]">
          <span class="text-[0.8125rem] font-semibold">允许匿名</span>
          <t-switch v-model="form.allowAnonymous" />
        </div>
      </div>
    </t-card>

    <t-card title="首页海报" :bordered="true" :loading="loading">
      <template #actions>
        <div class="flex items-center gap-3">
          <t-tag size="small" variant="light" class="tabular-nums">
            {{ form.posterSlides.length }}/{{ MAX_POSTER_SLIDES }}
          </t-tag>
          <t-switch v-model="form.posterEnabled" />
        </div>
      </template>

      <div class="flex flex-col gap-3">
        <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-3 relative">
          <div
            v-for="(slide, idx) in form.posterSlides"
            :key="getSlideKey(slide)"
            class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2 items-center"
          >
            <t-input
              v-model="slide.url"
              :maxlength="500"
              placeholder="图片地址"
            />
            <t-input
              v-model="slide.link"
              :maxlength="500"
              placeholder="跳转链接"
            />
            <t-button
              size="small"
              variant="text"
              theme="danger"
              @click="removePosterSlide(idx)"
            >
              删除
            </t-button>
          </div>
        </TransitionGroup>

        <div>
          <t-button
            size="small"
            variant="outline"
            :disabled="form.posterSlides.length >= MAX_POSTER_SLIDES"
            @click="addPosterSlide"
          >
            添加海报
          </t-button>
        </div>
      </div>
    </t-card>

    <t-card title="文案" :bordered="true" :loading="loading">
      <div class="flex flex-col gap-4">
        <div class="max-w-[320px]">
          <div class="text-[0.8125rem] font-semibold mb-1.5">聊天室名称</div>
          <t-input v-model="form.chatRoomName" :maxlength="24" />
        </div>

        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">举报理由</div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div v-for="code in REPORT_REASON_CODES" :key="code" class="flex items-center gap-2">
              <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] w-28 shrink-0 truncate">{{ code }}</code>
              <t-input v-model="form.reportReasonLabels[code as ReportReasonCode]" :maxlength="40" />
            </div>
          </div>
        </div>

        <div>
          <div class="text-[0.8125rem] font-semibold mb-1.5">反馈分类</div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div v-for="cat in FEEDBACK_CATEGORIES" :key="cat" class="flex items-center gap-2">
              <code class="text-[0.6875rem] text-[var(--ds-color-text-3)] w-28 shrink-0 truncate">{{ cat }}</code>
              <t-input v-model="form.feedbackCategoryLabels[cat as FeedbackCategory]" :maxlength="40" />
            </div>
          </div>
        </div>
      </div>
    </t-card>

    <t-card title="登录墙" :bordered="true" :loading="loading">
      <t-radio-group v-model="form.loginWall" variant="default-filled">
        <t-radio-button v-for="opt in LOGIN_WALL_OPTIONS" :key="opt.value" :value="opt.value">
          {{ opt.label }}
        </t-radio-button>
      </t-radio-group>
    </t-card>

    <t-card title="内容审核" :bordered="true" :loading="loading">
      <div class="flex flex-col gap-4">
        <t-radio-group v-model="form.moderationMode" variant="default-filled">
          <t-radio-button v-for="opt in MODERATION_OPTIONS" :key="opt.value" :value="opt.value">
            {{ opt.label }}
          </t-radio-button>
        </t-radio-group>

        <div class="max-w-[260px]">
          <div class="text-[0.8125rem] font-semibold mb-1.5">夜间时段 (HH:MM-HH:MM)</div>
          <t-input v-model="form.nightGuardWindow" :placeholder="DEFAULT_NIGHT_GUARD_WINDOW" />
        </div>
      </div>
    </t-card>

    <div class="flex justify-end gap-2">
      <t-button variant="outline" :loading="loading" @click="loadConfig">重置</t-button>
      <t-button theme="primary" :loading="saving" :disabled="!configLoaded" @click="saveConfig">保存</t-button>
    </div>
  </div>
</template>
