<script setup lang="ts">
import { computed, ref, toRef } from 'vue';
import { useModalA11y } from '@web/composables/useModalA11y';

const props = defineProps<{ visible: boolean; header: string }>();
const emit = defineEmits<{ 'update:visible': [visible: boolean] }>();
const body = ref<HTMLElement | null>(null);
// Include TDesign's header and footer in the focus loop. TDesign owns Escape
// so an open select popup can handle it before the dialog does.
const dialog = computed(() => body.value?.closest<HTMLElement>('.t-dialog') ?? null);
const initialFocus = computed(() => body.value?.querySelector<HTMLElement>(
  'input:not([type="hidden"]):not([disabled]), textarea:not([disabled])'
) ?? body.value);
useModalA11y(toRef(props, 'visible'), dialog, { initialFocus });
</script>

<template>
  <t-dialog placement="center" dialog-class-name="admin-edit-dialog" :visible="visible" :header="header" :lazy="false" role="dialog"
    :cancel-btn="{ variant: 'text' }"
    :aria-modal="visible || undefined" :aria-label="header"
    @update:visible="emit('update:visible', $event)">
    <div ref="body" tabindex="-1" :aria-label="header" role="group" class="admin-dialog-body">
      <slot />
    </div>
  </t-dialog>
</template>

<style scoped>
.admin-dialog-body {
  max-height: min(65dvh, max(140px, 100dvh - 200px));
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 3px;
}
</style>

<style>
.admin-edit-dialog.t-dialog {
  border: 0;
  border-radius: var(--ds-radius-lg);
  background: var(--ds-color-surface);
  box-shadow: none;
}
.admin-edit-dialog .t-dialog__header-content {
  font-size: var(--ds-text-lg);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.admin-edit-dialog .admin-field-label {
  margin-bottom: 6px;
  color: var(--ds-color-text-2);
  font-size: var(--ds-text-xs);
  font-weight: var(--td-font-weight-medium);
}
.admin-edit-dialog .t-dialog__footer { padding-top: 16px; }
@media (max-width: 767px) {
  .admin-edit-dialog.t-dialog { max-width: calc(100% - 24px); padding: 16px; }
}
</style>
