<script setup lang="ts">
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useRoute } from 'vue-router';
import { feedbackPage } from '@shared/feedback-page';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_LIMITS,
  type FeedbackCategory,
} from '@shared/constants';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
import { useFieldError } from '@web/composables/useFieldError';
import { useModalA11y } from '@web/composables/useModalA11y';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  close: [];
  submitted: [issueId: string];
}>();

const route = useRoute();
const page = computed(() => feedbackPage(route.path));
let session = 0;
let retryPending = false;
onBeforeUnmount(() => { session++; });
const site = useSiteStore();

const category = ref<FeedbackCategory>('bug');
const title = ref('');
const content = ref('');
const includePageUrl = ref(true);
const contact = ref('');
const submitting = ref(false);
const { error: errorMsg, invalidId, field, fail, clearError } = useFieldError('feedback-error');
const dialogRef = ref<HTMLElement | null>(null);

const categoryLabels = computed(
  () => site.config.feedbackCategoryLabels ?? FEEDBACK_CATEGORY_LABELS
);

useModalA11y(toRef(props, 'open'), dialogRef, {
  onClose: () => emit('close'),
});

watch(
  () => props.open,
  (val) => {
    session++;
    submitting.value = false;
    if (val && !retryPending) {
      category.value = 'bug';
      title.value = '';
      content.value = '';
      includePageUrl.value = true;
      contact.value = '';
      clearError();
    }
  }
);

async function submit() {
  if (submitting.value) return;
  const cleanTitle = title.value.trim();
  const cleanContent = content.value.trim();
  if (cleanTitle.length < FEEDBACK_LIMITS.TITLE_MIN) {
    return fail('feedback-title', `标题至少 ${FEEDBACK_LIMITS.TITLE_MIN} 个字`);
  }
  if (cleanContent.length < FEEDBACK_LIMITS.CONTENT_MIN) {
    return fail('feedback-content', `问题描述至少 ${FEEDBACK_LIMITS.CONTENT_MIN} 个字`);
  }

  const current = session;
  retryPending = false;
  submitting.value = true;
  clearError();
  try {
    const res = await api.submitFeedback({
      category: category.value,
      title: cleanTitle,
      content: cleanContent,
      pageUrl: includePageUrl.value ? page.value : undefined,
      contact: contact.value.trim() || undefined,
    });
    if (session !== current || !props.open) return;
    if (!res.deliveredCount) {
      retryPending = true;
      errorMsg.value = '反馈未送达，请稍后重试';
      return;
    }
    site.notify(res.message || '反馈已发送', 'success');
    emit('submitted', res.issueId);
    emit('close');
  } catch (err) {
    if (session !== current || !props.open) return;
    retryPending = true;
    errorMsg.value = err instanceof ApiError ? err.message : '提交反馈失败，请稍后重试';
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
        aria-label="快捷问题反馈"
        @click.self="emit('close')"
      >
        <div ref="dialogRef" tabindex="-1" class="ds-modal ds-modal--form outline-none">
          <div class="ds-modal-header">
            <div class="flex items-center gap-2">
              <IconSvg name="bug" :size="18" class="text-[var(--ds-color-brand)]" />
              <h2>快捷问题反馈</h2>
            </div>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--icon" aria-label="关闭" @click="emit('close')">
              <IconSvg name="x" :size="18" />
            </button>
          </div>

          <form class="flex flex-col gap-3" :aria-busy="submitting" novalidate @submit.prevent="submit">
            <div class="ds-modal-fields">
              <fieldset class="flex flex-col gap-3 p-0 border-0 m-0 min-w-0" :disabled="submitting">
                <div class="ds-segment feedback-categories" role="group" aria-label="反馈类型">
                  <button
                    v-for="cat in FEEDBACK_CATEGORIES"
                    :key="cat"
                    type="button"
                    :aria-pressed="category === cat"
                    @click="category = cat"
                  >
                    {{ categoryLabels[cat] }}
                  </button>
                </div>

                <div class="flex flex-col gap-1">
                  <label class="ds-label" for="feedback-title">问题标题</label>
                  <input
                    v-bind="field('feedback-title')"
                    v-model="title"
                    type="text"
                    :maxlength="FEEDBACK_LIMITS.TITLE_MAX"
                    class="ds-input"
                    placeholder="问题标题"
                    required
                  />
                  <p v-if="invalidId === 'feedback-title'" id="feedback-error" role="alert" class="ds-field-error">{{ errorMsg }}</p>
                </div>

                <div class="flex flex-col gap-1">
                  <div class="flex items-center justify-between">
                    <label class="ds-label" for="feedback-content">详细描述</label>
                    <span class="text-xs text-[var(--ds-color-text-3)] tabular-nums">
                      {{ content.length }}/{{ FEEDBACK_LIMITS.CONTENT_MAX }}
                    </span>
                  </div>
                  <textarea
                    v-bind="field('feedback-content')"
                    v-model="content"
                    rows="4"
                    :maxlength="FEEDBACK_LIMITS.CONTENT_MAX"
                    class="ds-textarea"
                    placeholder="问题描述"
                    required
                  />
                  <p v-if="invalidId === 'feedback-content'" id="feedback-error" role="alert" class="ds-field-error">{{ errorMsg }}</p>
                </div>

                <div class="flex flex-col gap-1">
                  <label class="ds-label" for="feedback-contact">联系方式</label>
                  <input
                    id="feedback-contact"
                    v-model="contact"
                    type="text"
                    :maxlength="FEEDBACK_LIMITS.CONTACT_MAX"
                    class="ds-input"
                    placeholder="QQ / 邮箱 / 微信"
                  />
                </div>

                <label v-if="page" class="inline-flex items-center gap-2 max-md:min-h-11 text-xs text-[var(--ds-color-text-3)] cursor-pointer select-none">
                  <input v-model="includePageUrl" type="checkbox" class="accent-[var(--ds-color-brand)]" />
                  <span class="[overflow-wrap:anywhere]">附带页面来源（<code>{{ page }}</code>）</span>
                </label>
              </fieldset>
            </div>

            <Transition name="ds-expand">
              <p v-if="errorMsg && !invalidId" role="alert" class="ds-form-error">{{ errorMsg }}</p>
            </Transition>

            <div class="flex justify-end gap-2 pt-1">
              <button type="button" class="ds-btn ds-btn--ghost" @click="emit('close')">取消</button>
              <button type="submit" class="ds-btn ds-btn--primary" :disabled="submitting">
                {{ submitting ? '发送中…' : '提交反馈' }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.feedback-categories > button {
  flex: auto;
  padding-inline: 8px;
  font-size: var(--ds-text-xs);
}
</style>
