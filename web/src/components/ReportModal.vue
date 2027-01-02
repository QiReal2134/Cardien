<script setup lang="ts">
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import {
  REPORT_REASON_CODES,
  REPORT_REASON_LABELS,
  type ReportReasonCode,
  type ReportTargetType,
} from '@shared/constants';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { useModalA11y } from '@web/composables/useModalA11y';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  open: boolean;
  targetType: ReportTargetType;
  targetId: string;
}>();

const emit = defineEmits<{
  close: [];
  submitted: [autoFolded: boolean];
}>();

const site = useSiteStore();
const reasonCode = ref<ReportReasonCode>('abuse');
const detail = ref('');
const submitting = ref(false);
const errorMsg = ref('');
const dialogRef = ref<HTMLElement | null>(null);
let session = 0;
onBeforeUnmount(() => { session++; });

const reasonLabels = computed(
  () => site.config.reportReasonLabels ?? REPORT_REASON_LABELS
);

useModalA11y(toRef(props, 'open'), dialogRef, {
  onClose: () => emit('close'),
});

watch(
  [() => props.open, () => props.targetType, () => props.targetId],
  ([open]) => {
    session++;
    submitting.value = false;
    if (open) {
      reasonCode.value = 'abuse';
      detail.value = '';
      errorMsg.value = '';
    }
  }
);

async function submit() {
  if (submitting.value || !props.open || !props.targetId) return;
  const current = session;
  submitting.value = true;
  errorMsg.value = '';
  try {
    const res = await api.submitReport({
      targetType: props.targetType,
      targetId: props.targetId,
      reasonCode: reasonCode.value,
      detail: detail.value.trim() || undefined,
    });
    if (session !== current || !props.open) return;
    site.notify(res.autoFolded ? '已举报，内容已折叠' : '已提交举报', 'success');
    emit('submitted', Boolean(res.autoFolded));
    emit('close');
  } catch (err) {
    if (session !== current || !props.open) return;
    errorMsg.value = err instanceof ApiError ? err.message : '提交举报失败，请稍后重试';
  } finally {
    if (session === current) submitting.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal" appear>
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="举报不当内容"
        @click.self="emit('close')"
      >
      <div ref="dialogRef" tabindex="-1" class="ds-modal ds-modal--form outline-none">
        <div class="ds-modal-header">
          <div class="flex items-center gap-2">
            <IconSvg name="flag" :size="18" class="text-[var(--ds-color-danger)]" />
            <h2>举报</h2>
          </div>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--icon" aria-label="关闭" @click="emit('close')">
            <IconSvg name="x" :size="18" />
          </button>
        </div>

        <form class="flex flex-col gap-3" :aria-busy="submitting" @submit.prevent="submit">
          <div class="ds-modal-fields">
            <fieldset class="flex flex-col gap-3 p-0 border-0 m-0 min-w-0" :disabled="submitting">
              <div class="reason-list" role="radiogroup" aria-label="举报原因">
                <label
                  v-for="code in REPORT_REASON_CODES"
                  :key="code"
                  class="flex items-center gap-2.5 max-md:min-h-11 px-3 py-2 cursor-pointer"
                >
                  <input v-model="reasonCode" type="radio" name="report-reason" :value="code" class="shrink-0 accent-[var(--ds-color-brand)]" />
                  <span>{{ reasonLabels[code] }}</span>
                </label>
              </div>

              <div class="flex flex-col gap-1">
                <label class="ds-label" for="report-detail">补充说明</label>
                <textarea
                  id="report-detail"
                  v-model="detail"
                  rows="3"
                  maxlength="500"
                  class="ds-textarea"
                  placeholder="补充说明"
                />
              </div>
            </fieldset>
          </div>

          <Transition name="ds-expand">
            <p v-if="errorMsg" role="alert" class="ds-form-error">{{ errorMsg }}</p>
          </Transition>

          <div class="flex justify-end gap-2 mt-1">
            <button type="button" class="ds-btn ds-btn--ghost" @click="emit('close')">取消</button>
            <button type="submit" class="ds-btn ds-btn--danger" :disabled="submitting">
              {{ submitting ? '提交中…' : '确认举报' }}
            </button>
          </div>
        </form>
      </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.reason-list {
  padding: 4px;
  background: var(--ds-color-surface-soft);
  border-radius: var(--ds-radius-md);
}
.reason-list label {
  color: var(--ds-color-text-2);
  border-radius: var(--ds-radius-control);
  font-size: var(--ds-text-sm);
  overflow-wrap: anywhere;
}
@media (hover: hover) {
  .reason-list label:hover { background: var(--ds-color-surface-sink); }
}
.reason-list label:has(:checked) {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
  font-weight: var(--td-font-weight-medium);
}
</style>
