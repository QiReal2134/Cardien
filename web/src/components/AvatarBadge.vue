<script setup lang="ts">
import { computed } from 'vue';
import { clampLevel } from '@shared/levels';
import { resolveAdaptiveNameColor } from '@web/utils/format';

const props = withDefaults(
  defineProps<{
    name?: string | null;
    role?: string | null;
    level?: number | null;
    nameColor?: string | null;
    anonymous?: boolean;
    ghost?: boolean;
    size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
    showLevel?: boolean;
  }>(),
  {
    name: '',
    role: 'user',
    level: 1,
    nameColor: null,
    anonymous: false,
    ghost: false,
    size: 'md',
    showLevel: false,
  }
);

const safeLevel = computed(() => clampLevel(props.level));

const initialChar = computed(() => {
  if (props.ghost) return '';
  if (props.anonymous) return '匿';
  const trimmed = String(props.name || '').trim();
  if (!trimmed) return '同';
  return Array.from(trimmed)[0]?.toUpperCase() || '同';
});

const toneColor = computed(() => {
  if (props.ghost || props.anonymous) return null;
  return resolveAdaptiveNameColor(props.nameColor, props.role, safeLevel.value) ?? null;
});
</script>

<template>
  <span :class="showLevel && !anonymous && !ghost ? 'av-wrap' : 'inline-flex flex-none'">
    <span
      class="av"
      :class="[
        `av--${size}`,
        { 'av--anon': anonymous && !ghost, 'av--ghost': ghost },
      ]"
      :data-tone="toneColor ? '1' : undefined"
      :style="toneColor ? { '--av-color': toneColor } : undefined"
      aria-hidden="true"
    >
      {{ initialChar }}
    </span>
    <span
      v-if="showLevel && !anonymous && !ghost"
      class="av-lv"
      :class="`av-lv--lv${safeLevel}`"
    >
      Lv{{ safeLevel }}
    </span>
  </span>
</template>
