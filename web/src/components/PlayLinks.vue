<script lang="ts">
export const playLinks = [
  { id: 'game', label: '游戏', to: '/game', icon: 'gamepad', match: (path: string) => path === '/game' },
  { id: 'toys', label: '玩具', to: '/toys', icon: 'sparkles', match: (path: string) => path === '/toys' || path.startsWith('/toys/') },
] as const;
</script>

<script setup lang="ts">
import { RouterLink } from 'vue-router';
import IconSvg from './IconSvg.vue';
</script>

<template>
  <nav aria-label="游戏与玩具" class="flex md:hidden items-center gap-1 -mr-2 text-sm text-[var(--ds-color-muted)]">
    <RouterLink
      v-for="link in playLinks"
      :key="link.id"
      :to="link.to"
      class="inline-flex min-h-11 items-center gap-1 px-2 whitespace-nowrap hover:text-[var(--ds-color-brand-text)] active:text-[var(--ds-color-brand-text)]"
    >
      <IconSvg :name="link.icon" :size="17" />
      {{ link.label }}
    </RouterLink>
  </nav>
</template>
