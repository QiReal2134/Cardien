<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue';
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

const reasonLabels = computed(
  () => site.config.reportReasonLabels ?? REPORT_REASON_LABELS
);

useModalA11y(toRef(props, 'open'), dialogRef, {
  onClose: () => emit('close'),
});

watch(
  () => props.open,
  (val) => {
    if (val) {
      reasonCode.value = 'abuse';
      detail.value = '';
      errorMsg.value = '';
    }
  }
);

async function submit() {
  if (submitting.value || !props.targetId) return;
  submitting.value = true;
  errorMsg.value = '';
  try {
    const res = await api.submitReport({
      targetType: props.targetType,
      targetId: props.targetId,
      reasonCode: reasonCode.value,
      detail: detail.value.trim() || undefined,
    });
    site.notify(res.autoFolded ? '已举报，内容已折叠' : '已提交举报', 'success');
    emit('submitted', Boolean(res.autoFolded));
    emit('close');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '提交举报失败，请稍后重试';
  } finally {
    submitting.value = false;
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
        <div class="flex items-center justify-between gap-2 mb-3">
          <div class="flex items-center gap-2">
            <IconSvg name="flag" :size="18" class="text-[var(--ds-color-danger)]" />
            <h2 class="text-[1rem] font-semibold">举报</h2>
          </div>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--icon" aria-label="关闭" @click="emit('close')">
            <IconSvg name="x" :size="18" />
          </button>
        </div>

        <form class="flex flex-col gap-3" @submit.prevent="submit">
          <div class="ds-modal-fields flex flex-col gap-3">
            <div class="reason-list" role="group" aria-label="举报原因">
              <label
                v-for="code in REPORT_REASON_CODES"
                :key="code"
                class="flex items-center gap-2.5 max-md:min-h-11 px-3 py-2 cursor-pointer"
              >
                <input v-model="reasonCode" type="radio" :value="code" class="shrink-0 accent-[var(--ds-color-brand)]" />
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
          </div>

          <Transition name="ds-expand">
            <p
              v-if="errorMsg"
              role="alert"
              class="px-3 py-2 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
              style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
            >
              {{ errorMsg }}
            </p>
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
  background: var(--ds-color-surface);
  box-shadow: inset 0 0 0 1px var(--ds-color-border);
  font-weight: var(--td-font-weight-medium);
}
</style>
