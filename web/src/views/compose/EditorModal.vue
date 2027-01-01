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
          <h2 class="text-base font-semibold">{{ title }}</h2>
          <button type="button" aria-label="关闭" class="editor-close ds-btn ds-btn--ghost ds-btn--icon" @click="emit('close')">
            <IconSvg name="x" :size="20" />
          </button>
        </header>
        <slot />
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.editor-modal { --ds-modal-width: 500px; outline: none; }
.editor-close { margin: -4px -6px -4px 0; }
</style>
