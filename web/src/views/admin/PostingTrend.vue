<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { AdminOverviewData } from '@web/api/client';

const props = defineProps<{ overview: AdminOverviewData | null; loading: boolean }>();
const period = ref<7 | 30>(7);
const selected = ref(0);
const monthly = computed(() => props.overview?.dailyTrend);
const days = computed(() => {
  const daily = monthly.value;
  if (daily?.length) return daily.slice(-period.value);
  return props.overview?.trend ?? [];
});
const peak = computed(() => Math.max(1, ...days.value.map(day => day.count)));
const total = computed(() => days.value.reduce((sum, day) => sum + day.count, 0));
const point = computed(() => days.value[selected.value]);
const pointLabel = computed(() => point.value ? point.value.date + '，' + point.value.count + ' 帖' : '');
const ticks = computed(() => days.value.length <= 7
  ? days.value
  : days.value.filter((_, i) => i === 0 || i === days.value.length - 1 || i % 6 === 0));

watch(days, list => {
  selected.value = Math.max(0, list.length - 1);
}, { immediate: true });

function previewDay(event: PointerEvent) {
  if (event.pointerType !== 'mouse' || event.buttons || !days.value.length) return;
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  if (!bounds.width) return;
  const index = Math.floor((event.clientX - bounds.left) / bounds.width * days.value.length);
  selected.value = Math.max(0, Math.min(index, days.value.length - 1));
}
</script>

<template>
  <t-card title="发帖趋势" :bordered="true" :loading="loading">
    <!-- TCard detects named slots on mount, before the overview request resolves. -->
    <template #actions>
      <div v-if="monthly && monthly.length >= 30" role="group" aria-label="趋势周期" class="periods">
        <button v-for="n in ([7, 30] as const)" :key="n" type="button" :aria-pressed="period === n"
          @click="period = n">{{ n }} 日</button>
      </div>
    </template>
    <div v-if="point" class="trend">
      <div class="trend-stats">
        <span>近 {{ days.length }} 日 <strong>{{ total }}</strong> 帖</span>
        <span>{{ point.date.slice(5) }} · {{ point.count }} 帖</span>
      </div>
      <div class="plot" :class="{ monthly: days.length > 7 }">
        <div v-for="(day, i) in days" :key="day.date" aria-hidden="true" class="day"
          :class="{ selected: i === selected }">
          <span v-if="days.length <= 7" class="value">{{ day.count }}</span>
          <span class="bar" :style="{ height: day.count ? `max(3px, ${day.count / peak * 79}%)` : '0' }" />
        </div>
        <input v-model.number="selected" type="range" min="0" :max="days.length - 1" step="1"
          aria-label="每日发帖量" :aria-valuetext="pointLabel" @pointermove="previewDay" />
      </div>
      <div class="ticks" :class="{ monthly: days.length > 7 }" aria-hidden="true">
        <span v-for="tick in ticks" :key="tick.date">{{ tick.date.slice(5) }}</span>
      </div>
      <ol class="sr-only" aria-label="每日发帖明细">
        <li v-for="day in days" :key="day.date">{{ day.date }}，{{ day.count }} 帖</li>
      </ol>
    </div>
    <div v-else class="empty">暂无趋势统计</div>
  </t-card>
</template>

<style scoped>
.periods { display: inline-flex; gap: 2px; }
.periods button {
  min-width: 48px;
  min-height: 32px;
  padding-inline: 8px;
  color: var(--ds-color-text-2);
  border-radius: var(--ds-radius-sm);
  font-size: var(--ds-text-xs);
  cursor: pointer;
}
.periods button:hover { background: var(--ds-color-surface-soft); }
.periods [aria-pressed="true"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
  font-weight: 600;
}
.trend, .empty {
  font-size: var(--ds-text-xs);
  color: var(--ds-color-text-2);
  font-variant-numeric: tabular-nums;
}
.empty { display: grid; place-items: center; min-height: 150px; }
.trend { display: grid; grid-template-rows: auto minmax(104px, 1fr) auto; height: 212px; gap: 6px; }
.trend-stats { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; }
.trend-stats strong { color: var(--ds-color-text); font-size: var(--ds-text-md); }
.trend-stats span:last-child { align-self: center; color: var(--ds-color-brand-text); }
.plot {
  position: relative;
  display: flex;
  border-bottom: 1px solid var(--ds-color-border-hover);
}
.plot::before {
  content: '';
  position: absolute;
  inset: 20% 0 40%;
  border-block: 1px dashed var(--ds-color-border);
  pointer-events: none;
}
.plot:focus-within { outline: 2px solid var(--ds-color-focus); outline-offset: 3px; }
.plot input {
  position: absolute;
  inset: 0;
  margin: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
  cursor: crosshair;
}
.day {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  gap: 4px;
  border-radius: 4px 4px 0 0;
}
.value { font-size: .75rem; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.bar {
  width: min(48%, 32px);
  border-radius: 4px 4px 0 0;
  background: var(--td-brand-color-4);
  background: color-mix(in srgb, var(--ds-color-brand-text) 66%, var(--ds-color-surface));
}
.monthly .bar { width: 68%; border-radius: 2px 2px 0 0; }
.day.selected { background: var(--ds-color-brand-soft); color: var(--ds-color-brand-strong); font-weight: 600; }
.selected .bar { background: var(--ds-color-brand); }
.ticks { display: flex; font-size: .75rem; }
.ticks span { flex: 1; text-align: center; }
.ticks.monthly { justify-content: space-between; }
.ticks.monthly span { flex: none; }
@container (max-width: 420px) {
  .trend { height: 176px; }
  .ticks { font-size: .6875rem; }
}
@media (max-width: 767px) {
  .periods button { min-height: 44px; }
}
</style>
