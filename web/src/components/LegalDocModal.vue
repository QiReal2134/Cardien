<script setup lang="ts">
import { ref, toRef } from 'vue';
import { useModalA11y } from '@web/composables/useModalA11y';
import LegalReader from './LegalReader.vue';
import IconSvg from './IconSvg.vue';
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

</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal" appear>
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        :aria-label="doc === 'privacy' ? '隐私政策' : '社区公约'"
        @click.self="emit('close')"
      >
        <div ref="dialogRef" tabindex="-1" class="ds-modal legal-modal outline-none">
          <LegalReader :doc="doc" compact>
            <button type="button" class="close-legal" aria-label="关闭" @click="emit('close')">
              <IconSvg name="x" :size="20" />
            </button>
          </LegalReader>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.ds-modal.legal-modal {
  max-width: 760px;
  max-height: min(90dvh, 900px);
  padding: 0;
  overscroll-behavior: contain;
}
.close-legal {
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  cursor: pointer;
  color: var(--ds-color-text-2);
}
.close-legal:hover { color: var(--ds-color-brand-text); }
</style>
