<script setup lang="ts">
import { computed, ref } from 'vue';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { useModalA11y } from '@web/composables/useModalA11y';
import IconSvg from './IconSvg.vue';

const dialogRef = ref<HTMLElement | null>(null);
const cancelBtnRef = ref<HTMLButtonElement | null>(null);
const isOpen = computed(() => confirmState.open);

useModalA11y(isOpen, dialogRef, {
  onClose: () => resolveConfirm(false),
  initialFocus: cancelBtnRef,
});
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal">
      <div
        v-if="confirmState.open"
        class="ds-modal-backdrop !z-[90]"
        role="alertdialog"
        aria-modal="true"
        :aria-label="confirmState.title"
        aria-describedby="confirm-modal-desc"
        @click.self="resolveConfirm(false)"
      >
      <div ref="dialogRef" tabindex="-1" class="ds-modal [--ds-modal-width:400px] outline-none">
        <div class="flex items-start gap-3">
          <div
            class="w-9 h-9 rounded-full flex items-center justify-center shrink-0 mt-0.5"
            :style="{
              background: confirmState.danger ? 'var(--ds-color-danger-soft)' : 'var(--ds-color-brand-soft)',
              color: confirmState.danger ? 'var(--ds-color-danger)' : 'var(--ds-color-brand-text)',
            }"
          >
            <IconSvg name="alert" :size="18" />
          </div>
          <div class="flex-1 min-w-0">
            <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] leading-snug">
              {{ confirmState.title }}
            </h2>
            <p id="confirm-modal-desc" class="mt-1.5 text-[0.875rem] leading-relaxed text-[var(--ds-color-text-2)]">
              {{ confirmState.message }}
            </p>
          </div>
        </div>

        <div class="mt-5 flex flex-wrap items-center justify-end gap-2">
          <button
            ref="cancelBtnRef"
            type="button"
            class="ds-btn ds-btn--ghost"
            @click="resolveConfirm(false)"
          >
            {{ confirmState.cancelText }}
          </button>
          <button
            type="button"
            class="ds-btn"
            :class="confirmState.danger ? 'ds-btn--danger' : 'ds-btn--primary'"
            @click="resolveConfirm(true)"
          >
            {{ confirmState.confirmText }}
          </button>
        </div>
      </div>
      </div>
    </Transition>
  </Teleport>
</template>
