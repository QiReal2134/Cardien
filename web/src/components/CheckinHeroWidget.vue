<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { api, ApiError, type CheckinStatusData } from '@web/api/client';
import { getLuckTier, getShanghaiDateKey } from '@shared/levels';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { resolveAdaptiveNameColor } from '@web/utils/format';

const auth = useAuthStore();
const site = useSiteStore();

const status = ref<CheckinStatusData | null>(null);
const submitting = ref(false);

const CN_MONTHS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const CN_WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const BIG_MONTHS = new Set([1, 3, 5, 7, 8, 10, 12]);

const nowMs = ref(Date.now());
let lastDateKey = getShanghaiDateKey(new Date(nowMs.value));
let midnightTimer: number | null = null;

function scheduleMidnightRollover() {
  if (typeof window === 'undefined') return;
  if (midnightTimer !== null) {
    window.clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  const shanghaiNowMs = Date.now() + 8 * 3600_000;
  const msInDay = 86_400_000;
  const msUntilNextMidnight = msInDay - (shanghaiNowMs % msInDay) + 1500;
  midnightTimer = window.setTimeout(() => {
    refreshDateRollover();
    scheduleMidnightRollover();
  }, msUntilNextMidnight);
}

function refreshDateRollover() {
  const cur = Date.now();
  nowMs.value = cur;
  const nextKey = getShanghaiDateKey(new Date(cur));
  if (nextKey !== lastDateKey) {
    lastDateKey = nextKey;
    if (auth.isLoggedIn) {
      auth.updateLocalExpLevel({
        checkedInToday: false,
        todayLuck: null,
        todayLuckTier: '',
        dailyQuote: null,
      });
      void loadStatus(true);
    }
  }
}

function onVisibilityChange() {
  if (!document.hidden) {
    refreshDateRollover();
    scheduleMidnightRollover();
  }
}

const shanghaiDate = computed(() => {
  const now = new Date(nowMs.value + 8 * 3600_000);
  const monthNum = now.getUTCMonth() + 1;
  const dayNum = now.getUTCDate();
  const weekdayNum = now.getUTCDay();
  const monthSuffix = BIG_MONTHS.has(monthNum) ? '大' : '小';
  return {
    monthLabel: `${CN_MONTHS[monthNum - 1] ?? monthNum}月${monthSuffix}`,
    dayStr: String(dayNum).padStart(2, '0'),
    weekdayLabel: CN_WEEKDAYS[weekdayNum] ?? '',
  };
});

const userNameColor = computed(() => {
  if (!auth.user) return undefined;
  return resolveAdaptiveNameColor(auth.user.nameColor, auth.user.role, auth.user.level);
});

const streakCount = computed(() => status.value?.streak ?? auth.user?.checkinStreak ?? 0);
const checkedInToday = computed(() =>
  status.value !== null ? Boolean(status.value.checkedInToday) : Boolean(auth.user?.checkedInToday)
);
const luckTierLabel = computed(() => {
  const rec = status.value?.todayRecord;
  if (rec) return rec.luckTier || getLuckTier(rec.luckValue);
  if (auth.user?.todayLuckTier) return auth.user.todayLuckTier;
  if (auth.user?.todayLuck !== null && auth.user?.todayLuck !== undefined) {
    return getLuckTier(auth.user.todayLuck);
  }
  return '';
});
const todayQuote = computed(() => status.value?.todayRecord?.dailyQuote ?? auth.user?.dailyQuote ?? '');

async function loadStatus(force = false) {
  if (!auth.isLoggedIn || !auth.user) {
    status.value = null;
    return;
  }
  /* 优先复用 /api/bootstrap 下发的签到状态，避免首页重复请求 /api/checkin/status */
  if (!force && typeof auth.user.checkedInToday === 'boolean') {
    status.value = {
      checkedInToday: auth.user.checkedInToday,
      streak: auth.user.checkinStreak ?? 0,
      totalCheckins: auth.user.totalCheckins ?? 0,
      todayRecord: auth.user.checkedInToday
        ? {
            checkinDate: auth.user.lastCheckinDate || '',
            luckValue: auth.user.todayLuck ?? undefined,
            luckTier: auth.user.todayLuckTier || undefined,
            dailyQuote: auth.user.dailyQuote || undefined,
          }
        : null,
    };
    return;
  }
  try {
    const fresh = await api.getCheckinStatus();
    status.value = fresh;
    if (fresh.checkedInToday) {
      auth.updateLocalExpLevel({
        checkedInToday: true,
        checkinStreak: fresh.streak,
        totalCheckins: fresh.totalCheckins,
        todayLuck: fresh.todayRecord?.luckValue ?? null,
        todayLuckTier: fresh.todayRecord?.luckTier || getLuckTier(fresh.todayRecord?.luckValue),
        dailyQuote: fresh.todayRecord?.dailyQuote ?? null,
      });
    }
  } catch {
    // ignore transient fetch errors
  }
}

async function handleCheckin() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (submitting.value || checkedInToday.value) return;
  submitting.value = true;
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
    status.value = {
      checkedInToday: true,
      streak: res.streak,
      totalCheckins: res.totalCheckins,
      todayRecord: {
        checkinDate: getShanghaiDateKey(),
        expAwarded: res.expAwarded,
        luckValue: res.luckValue,
        luckTier: resolvedLuckTier,
        dailyQuote: res.dailyQuote,
      },
    };
    site.notify(`+${res.expAwarded} EXP ${resolvedLuckTier}`, 'success');
  } catch (err) {
    if (err instanceof ApiError && (err.status === 409 || err.code === 'ALREADY_CHECKED_IN')) {
      void loadStatus(true);
      site.notify(err.message || '今日已打卡', 'info');
    } else {
      site.notify(err instanceof ApiError ? err.message : '打卡失败', 'error');
    }
  } finally {
    submitting.value = false;
  }
}

watch(
  () => auth.isLoggedIn,
  () => {
    void loadStatus();
  }
);

onMounted(() => {
  void loadStatus();
  scheduleMidnightRollover();
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  if (midnightTimer !== null) {
    window.clearTimeout(midnightTimer);
    midnightTimer = null;
  }
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <section class="ds-card flex items-center justify-between gap-3 px-4 py-3 lg:py-4" aria-label="每日打卡">
    <div class="cal-display flex items-center gap-1.5 shrink-0 select-none">
      <span class="cal-vertical">{{ shanghaiDate.monthLabel }}</span>
      <span class="cal-day tabular-nums">{{ shanghaiDate.dayStr }}</span>
      <span class="cal-vertical">{{ shanghaiDate.weekdayLabel }}</span>
    </div>
    <div class="min-w-0 text-right text-[var(--ds-color-text-3)] text-[0.8125rem]" aria-live="polite">
      <template v-if="auth.isLoggedIn && checkedInToday">
        <div class="font-semibold text-[var(--ds-color-text)]">
          <span v-if="luckTierLabel" class="mr-1 text-[var(--ds-fortune-color)]">{{ luckTierLabel }}</span>
          已打卡
        </div>
        <p>连续 {{ streakCount }} 天</p>
        <p v-if="todayQuote" class="mt-1 text-xs line-clamp-2 break-words">{{ todayQuote }}</p>
      </template>
      <template v-else>
        <div v-if="auth.user" class="mb-1.5 truncate">
          <span v-if="streakCount > 0">连续打卡 {{ streakCount }} 天</span>
          <span v-else :style="{ color: userNameColor }">{{ auth.user.name }}</span>
        </div>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="submitting" @click="handleCheckin">
          {{ submitting ? '打卡中…' : '打卡' }}
        </button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.cal-vertical {
  writing-mode: vertical-rl;
  font-size: 0.75rem;
  line-height: 1.15;
  letter-spacing: 0.06em;
}
.cal-day {
  font-size: 2.625rem;
  font-weight: 600;
  line-height: 1;
  color: var(--ds-color-brand-text);
}
</style>
