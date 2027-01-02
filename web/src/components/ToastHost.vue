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
      class="toast-stack fixed z-[80] flex flex-col items-end gap-2 pointer-events-none"
    >
      <div
        v-for="t in site.toasts"
        :key="t.id"
        :role="t.type === 'error' ? 'alert' : 'status'"
        :aria-live="t.type === 'error' ? 'assertive' : 'polite'"
        class="ds-toast-item flex items-center gap-2.5 rounded-[var(--ds-radius-md)]"
        :class="`ds-toast-item--${t.type}`"
      >
        <IconSvg
          :name="t.type === 'success' ? 'check' : t.type === 'error' || t.type === 'warning' ? 'alert' : 'shield'"
          :size="16"
        />
        <span class="min-w-0 leading-snug [overflow-wrap:anywhere]">{{ t.message }}</span>
        <button
          type="button"
          class="toast-close pointer-events-auto shrink-0 inline-flex items-center justify-center cursor-pointer"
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
.toast-stack {
  top: calc(var(--ds-topbar) + 12px);
  right: 20px;
  max-width: min(360px, calc(100vw - 32px));
}
.ds-toast-item {
  max-width: 100%;
  min-height: 44px;
  padding: 4px 4px 4px 14px;
  background: var(--ds-color-popover);
  color: var(--ds-color-text);
  font-size: var(--ds-text-sm);
}
.ds-toast-item--error { background: var(--ds-color-danger-soft); }
.ds-toast-item--success { background: var(--ds-color-success-soft); }
.ds-toast-item--warning { background: var(--ds-color-warning-soft); }
.ds-toast-item > svg { flex-shrink: 0; color: var(--ds-color-brand-text); }
.ds-toast-item--error > svg { color: var(--ds-color-danger); }
.ds-toast-item--success > svg { color: var(--ds-color-success); }
.ds-toast-item--warning > svg { color: var(--ds-color-warning); }
.toast-close {
  width: 32px;
  height: 32px;
  border-radius: var(--ds-radius-sm);
  color: var(--ds-color-text-3);
}
.toast-close:hover { background: var(--ds-color-surface-soft); color: var(--ds-color-text); }
@media (max-width: 767px) {
  .toast-stack {
    top: auto;
    bottom: calc(var(--ds-tabbar) + 12px + env(safe-area-inset-bottom));
    right: 16px;
    left: 16px;
    align-items: center;
    margin-inline: auto;
  }
  .ds-toast-item { padding-block: 0; padding-right: 0; }
  /* The message composer sits immediately above the phone navigation. */
  body:has(.message-workspace) .toast-stack {
    bottom: calc(var(--ds-tabbar) + 80px + env(safe-area-inset-bottom));
  }
  /* Keep the active form and its bottom actions clear of previous notifications. */
  body:has(.ds-modal--form) .toast-stack {
    top: calc(env(safe-area-inset-top) + var(--ds-space-1));
    bottom: auto;
  }
  .toast-close { width: 44px; height: 44px; }
  .ds-toast-item--success:has(~ .ds-toast-item--success) { display: none; }
}
</style>
