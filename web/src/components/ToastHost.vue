<script setup lang="ts">
import { useSiteStore } from '@web/stores/site';
import IconSvg from './IconSvg.vue';

const site = useSiteStore();
</script>

<template>
  <Teleport to="body">
    <TransitionGroup
      name="ds-toast"
      tag="div"
      class="fixed top-[68px] right-4 z-[80] flex flex-col gap-2 max-w-[min(360px,calc(100vw-32px))] pointer-events-none"
    >
      <div
        v-for="t in site.toasts"
        :key="t.id"
        :role="t.type === 'error' ? 'alert' : 'status'"
        :aria-live="t.type === 'error' ? 'assertive' : 'polite'"
        class="ds-glass ds-toast-item pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-[var(--ds-radius-lg)] text-[0.8125rem]"
        :class="`ds-toast-item--${t.type}`"
      >
        <IconSvg
          :name="t.type === 'success' ? 'check' : t.type === 'error' || t.type === 'warning' ? 'alert' : 'shield'"
          :size="16"
        />
        <span class="flex-1 leading-snug">{{ t.message }}</span>
        <button
          type="button"
          class="w-7 h-7 rounded-full inline-flex items-center justify-center opacity-75 hover:opacity-100 cursor-pointer bg-transparent border-0 transition-opacity"
          aria-label="关闭提示"
          @click="site.dismissToast(t.id)"
        >
          <IconSvg name="x" :size="14" />
        </button>
      </div>
    </TransitionGroup>
  </Teleport>
</template>

<style scoped>
.ds-toast-item--info {
  color: var(--ds-color-text);
}
.ds-toast-item--error {
  background: var(--ds-color-danger-soft);
  background: color-mix(in srgb, var(--ds-color-danger-soft) 84%, transparent);
  border-color: var(--ds-color-danger);
  color: var(--ds-color-danger);
}
.ds-toast-item--success {
  background: var(--ds-color-success-soft);
  background: color-mix(in srgb, var(--ds-color-success-soft) 84%, transparent);
  border-color: var(--ds-color-success);
  color: var(--ds-color-success);
}
.ds-toast-item--warning {
  background: var(--ds-color-warning-soft);
  background: color-mix(in srgb, var(--ds-color-warning-soft) 84%, transparent);
  border-color: var(--ds-color-warning);
  color: var(--ds-color-warning);
}
</style>
