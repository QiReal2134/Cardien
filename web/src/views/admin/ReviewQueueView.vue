<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type { PostStatus } from '@shared/constants';
import { api, ApiError, type ReviewQueueItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmAction, confirmState } from '@web/composables/useConfirm';
import { escapeHtml } from '@web/utils/markdown';
import { formatShanghaiFull } from '@web/utils/format';

const auth = useAuthStore();
const site = useSiteStore();

type AdminPostStatusResponse = Awaited<ReturnType<typeof api.adminPostStatus>> & {
  bannedAuthor?: boolean;
};

const statusFilter = ref<PostStatus>('pending');
const items = ref<ReviewQueueItem[]>([]);
const nextCursor = ref<string | null>(null);
const hasMore = ref(false);
const selectedIdx = ref(0);
const loading = ref(false);
const loadingMore = ref(false);
const acting = ref(false);
const rejectReason = ref('');
let loadSeq = 0;

const canBanUsers = computed(() => auth.canAdmin('manageUsers'));
const currentItem = computed<ReviewQueueItem | null>(() => items.value[selectedIdx.value] ?? null);
const emptyText = computed(() => {
  if (statusFilter.value === 'folded') return '暂无已折叠内容';
  if (statusFilter.value === 'rejected') return '暂无已驳回内容';
  return '暂无待审核内容';
});

const RISK_TAG_LABELS: Record<string, { label: string; theme: 'danger' | 'warning' | 'primary' | 'default' }> = {
  bullying: { label: '疑似校园霸凌', theme: 'danger' },
  doxxing: { label: '疑似隐私开盒', theme: 'danger' },
  self_harm: { label: '自伤高危预警', theme: 'danger' },
  nsfw: { label: '涉黄/不适', theme: 'danger' },
  privacy: { label: '含手机号/证件', theme: 'warning' },
  spam: { label: '广告引流', theme: 'warning' },
  forbidden_word: { label: '命中本地词库', theme: 'primary' },
};

function highlightInternalHits(text: string, words?: string[]): string {
  const raw = text || '';
  const list = [...new Set((words || []).map((w) => w.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length
  );
  if (!list.length) return escapeHtml(raw);
  const pattern = list
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  try {
    const re = new RegExp(pattern, 'gi');
    let out = '';
    let lastIdx = 0;
    for (const match of raw.matchAll(re)) {
      const start = match.index ?? 0;
      const matched = match[0] ?? '';
      if (!matched) continue;
      if (start > lastIdx) {
        out += escapeHtml(raw.slice(lastIdx, start));
      }
      out += `<mark style="background:var(--ds-color-danger-soft);color:var(--ds-color-danger);padding:0 3px;border-radius:3px;font-weight:600">${escapeHtml(matched)}</mark>`;
      lastIdx = start + matched.length;
    }
    if (lastIdx < raw.length) {
      out += escapeHtml(raw.slice(lastIdx));
    }
    return out;
  } catch {
    return escapeHtml(raw);
  }
}

const loadError = ref('');

async function loadQueue(reset = true) {
  if (!reset && (loading.value || loadingMore.value || !hasMore.value || !nextCursor.value)) return;
  const seq = ++loadSeq;
  if (reset) {
    loading.value = true;
    loadingMore.value = false;
    loadError.value = '';
    nextCursor.value = null;
    hasMore.value = false;
  } else {
    loadingMore.value = true;
  }
  try {
    const res = await api.adminReviewQueue({
      status: statusFilter.value,
      cursor: reset ? undefined : nextCursor.value || undefined,
      limit: 50,
    });
    if (seq !== loadSeq) return;
    const fetched = res.items || [];
    if (reset) {
      items.value = fetched;
      selectedIdx.value = 0;
    } else {
      const seen = new Set(items.value.map((x) => x.id));
      items.value = [...items.value, ...fetched.filter((x) => !seen.has(x.id))];
    }
    nextCursor.value = res.nextCursor ?? null;
    hasMore.value = Boolean(res.hasMore && res.nextCursor);
  } catch (err) {
    if (seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载审核队列失败';
    if (reset) loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

async function handleAction(action: 'approve' | 'reject' | 'delete', banAuthor = false) {
  const item = currentItem.value;
  if (!item || acting.value) return;
  if (banAuthor && !canBanUsers.value) return;

  if (action === 'delete') {
    const ok = await confirmAction({
      title: banAuthor ? '删帖并封禁作者' : '删除帖子',
      message: banAuthor
        ? `确定永久删除帖子《${item.title || '无标题'}》并封禁作者「${item.authorName || '匿名/未知'}」吗？`
        : `确定永久删除帖子《${item.title || '无标题'}》吗？`,
      confirmText: banAuthor ? '删帖并封禁' : '删帖',
      danger: true,
    });
    if (!ok) return;
  }

  acting.value = true;
  try {
    const res = (await api.adminPostStatus({
      postId: item.id,
      action,
      reason: rejectReason.value.trim() || undefined,
      banAuthor,
    })) as AdminPostStatusResponse;
    const label =
      action === 'approve'
        ? '已通过并补发作者经验'
        : action === 'reject'
          ? '已驳回隐藏'
          : res.bannedAuthor
            ? '已删帖并封禁作者'
            : '已删帖';
    site.notify(label, 'success', 2000);
    rejectReason.value = '';
    const idx = items.value.findIndex((x) => x.id === item.id);
    if (idx !== -1) {
      items.value.splice(idx, 1);
    }
    if (selectedIdx.value >= items.value.length) {
      selectedIdx.value = Math.max(0, items.value.length - 1);
    }
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '审核操作失败', 'error');
  } finally {
    acting.value = false;
  }
}

function onKeydown(e: KeyboardEvent) {
  if (confirmState.open || auth.authModalOpen) return;
  const tag = (document.activeElement as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.ctrlKey || e.metaKey || e.altKey) {
    return;
  }
  const key = e.key.toLowerCase();
  if (key === 'a') {
    e.preventDefault();
    void handleAction('approve', false);
  } else if (key === 'r') {
    e.preventDefault();
    void handleAction('reject', false);
  } else if (key === 'd') {
    if (!canBanUsers.value) return;
    e.preventDefault();
    void handleAction('delete', true);
  } else if (key === 'j' || key === 'arrowdown') {
    if (items.value.length) {
      selectedIdx.value = Math.min(items.value.length - 1, selectedIdx.value + 1);
    }
  } else if (key === 'k' || key === 'arrowup') {
    if (items.value.length) {
      selectedIdx.value = Math.max(0, selectedIdx.value - 1);
    }
  }
}

watch(statusFilter, () => {
  void loadQueue(true);
});
onMounted(() => {
  void loadQueue(true);
  window.addEventListener('keydown', onKeydown);
});
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- Filter Bar -->
    <t-card :bordered="true">
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div class="max-w-full overflow-x-auto no-scrollbar">
          <t-radio-group v-model="statusFilter" variant="default-filled">
            <t-radio-button value="pending">待审核</t-radio-button>
            <t-radio-button value="folded">已折叠</t-radio-button>
            <t-radio-button value="rejected">已驳回</t-radio-button>
          </t-radio-group>
        </div>

        <div class="flex items-center gap-3">
          <t-button size="small" variant="outline" :loading="loading" @click="loadQueue(true)">刷新</t-button>
        </div>
      </div>
    </t-card>

    <Transition name="ds-fade" mode="out-in">
      <div v-if="loading" key="loading" class="ds-card p-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
        加载中…
      </div>

      <div v-else-if="loadError" key="error" class="ds-card p-10 text-center flex flex-col items-center gap-3">
        <span class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ loadError }}</span>
        <t-button size="small" variant="outline" @click="loadQueue(true)">重试</t-button>
      </div>

      <div v-else-if="!items.length" key="empty" class="ds-card p-10 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
        {{ emptyText }}
      </div>

      <!-- Split Review Workbench -->
      <div v-else key="workbench" class="grid grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)] gap-4 items-start">
        <!-- Queue List -->
        <div class="ds-card p-2 flex flex-col gap-1 max-h-[40dvh] lg:max-h-[70dvh] overflow-y-auto relative">
          <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-1 relative">
            <button
              v-for="(item, idx) in items"
              :key="item.id"
              type="button"
              class="w-full text-left p-3 rounded-[var(--ds-radius-md)] border-0 cursor-pointer transition-colors flex flex-col gap-1"
              :style="
                idx === selectedIdx
                  ? { background: 'var(--ds-color-brand-soft)', color: 'var(--ds-color-text)' }
                  : { background: 'transparent', color: 'var(--ds-color-text-2)' }
              "
              @click="selectedIdx = idx"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-[0.8125rem] font-semibold truncate">{{ item.title || '无标题帖子' }}</span>
                <t-tag v-if="item.reportCount" size="small" theme="danger" variant="light">
                  {{ item.reportCount }} 举报
                </t-tag>
              </div>
              <div class="text-[0.75rem] text-[var(--ds-color-text-3)] truncate">
                {{ item.authorName || '未知' }} · {{ formatShanghaiFull(item.createdAt) }}
              </div>
            </button>
          </TransitionGroup>
          <div v-if="hasMore" class="pt-1 flex justify-center">
            <t-button size="small" variant="outline" :loading="loadingMore" @click="loadQueue(false)">
              加载更多
            </t-button>
          </div>
        </div>

        <!-- Focused Inspector -->
        <Transition name="ds-fade" mode="out-in">
          <t-card v-if="currentItem" :key="currentItem.id" :bordered="true">
            <div class="flex flex-col gap-4">
              <div class="flex items-start justify-between gap-3 flex-wrap">
                <div>
                  <h2 class="text-[1.125rem] font-semibold">{{ currentItem.title || '无标题帖子' }}</h2>
                  <div class="text-[0.75rem] text-[var(--ds-color-text-3)] mt-1 flex items-center gap-2 flex-wrap">
                    <span>实名作者：<strong>{{ currentItem.authorName || '未知' }}</strong> ({{ currentItem.authorUsername || currentItem.authorId || '—' }})</span>
                    <t-tag v-if="currentItem.isAnonymous" size="small" theme="warning" variant="light">前端匿名</t-tag>
                    <span v-if="currentItem.blockName">板块：{{ currentItem.blockName }}</span>
                    <span>{{ formatShanghaiFull(currentItem.createdAt) }}</span>
                  </div>
                </div>
                <span class="text-[0.75rem] tabular-nums text-[var(--ds-color-text-3)]">
                  {{ selectedIdx + 1 }} / {{ items.length }}
                </span>
              </div>

              <!-- Internal Risk Tags & AI Summary -->
              <div
                v-if="currentItem.riskTags?.length || currentItem.matchedWords?.length || currentItem.aiSummary || currentItem.reviewReason"
                class="p-3 rounded-[var(--ds-radius-md)] border flex flex-col gap-2"
                style="background: var(--ds-color-warning-soft); border-color: var(--ds-color-warning)"
              >
                <div class="flex items-center gap-1.5 flex-wrap">
                  <t-tag
                    v-for="tag in currentItem.riskTags || []"
                    :key="tag"
                    size="small"
                    :theme="RISK_TAG_LABELS[tag]?.theme || 'warning'"
                  >
                    {{ RISK_TAG_LABELS[tag]?.label || tag }}
                  </t-tag>
                  <t-tag v-for="w in currentItem.matchedWords || []" :key="w" size="small" theme="danger" variant="outline">
                    {{ w }}
                  </t-tag>
                </div>
                <div v-if="currentItem.aiSummary || currentItem.reviewReason" class="text-[0.8125rem]">
                  {{ currentItem.aiSummary || currentItem.reviewReason }}
                </div>
              </div>

              <!-- Highlighted Content -->
              <div
                class="p-4 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] whitespace-pre-wrap break-words text-[0.875rem] leading-relaxed"
                style="background: var(--ds-color-surface-soft)"
                v-html="highlightInternalHits(currentItem.content, currentItem.matchedWords)"
              />

              <!-- Attached Images -->
              <div v-if="currentItem.media?.some((m) => Boolean(m.url))" class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <template v-for="m in currentItem.media" :key="m.id">
                  <img
                    v-if="m.url"
                    :src="m.url"
                    referrerpolicy="no-referrer"
                    alt="待审图片"
                    class="w-full h-36 object-cover rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)]"
                  />
                </template>
              </div>

              <!-- Reason Input & Fast Action Buttons -->
              <div class="pt-3 border-t border-[var(--ds-color-border)] flex flex-col gap-3">
                <t-input
                  v-model="rejectReason"
                  placeholder="备注"
                  :maxlength="120"
                />
                <div class="flex items-center gap-2.5 flex-wrap">
                  <t-button theme="success" :loading="acting" @click="handleAction('approve', false)">
                    通过 (A)
                  </t-button>
                  <t-button theme="warning" variant="outline" :loading="acting" @click="handleAction('reject', false)">
                    驳回 (R)
                  </t-button>
                  <t-button
                    v-if="canBanUsers"
                    theme="danger"
                    :loading="acting"
                    @click="handleAction('delete', true)"
                  >
                    删帖封禁 (D)
                  </t-button>
                  <t-button
                    v-else
                    theme="danger"
                    variant="outline"
                    :loading="acting"
                    @click="handleAction('delete', false)"
                  >
                    删帖
                  </t-button>
                </div>
              </div>
            </div>
          </t-card>
        </Transition>
      </div>
    </Transition>
  </div>
</template>
