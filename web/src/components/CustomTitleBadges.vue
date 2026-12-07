<script setup lang="ts">
import type { CustomTitleBadge } from '@shared/levels';

withDefaults(
  defineProps<{
    titles?: CustomTitleBadge[] | null;
    size?: 'sm' | 'md';
  }>(),
  { titles: () => [], size: 'md' }
);
</script>

<template>
  <template v-if="titles && titles.length">
    <span
      v-for="t in titles"
      :key="t.id"
      class="ds-badge shrink-0"
      :class="size === 'sm' ? '!h-[18px] !text-[0.6875rem]' : ''"
      :style="{
        color: t.color,
        backgroundColor: `color-mix(in srgb, ${t.color} 14%, transparent)`,
        borderColor: `color-mix(in srgb, ${t.color} 36%, transparent)`,
      }"
    >
      {{ t.name }}
    </span>
  </template>
</template>
