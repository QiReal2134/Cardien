<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { clampLevel } from '@shared/levels';
import { resolveAdaptiveNameColor } from '@web/utils/format';
import { sanitizeUrl } from '@web/utils/text';

const props = withDefaults(
  defineProps<{
    name?: string | null;
    avatarUrl?: string | null;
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
    avatarUrl: null,
    role: 'user',
    level: 1,
    nameColor: null,
    anonymous: false,
    ghost: false,
    size: 'md',
    showLevel: false,
  }
);

const imgError = ref(false);
watch(
  () => props.avatarUrl,
  () => {
    imgError.value = false;
  }
);

const safeAvatarUrl = computed(() => sanitizeUrl(props.avatarUrl || '', true));

const showImage = computed(
  () => !props.ghost && !props.anonymous && Boolean(safeAvatarUrl.value) && !imgError.value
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
  if (showImage.value || props.ghost || props.anonymous) return null;
  if (props.showLevel) return resolveAdaptiveNameColor(props.nameColor, props.role, safeLevel.value) ?? null;
  // Keep the same initials recognizable across the feed, detail and replies.
  let hash = 0;
  for (const char of props.name?.trim() || '') hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  const tint = ['#6380ab', '#b67b4e', '#498977', '#9072a3', '#a6606a'][hash % 5];
  return `color-mix(in srgb, ${tint} 60%, var(--ds-color-text))`;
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
      <img
        v-if="showImage"
        :src="safeAvatarUrl"
        alt=""
        class="av-img"
        loading="lazy"
        decoding="async"
        referrerpolicy="no-referrer"
        @error="imgError = true"
      />
      <template v-else>{{ initialChar }}</template>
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
