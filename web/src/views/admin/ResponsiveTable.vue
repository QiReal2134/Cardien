<script setup lang="ts" generic="Row extends { id: string | number }">
import { computed, onMounted, onUnmounted, ref } from 'vue';

const props = defineProps<{
  data: Row[];
  columns: Array<{ colKey: string; title: string; width?: number; minWidth?: number }>;
  loading: boolean;
  empty: string;
}>();
function valueOf(row: Row, key: string) {
  return row[key as keyof Row] ?? '—';
}
const container = ref<HTMLElement | null>(null);
const width = ref(0);
const compact = computed(() => width.value < Math.max(640,
  props.columns.reduce((sum, col) => sum + (col.width ?? col.minWidth ?? 120), 0)
));
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (!container.value) return;
  width.value = container.value.clientWidth;
  if (typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(([entry]) => {
    if (entry) width.value = entry.contentRect.width;
  });
  observer.observe(container.value);
});
onUnmounted(() => observer?.disconnect());
</script>

<template>
  <div ref="container" class="w-full min-w-0">
    <t-table v-if="!compact" row-key="id" :data="data" :columns="columns" :loading="loading"
      stripe hover :empty="empty">
      <template v-for="(_, name) in $slots" #[name]="cell">
        <slot :name="name" v-bind="cell" />
      </template>
    </t-table>
    <div v-else-if="loading || !data.length" class="py-8 text-center text-sm text-[var(--ds-color-text-3)]" role="status">
      {{ loading ? '加载中…' : empty }}
    </div>
    <div v-else>
      <article v-for="row in data" :key="row.id" class="p-3 rounded-[var(--ds-radius-control)] odd:bg-[var(--ds-color-surface-soft)]">
        <div class="flex flex-wrap gap-2 justify-between items-center">
          <div class="min-w-0 font-semibold wrap-anywhere">
            <slot :name="columns[0]!.colKey" :row="row">{{ valueOf(row, columns[0]!.colKey) }}</slot>
          </div>
          <div class="flex flex-wrap max-w-full gap-1" v-if="$slots.ops"><slot name="ops" :row="row" /></div>
        </div>
        <dl class="mt-2 grid gap-2 text-sm">
          <template v-for="column in columns.slice(1)" :key="column.colKey">
            <div v-if="column.colKey !== 'ops'" class="flex flex-wrap justify-between gap-x-3 gap-y-1">
              <dt class="text-[var(--ds-color-text-3)]">{{ column.title }}</dt>
              <dd class="min-w-0 max-w-full wrap-anywhere">
                <slot :name="column.colKey" :row="row">{{ valueOf(row, column.colKey) }}</slot>
              </dd>
            </div>
          </template>
        </dl>
      </article>
    </div>
  </div>
</template>
