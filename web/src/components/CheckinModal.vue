<script setup lang="ts">
import { ref, toRef, watch } from 'vue';
import { api, ApiError, type CheckinStatusData } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { useModalA11y } from '@web/composables/useModalA11y';
import { computeLevelInfo, getLuckTier } from '@shared/levels';
import IconSvg from './IconSvg.vue';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const auth = useAuthStore();
const site = useSiteStore();

const loading = ref(false);
const submitting = ref(false);
const status = ref<CheckinStatusData | null>(null);
const loadError = ref('');
const errorMsg = ref('');
const dialogRef = ref<HTMLElement | null>(null);

useModalA11y(toRef(props, 'open'), dialogRef, {
  onClose: () => emit('close'),
});

async function loadStatus() {
  if (!auth.isLoggedIn) return;
  loading.value = true;
  loadError.value = '';
  errorMsg.value = '';
  try {
    status.value = await api.getCheckinStatus();
  } catch (err) {
    loadError.value = err instanceof ApiError ? err.message : '加载签到状态失败';
  } finally {
    loading.value = false;
  }
}

async function handleCheckin() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (submitting.value || status.value?.checkedInToday) return;
  submitting.value = true;
  errorMsg.value = '';
  try {
    const res = await api.doCheckin();
    const resolvedLuckTier = res.luckTier || getLuckTier(res.luckValue);
    auth.updateLocalExpLevel({
      exp: res.exp,
      level: res.level,
      checkedInToday: true,
      checkinStreak: res.streak,
      totalCheckins: res.totalCheckins,
      todayLuck: res.luckValue,
      todayLuckTier: resolvedLuckTier,
      dailyQuote: res.dailyQuote,
    });
    site.notify(`签到成功 +${res.expAwarded} EXP ${resolvedLuckTier}`, 'success');
    await loadStatus();
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '签到失败，请稍后重试';
  } finally {
    submitting.value = false;
  }
}

watch(
  () => props.open,
  (val) => {
    if (val) void loadStatus();
  },
  { immediate: true }
);

watch(
  () => auth.isLoggedIn,
  (loggedIn) => {
    if (!loggedIn) {
      status.value = null;
      loadError.value = '';
      errorMsg.value = '';
    } else if (props.open) {
      void loadStatus();
    }
  }
);
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal" appear>
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="每日签到"
        @click.self="emit('close')"
      >
      <div ref="dialogRef" tabindex="-1" class="ds-modal outline-none">
        <div class="flex items-center justify-between gap-2 mb-4">
          <div class="flex items-center gap-2">
            <IconSvg name="calendar" :size="20" class="text-[var(--ds-color-brand-text)]" />
            <h2 class="text-[1rem] font-semibold">每日签到</h2>
          </div>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm !px-1.5" aria-label="关闭" @click="emit('close')">
            <IconSvg name="x" :size="18" />
          </button>
        </div>

        <Transition name="ds-fade" mode="out-in">
          <div v-if="!auth.isLoggedIn" key="guest" class="py-6 text-center flex flex-col items-center gap-3">
            <p class="text-[0.875rem] text-[var(--ds-color-text-3)]">请先登录</p>
            <button
              type="button"
              class="ds-btn ds-btn--primary"
              @click="emit('close'); auth.openAuthModal('login')"
            >
              登录
            </button>
          </div>

          <div v-else-if="loading" key="loading" class="py-8 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
            加载中…
          </div>

          <div v-else-if="loadError" key="load-error" class="py-6 text-center flex flex-col items-center gap-3">
            <p role="alert" class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ loadError }}</p>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadStatus">重试</button>
          </div>

          <div v-else key="content" class="flex flex-col gap-4">
            <div class="grid grid-cols-3 gap-2.5">
              <div class="p-3 rounded-[var(--ds-radius-md)] text-center" style="background: var(--ds-color-surface-soft)">
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">连续签到</div>
                <div class="text-[1.25rem] font-semibold tabular-nums mt-0.5">{{ status?.streak ?? auth.user?.checkinStreak ?? 0 }} 天</div>
              </div>
              <div class="p-3 rounded-[var(--ds-radius-md)] text-center" style="background: var(--ds-color-surface-soft)">
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">累计签到</div>
                <div class="text-[1.25rem] font-semibold tabular-nums mt-0.5">{{ status?.totalCheckins ?? auth.user?.totalCheckins ?? 0 }} 次</div>
              </div>
              <div class="p-3 rounded-[var(--ds-radius-md)] text-center" style="background: var(--ds-color-surface-soft)">
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">当前等级</div>
                <div class="text-[1.25rem] font-semibold tabular-nums mt-0.5">
                  Lv{{ computeLevelInfo(auth.user?.exp ?? 0, auth.user?.level ?? 1).level }}
                </div>
              </div>
            </div>

            <Transition name="ds-expand">
              <div
                v-if="status?.todayRecord"
                class="p-4 rounded-[var(--ds-radius-md)] border flex flex-col gap-2"
                style="background: var(--ds-color-accent-soft); border-color: color-mix(in srgb, var(--ds-color-accent) 45%, transparent)"
              >
                <div class="flex items-center justify-between text-[0.8125rem]">
                  <span class="font-semibold text-[var(--ds-color-accent-text)]">
                    今日运势：{{ status.todayRecord.luckTier || getLuckTier(status.todayRecord.luckValue) }}<template v-if="status.todayRecord.luckValue != null">（{{ status.todayRecord.luckValue }}）</template>
                  </span>
                  <span class="ds-badge ds-badge--success">+{{ status.todayRecord.expAwarded ?? 15 }} EXP</span>
                </div>
                <p v-if="status.todayRecord.dailyQuote" class="text-[0.8125rem] leading-relaxed text-[var(--ds-color-text-2)]">
                  “{{ status.todayRecord.dailyQuote }}”
                </p>
              </div>
            </Transition>

            <Transition name="ds-expand">
              <div v-if="status?.recent?.length" class="flex flex-col gap-1.5">
                <div class="text-[0.75rem] text-[var(--ds-color-text-3)]">近期记录</div>
                <div class="flex flex-wrap gap-1.5">
                  <span
                    v-for="rec in status.recent"
                    :key="rec.checkinDate"
                    class="ds-badge ds-badge--brand tabular-nums"
                  >
                    {{ rec.checkinDate.slice(5) }}
                  </span>
                </div>
              </div>
            </Transition>

            <Transition name="ds-expand">
              <p
                v-if="errorMsg"
                role="alert"
                class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
                style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
              >
                {{ errorMsg }}
              </p>
            </Transition>

            <button
              type="button"
              class="ds-btn ds-btn--lg w-full"
              :class="status?.checkedInToday ? '' : 'ds-btn--primary'"
              :disabled="submitting || Boolean(status?.checkedInToday)"
              @click="handleCheckin"
            >
              {{ status?.checkedInToday ? '今日已签到' : submitting ? '签到中…' : '签到' }}
            </button>
          </div>
        </Transition>
      </div>
      </div>
    </Transition>
  </Teleport>
</template>
