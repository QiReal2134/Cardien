<script setup lang="ts">
import { computed, ref, toRef } from 'vue';
import { useModalA11y } from '@web/composables/useModalA11y';
import { renderSafeMarkdown } from '@web/utils/markdown';
import IconSvg from './IconSvg.vue';
import privacyRaw from '../../../docs/privacy-policy.md?raw';
import guidelinesRaw from '../../../docs/community-guidelines.md?raw';

export type LegalDocKey = 'privacy' | 'guidelines';

const props = defineProps<{
  open: boolean;
  doc: LegalDocKey;
}>();

const emit = defineEmits<{ close: [] }>();

const dialogRef = ref<HTMLElement | null>(null);

useModalA11y(toRef(props, 'open'), dialogRef, {
  onClose: () => emit('close'),
});

const docs: Record<LegalDocKey, { title: string; markdown: string }> = {
  privacy: { title: '隐私政策', markdown: privacyRaw },
  guidelines: { title: '社区公约', markdown: guidelinesRaw },
};

const current = computed(() => docs[props.doc] ?? docs.privacy);
const html = computed(() => renderSafeMarkdown(current.value.markdown));
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal" appear>
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="current.title"
        @click.self="emit('close')"
      >
        <div ref="dialogRef" tabindex="-1" class="ds-modal legal-modal outline-none">
          <div class="flex items-center justify-between gap-2 mb-3">
            <h2 class="text-[1rem] font-semibold text-[var(--ds-color-text)] leading-tight">
              {{ current.title }}
            </h2>
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm !px-1.5"
              aria-label="关闭"
              @click="emit('close')"
            >
              <IconSvg name="x" :size="18" />
            </button>
          </div>

          <div class="md-prose text-[0.8125rem] leading-relaxed" v-html="html" />

          <div class="flex justify-end mt-4">
            <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="emit('close')">
              关闭
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.legal-modal {
  max-width: 680px;
}

@media (max-width: 767px) {
  .legal-modal {
    max-width: none;
  }
}
</style>
