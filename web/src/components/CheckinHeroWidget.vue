<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { api, ApiError, type CheckinStatusData } from '@web/api/client';
import { getLuckTier } from '@shared/levels';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { resolveAdaptiveNameColor } from '@web/utils/format';
import IconSvg from '@web/components/IconSvg.vue';

const auth = useAuthStore();
const site = useSiteStore();

const status = ref<CheckinStatusData | null>(null);
const submitting = ref(false);

const CN_MONTHS = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
const CN_WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const BIG_MONTHS = new Set([1, 3, 5, 7, 8, 10, 12]);

const shanghaiDate = computed(() => {
  const now = new Date(Date.now() + 8 * 3600_000);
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
const checkedInToday = computed(() => Boolean(status.value?.checkedInToday));
const luckTierLabel = computed(() => {
  const rec = status.value?.todayRecord;
  if (!rec) return '';
  return rec.luckTier || getLuckTier(rec.luckValue);
});

async function loadStatus() {
  if (!auth.isLoggedIn) {
    status.value = null;
    return;
  }
  try {
    status.value = await api.getCheckinStatus();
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
    auth.updateLocalExpLevel({
      exp: res.exp,
      level: res.level,
      checkinStreak: res.streak,
      totalCheckins: res.totalCheckins,
    });
    status.value = {
      checkedInToday: true,
      streak: res.streak,
      totalCheckins: res.totalCheckins,
      todayRecord: {
        checkinDate: new Date().toISOString().slice(0, 10),
        expAwarded: res.expAwarded,
        luckValue: res.luckValue,
        luckTier: res.luckTier || getLuckTier(res.luckValue),
        dailyQuote: res.dailyQuote,
      },
    };
    site.notify(`+${res.expAwarded} EXP ${res.luckTier || getLuckTier(res.luckValue)}`, 'success');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '打卡失败', 'error');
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
});
</script>

<template>
  <div class="flex flex-col items-center justify-center text-center gap-3 py-1">
    <!-- Welcome Line -->
    <div class="inline-flex items-center justify-center gap-1.5 text-[1.125rem] font-semibold tracking-tight text-[var(--ds-color-text)] truncate max-w-full">
      <template v-if="auth.isLoggedIn && auth.user">
        <span>欢迎回来，</span>
        <span :style="userNameColor ? { color: userNameColor } : undefined">{{ auth.user.name }}</span>
        <IconSvg name="verified" :size="16" class="text-[var(--ds-cal-ink)] shrink-0" />
      </template>
      <template v-else>
        <span>欢迎来到 {{ site.config.siteName }}</span>
      </template>
    </div>

    <!-- Luogu-Style Big Green Calendar Centerpiece (Asia/Shanghai) -->
    <div class="cal-display inline-flex items-center justify-center gap-3 my-1 select-none">
      <span class="cal-vertical">{{ shanghaiDate.monthLabel }}</span>
      <span class="cal-day tabular-nums">{{ shanghaiDate.dayStr }}</span>
      <span class="cal-vertical">{{ shanghaiDate.weekdayLabel }}</span>
    </div>

    <!-- Checked-in State: Luck + Quote + Streak -->
    <div v-if="auth.isLoggedIn && checkedInToday" class="flex flex-col items-center gap-1.5 max-w-[260px]">
      <div v-if="luckTierLabel" class="text-[1rem] font-semibold text-[var(--ds-fortune-color)]">
        § {{ luckTierLabel }} §
      </div>
      <p
        v-if="status?.todayRecord?.dailyQuote"
        class="text-[0.75rem] leading-relaxed text-[var(--ds-color-text-3)] line-clamp-2"
      >
        {{ status.todayRecord.dailyQuote }}
      </p>
      <div class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
        已打卡 连续 {{ streakCount }} 天
      </div>
    </div>

    <!-- Unchecked State: Optional Streak + Crisp Orange CTA Button -->
    <div v-else class="flex flex-col items-center gap-2.5">
      <div v-if="auth.isLoggedIn && streakCount > 0" class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
        连续打卡 {{ streakCount }} 天
      </div>
      <button
        type="button"
        class="checkin-cta"
        :disabled="submitting"
        @click="handleCheckin"
      >
        {{ submitting ? '打卡中…' : '点击打卡' }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.cal-display {
  color: var(--ds-cal-ink);
}
.cal-vertical {
  writing-mode: vertical-rl;
  font-size: 1rem;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: 0.12em;
}
.cal-day {
  font-size: 4.5rem;
  font-weight: 700;
  line-height: 1;
  letter-spacing: -0.03em;
}
.checkin-cta {
  height: 38px;
  padding: 0 28px;
  border: 0;
  border-radius: var(--ds-radius-md);
  background: var(--ds-checkin-bg);
  color: var(--ds-color-on-brand);
  font-size: var(--ds-text-base);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(184, 86, 0, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.22);
  cursor: pointer;
  transition: background-color var(--dur-fast) var(--ds-ease), transform var(--dur-fast) var(--ease-out);
}
.checkin-cta:hover:not(:disabled) {
  background: var(--ds-checkin-bg-hover);
}
.checkin-cta:active:not(:disabled) {
  transform: scale(0.97);
}
.checkin-cta:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
</style>
