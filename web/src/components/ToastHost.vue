<script setup lang="ts">
import { useSiteStore } from '@web/stores/site';
import IconSvg from './IconSvg.vue';

const site = useSiteStore();
</script>

<template>
  <Teleport to="body">
    <div
      v-if="site.toasts.length"
      class="fixed top-4 right-4 z-[80] flex flex-col gap-2 max-w-[min(360px,calc(100vw-32px))] pointer-events-none"
      role="status"
      aria-live="polite"
    >
      <div
        v-for="t in site.toasts"
        :key="t.id"
        :role="t.type === 'error' ? 'alert' : 'status'"
        :aria-live="t.type === 'error' ? 'assertive' : 'polite'"
        class="pointer-events-auto flex items-center gap-2.5 px-3.5 py-2.5 rounded-[var(--ds-radius-lg)] border text-[0.8125rem] shadow-[var(--ds-shadow-pop)]"
        :style="{
          background:
            t.type === 'error'
              ? 'var(--ds-color-danger-soft)'
              : t.type === 'success'
                ? 'var(--ds-color-success-soft)'
                : t.type === 'warning'
                  ? 'var(--ds-color-warning-soft)'
                  : 'var(--ds-color-surface)',
          borderColor:
            t.type === 'error'
              ? 'var(--ds-color-danger)'
              : t.type === 'success'
                ? 'var(--ds-color-success)'
                : t.type === 'warning'
                  ? 'var(--ds-color-warning)'
                  : 'var(--ds-color-border)',
          color:
            t.type === 'error'
              ? 'var(--ds-color-danger)'
              : t.type === 'success'
                ? 'var(--ds-color-success)'
                : t.type === 'warning'
                  ? 'var(--ds-color-warning)'
                  : 'var(--ds-color-text)',
        }"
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
    </div>
  </Teleport>
</template>
