<script setup lang="ts">
import { computed, ref, toRef, watch } from 'vue';
import { useRoute } from 'vue-router';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_LIMITS,
  type FeedbackCategory,
} from '@shared/constants';
import { api, ApiError } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';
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
const site = useSiteStore();

const category = ref<FeedbackCategory>('bug');
const title = ref('');
const content = ref('');
const includePageUrl = ref(true);
const contact = ref('');
const submitting = ref(false);
const errorMsg = ref('');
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
    if (val) {
      category.value = 'bug';
      title.value = '';
      content.value = '';
      includePageUrl.value = true;
      contact.value = '';
      errorMsg.value = '';
    }
  }
);

async function submit() {
  if (submitting.value) return;
  const cleanTitle = title.value.trim();
  const cleanContent = content.value.trim();
  if (cleanTitle.length < FEEDBACK_LIMITS.TITLE_MIN) {
    errorMsg.value = `标题至少 ${FEEDBACK_LIMITS.TITLE_MIN} 个字`;
    return;
  }
  if (cleanContent.length < FEEDBACK_LIMITS.CONTENT_MIN) {
    errorMsg.value = `问题描述至少 ${FEEDBACK_LIMITS.CONTENT_MIN} 个字`;
    return;
  }

  submitting.value = true;
  errorMsg.value = '';
  try {
    const res = await api.submitFeedback({
      category: category.value,
      title: cleanTitle,
      content: cleanContent,
      pageUrl: includePageUrl.value ? route.fullPath.slice(0, FEEDBACK_LIMITS.PAGE_URL_MAX) : undefined,
      contact: contact.value.trim() || undefined,
    });
    site.notify(res.message || '反馈已发送，感谢你的反馈！', 'success');
    emit('submitted', res.issueId);
    emit('close');
  } catch (err) {
    errorMsg.value = err instanceof ApiError ? err.message : '提交反馈失败，请稍后重试';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-modal">
      <div
        v-if="open"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="快捷问题反馈"
        @click.self="emit('close')"
      >
        <div ref="dialogRef" tabindex="-1" class="ds-modal outline-none">
          <div class="flex items-center justify-between gap-2 mb-3">
            <div class="flex items-center gap-2">
              <IconSvg name="bug" :size="18" class="text-[var(--ds-color-brand)]" />
              <h2 class="text-[1rem] font-semibold">快捷问题反馈</h2>
            </div>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm !px-1.5" aria-label="关闭" @click="emit('close')">
              <IconSvg name="x" :size="18" />
            </button>
          </div>

          <form class="flex flex-col gap-3" @submit.prevent="submit">
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="cat in FEEDBACK_CATEGORIES"
                :key="cat"
                type="button"
                :aria-pressed="category === cat"
                class="px-2.5 py-1.5 rounded-[var(--ds-radius-md)] border text-[0.75rem] font-medium cursor-pointer transition-all"
                :style="
                  category === cat
                    ? { background: 'var(--ds-color-brand-soft)', borderColor: 'var(--ds-color-brand)', color: 'var(--ds-color-brand-text)' }
                    : { background: 'var(--ds-color-surface)', borderColor: 'var(--ds-color-border)', color: 'var(--ds-color-text-2)' }
                "
                @click="category = cat"
              >
                {{ categoryLabels[cat] }}
              </button>
            </div>

            <div class="flex flex-col gap-1">
              <label class="text-[0.75rem] text-[var(--ds-color-text-3)]" for="feedback-title">问题标题</label>
              <input
                id="feedback-title"
                v-model="title"
                type="text"
                :maxlength="FEEDBACK_LIMITS.TITLE_MAX"
                class="ds-input"
                placeholder="问题标题"
                required
              />
            </div>

            <div class="flex flex-col gap-1">
              <div class="flex items-center justify-between">
                <label class="text-[0.75rem] text-[var(--ds-color-text-3)]" for="feedback-content">详细描述</label>
                <span class="text-[0.6875rem] text-[var(--ds-color-text-3)] tabular-nums">
                  {{ content.length }}/{{ FEEDBACK_LIMITS.CONTENT_MAX }}
                </span>
              </div>
              <textarea
                id="feedback-content"
                v-model="content"
                rows="4"
                :maxlength="FEEDBACK_LIMITS.CONTENT_MAX"
                class="ds-textarea"
                placeholder="问题描述"
                required
              />
            </div>

            <div class="flex flex-col gap-1">
              <label class="text-[0.75rem] text-[var(--ds-color-text-3)]" for="feedback-contact">联系方式</label>
              <input
                id="feedback-contact"
                v-model="contact"
                type="text"
                :maxlength="FEEDBACK_LIMITS.CONTACT_MAX"
                class="ds-input"
                placeholder="QQ / 邮箱 / 微信"
              />
            </div>

            <label class="inline-flex items-center gap-2 text-[0.75rem] text-[var(--ds-color-text-3)] cursor-pointer select-none">
              <input v-model="includePageUrl" type="checkbox" class="accent-[var(--ds-color-brand)]" />
              <span>附带当前页面路径（<code class="text-[0.6875rem]">{{ route.fullPath }}</code>）</span>
            </label>

            <Transition name="ds-expand">
              <div
                v-if="errorMsg"
                class="px-3 py-2 rounded-[var(--ds-radius-md)] text-[0.75rem]"
                style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
                role="alert"
              >
                {{ errorMsg }}
              </div>
            </Transition>

            <div class="flex justify-end gap-2 pt-1">
              <button type="button" class="ds-btn ds-btn--sm" @click="emit('close')">取消</button>
              <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="submitting">
                {{ submitting ? '发送中…' : '提交反馈' }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
