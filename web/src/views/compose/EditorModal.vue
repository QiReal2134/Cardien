<script setup lang="ts">
import { computed, ref } from 'vue';
import IconSvg from '@web/components/IconSvg.vue';
import { useModalA11y } from '@web/composables/useModalA11y';

defineProps<{ title: string }>();
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLElement | null>(null);
const initialFocus = computed(() => dialog.value?.querySelector<HTMLElement>('[data-initial]') ?? dialog.value);
useModalA11y(ref(true), dialog, { onClose: () => emit('close'), initialFocus });
</script>

<template>
  <Teleport to="body">
    <div class="ds-modal-backdrop !z-[85]" @click.self="emit('close')">
      <section ref="dialog" class="ds-modal editor-modal" tabindex="-1" role="dialog"
        aria-modal="true" :aria-label="title" @keydown.stop>
        <header class="flex items-center justify-between mb-3">
          <h2 class="text-[1.0625rem] font-semibold">{{ title }}</h2>
          <button type="button" aria-label="关闭" class="editor-close" @click="emit('close')">
            <IconSvg name="x" :size="20" />
          </button>
        </header>
        <slot />
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.editor-modal { max-width: 500px; outline: none; }
.editor-close {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  margin: -8px -8px -8px 0;
  cursor: pointer;
  color: var(--ds-color-text-3);
  border-radius: var(--ds-radius-sm);
}
@media (hover: hover) {
  .editor-close:hover { color: var(--ds-color-text); background: var(--ds-color-surface-soft); }
}
.editor-close:active { background: var(--ds-color-surface-sink); }
@media (max-width: 767px) {
  .editor-modal { max-width: none; }
}
</style>
