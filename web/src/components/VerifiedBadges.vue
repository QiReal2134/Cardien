<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    role?: string | null;
    isVerified?: boolean | null;
    anonymous?: boolean;
    size?: 'xs' | 'sm' | 'md';
  }>(),
  {
    role: null,
    isVerified: false,
    anonymous: false,
    size: 'sm',
  },
);

const pxSize = computed(() => {
  if (props.size === 'xs') return 14;
  if (props.size === 'md') return 18;
  return 16;
});

interface BadgeItem {
  key: string;
  color: string;
  label: string;
}

const badges = computed<BadgeItem[]>(() => {
  if (props.anonymous) return [];
  const list: BadgeItem[] = [];
  if (props.role === 'super_admin') {
    list.push({ key: 'super_admin', color: '#1D9BF0', label: '站长 (SuperAdmin)' });
  } else if (props.role === 'admin') {
    list.push({ key: 'admin', color: '#E53935', label: '管理员 (Admin)' });
  }
  if (props.isVerified) {
    list.push({ key: 'verified', color: '#F5A623', label: '用户认证' });
  }
  return list;
});
</script>

<template>
  <template v-for="b in badges" :key="b.key">
    <span
      class="inline-flex items-center justify-center shrink-0 align-middle"
      :title="b.label"
      :aria-label="b.label"
      role="img"
    >
      <svg
        :width="pxSize"
        :height="pxSize"
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        aria-hidden="true"
      >
        <path
          d="M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81c-.66-1.31-1.91-2.19-3.34-2.19s-2.67.88-3.33 2.19c-1.4-.46-2.91-.2-3.92.81s-1.26 2.52-.8 3.91c-1.31.67-2.2 1.91-2.2 3.34s.89 2.67 2.2 3.34c-.46 1.39-.21 2.9.8 3.91s2.52 1.26 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.68-.88 3.34-2.19c1.39.45 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34z"
          :fill="b.color"
        />
        <path
          d="M10.4 15.6l-3.1-3.1 1.3-1.3 1.8 1.8 4.9-4.9 1.3 1.3-6.2 6.2z"
          :fill="b.key === 'verified' ? '#472b00' : '#fff'"
        />
      </svg>
    </span>
  </template>
</template>
