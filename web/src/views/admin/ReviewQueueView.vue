<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import type { PostStatus } from '@shared/constants';
import { POST_KIND_LABELS } from '@shared/post-kind';
import { api, ApiError, type PostMediaItem, type ReviewQueueItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmAction, confirmState } from '@web/composables/useConfirm';
import { escapeHtml } from '@web/utils/markdown';
import { formatShanghaiFull } from '@web/utils/format';
import { formatBytes } from '@web/utils/image-compress';

const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));

const auth = useAuthStore();
const site = useSiteStore();

type ReviewQueueRow = ReviewQueueItem & {
  authorNickname?: string | null;
};

type AdminPostStatusResponse = Awaited<ReturnType<typeof api.adminPostStatus>> & {
  bannedAuthor?: boolean;
};

const statusFilter = ref<PostStatus>('pending');
const items = ref<ReviewQueueRow[]>([]);
const nextCursor = ref<string | null>(null);
const hasMore = ref(false);
const selectedIdx = ref(0);
const queueList = ref<HTMLElement | null>(null);
const loading = ref(false);
const loadingMore = ref(false);
const acting = ref(false);
const notes = ref(new Map<string, string>());
const lightboxSrc = ref<string | null>(null);
const lightboxIndex = ref(0);
const lightboxMounted = ref(false);
let loadSeq = 0;
let isUnmounted = false;

const canBanUsers = computed(() => auth.canAdmin('manageUsers'));
const currentItem = computed<ReviewQueueRow | null>(() => items.value[selectedIdx.value] ?? null);
const rejectReason = computed({
  get: () => notes.value.get(currentItem.value?.id ?? '') ?? '',
  set: (value: string) => {
    const id = currentItem.value?.id;
    if (id) notes.value.set(id, value);
  },
});
function isImageMedia(m: PostMediaItem): boolean {
  return m.mediaKind ? m.mediaKind === 'image' : Boolean(m.mimeType?.startsWith('image/'));
}

function attachmentMediaKind(m: PostMediaItem): 'audio' | 'video' | 'file' {
  if (m.mediaKind === 'audio' || m.mediaKind === 'video' || m.mediaKind === 'file') return m.mediaKind;
  if (m.mimeType?.startsWith('audio/')) return 'audio';
  if (m.mimeType?.startsWith('video/')) return 'video';
  return 'file';
}

const currentImageMedia = computed(() =>
  (currentItem.value?.media || []).filter((m) => Boolean(m.url) && isImageMedia(m))
);
const currentMediaUrls = computed(() =>
  currentImageMedia.value.map((m) => m.url).filter((u): u is string => Boolean(u))
);
const currentAttachmentMedia = computed(() =>
  (currentItem.value?.media || []).filter((m) => !isImageMedia(m))
);

function isCommentItem(item: ReviewQueueRow): boolean {
  return item.targetType === 'comment' || Boolean(item.parentId);
}

function itemKindLabel(item: ReviewQueueRow): string {
  return isCommentItem(item) ? '评论' : POST_KIND_LABELS[item.postKind ?? 'article'];
}

function realAuthorName(item: ReviewQueueRow): string | null {
  if (item.authorNickname) return item.authorNickname;
  if (!item.isAnonymous && item.authorName) return item.authorName;
  return null;
}

function itemSummaryTitle(item: ReviewQueueRow): string {
  if (isCommentItem(item) || item.postKind === 'moment') {
    const snippet = (item.content || '').trim().replace(/\s+/g, ' ');
    return snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet || '无正文';
  }
  return item.title || '无标题长文';
}

function openLightbox(url: string) {
  const idx = currentMediaUrls.value.indexOf(url);
  lightboxIndex.value = idx >= 0 ? idx : 0;
  lightboxMounted.value = true;
  lightboxSrc.value = url;
}
const emptyText = computed(() => {
  if (statusFilter.value === 'folded') return '暂无已折叠内容';
  if (statusFilter.value === 'rejected') return '暂无已驳回内容';
  return '暂无待审核内容';
});

const RISK_TAG_LABELS: Record<string, { label: string; theme: 'danger' | 'warning' | 'primary' | 'default' }> = {
  bullying: { label: '疑似霸凌', theme: 'danger' },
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
    if (isUnmounted || seq !== loadSeq) return;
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
    if (isUnmounted || seq !== loadSeq) return;
    const msg = err instanceof ApiError ? err.message : '加载审核队列失败';
    if (reset || !items.value.length) loadError.value = msg;
    site.notify(msg, 'error');
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
  }
}

async function handleAction(action: 'approve' | 'reject' | 'delete', banAuthor = false) {
  const item = currentItem.value;
  if (!item || acting.value || loading.value || loadError.value) return;
  const reason = notes.value.get(item.id)?.trim() || undefined;
  if (banAuthor && !canBanUsers.value) return;

  if (action === 'delete') {
    const targetNoun = itemKindLabel(item);
    const targetName = isCommentItem(item) ? '' : `「${itemSummaryTitle(item)}」`;
    const authorLabel = realAuthorName(item) || item.authorName || '匿名/未知';
    const ok = await confirmAction({
      title: banAuthor ? `删除${targetNoun}并封禁作者` : `删除${targetNoun}`,
      message: banAuthor
        ? `确定永久删除${targetNoun}${targetName}并封禁作者「${authorLabel}」吗？`
        : `确定永久删除${targetNoun}${targetName}吗？`,
      confirmText: banAuthor ? '删除并封禁' : '删除',
      danger: true,
    });
    if (!ok || isUnmounted || currentItem.value?.id !== item.id) return;
  }

  acting.value = true;
  try {
    const res = (await api.adminPostStatus({
      postId: item.id,
      action,
      reason,
      banAuthor,
    })) as AdminPostStatusResponse;
    if (isUnmounted) return;
    if (action === 'approve' && (res.status === 'pending' || (res.pendingMediaCount ?? 0) > 0)) {
      site.notify('附件待审核，内容保留在队列', 'warning', 3500);
      await loadQueue(true);
      if (isUnmounted) return;
      const stillIdx = items.value.findIndex((x) => x.id === item.id);
      if (stillIdx !== -1) selectedIdx.value = stillIdx;
      return;
    }
    const label =
      action === 'approve'
        ? '已通过'
        : action === 'reject'
          ? '已驳回隐藏'
          : res.bannedAuthor
            ? '已删除并封禁作者'
            : '已删除';
    site.notify(label, 'success', 2000);
    if (!isCommentItem(item)) void site.refreshBlocks(true);
    notes.value.delete(item.id);
    const idx = items.value.findIndex((x) => x.id === item.id);
    if (idx !== -1) {
      items.value.splice(idx, 1);
    }
    if (selectedIdx.value >= items.value.length) {
      selectedIdx.value = Math.max(0, items.value.length - 1);
    }
    if (!items.value.length && hasMore.value) await loadQueue(false);
  } catch (err) {
    if (!isUnmounted) site.notify(err instanceof ApiError ? err.message : '审核操作失败', 'error');
  } finally {
    if (!isUnmounted) acting.value = false;
  }
}

async function onRowKeydown(e: KeyboardEvent, idx: number) {
  if (e.defaultPrevented || e.isComposing || e.repeat || acting.value || loading.value || loadError.value) return;
  if (e.target !== e.currentTarget || document.activeElement !== e.currentTarget) return;
  if (document.querySelector('[data-admin-menu], [aria-modal="true"]')) return;
  if (confirmState.open || auth.authModalOpen || lightboxSrc.value) return;
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (e.altKey) {
    if (idx !== selectedIdx.value) return;
    const action = key === 'a' ? 'approve' : key === 'r' ? 'reject' : key === 'd' ? 'delete' : null;
    if (!action || (action === 'delete' && !canBanUsers.value)) return;
    if (action === 'reject' && currentItem.value?.status === 'rejected') return;
    e.preventDefault();
    const row = e.currentTarget;
    await handleAction(action, action === 'delete');
    await nextTick();
    // Disabling or removing the reviewed row can leave keyboard focus on the body.
    if (document.activeElement !== document.body && document.activeElement !== row) return;
    if (document.querySelector('[data-admin-menu], [aria-modal="true"]')) return;
  } else {
    const delta = key === 'j' || key === 'arrowdown' ? 1 : key === 'k' || key === 'arrowup' ? -1 : 0;
    if (!delta) return;
    e.preventDefault();
    selectedIdx.value = Math.max(0, Math.min(items.value.length - 1, idx + delta));
    await nextTick();
  }
  queueList.value?.querySelector<HTMLButtonElement>('button[aria-current="true"]:enabled')?.focus();
}

watch(currentItem, () => {
  const list = queueList.value;
  const active = list?.querySelector<HTMLElement>('[aria-current="true"]');
  if (!list || !active) return;
  const bounds = list.getBoundingClientRect();
  const row = active.getBoundingClientRect();
  if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
  else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
}, { flush: 'post' });

watch(statusFilter, () => {
  void loadQueue(true);
});
onMounted(() => {
  void loadQueue(true);
});
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <!-- Filter Bar -->
    <div class="flex items-center justify-between gap-2 flex-wrap">
      <t-radio-group v-model="statusFilter" :disabled="acting" variant="default-filled" aria-label="审核状态">
        <t-radio-button value="pending">待审核</t-radio-button>
        <t-radio-button value="folded">已折叠</t-radio-button>
        <t-radio-button value="rejected">已驳回</t-radio-button>
      </t-radio-group>
      <t-button variant="text" :loading="loading" :disabled="acting" @click="loadQueue(true)">刷新</t-button>
    </div>

    <Transition name="ds-fade" mode="out-in">
      <div v-if="loading" key="loading" class="ds-card p-10 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
        加载中…
      </div>

      <div v-else-if="loadError" key="error" class="ds-card p-10 text-center flex flex-col items-center gap-3">
        <span class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ loadError }}</span>
        <t-button size="small" variant="outline" @click="loadQueue(true)">重试</t-button>
      </div>

      <div v-else-if="!items.length && !hasMore" key="empty" class="ds-card p-10 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
        {{ emptyText }}
      </div>

      <!-- Split Review Workbench -->
      <div v-else key="workbench" class="grid grid-cols-1 lg:grid-cols-[clamp(16rem,30%,28rem)_minmax(0,1fr)] gap-4 items-start">
        <!-- Queue List -->
        <div
          ref="queueList"
          class="ds-card min-w-0 p-2 flex flex-col gap-1 max-h-[30dvh] lg:max-h-[calc(100dvh-10rem)] overflow-y-auto lg:sticky lg:top-20"
        >
          <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-1 relative">
            <button
              v-for="(item, idx) in items"
              :key="item.id"
              type="button"
              :aria-current="idx === selectedIdx ? 'true' : undefined"
              class="review-row w-full text-left p-3 rounded-[var(--ds-radius-md)] border-0 cursor-pointer transition-colors flex flex-col gap-1"
              :disabled="acting"
              @click="selectedIdx = idx"
              @keydown="onRowKeydown($event, idx)"
            >
              <div class="w-full flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                  <t-tag size="small" variant="light" class="shrink-0">
                    {{ itemKindLabel(item) }}
                  </t-tag>
                  <span class="text-sm font-medium truncate">{{ itemSummaryTitle(item) }}</span>
                </div>
                <t-tag v-if="item.reportCount" size="small" theme="danger" variant="light" class="shrink-0">
                  {{ item.reportCount }} 举报
                </t-tag>
              </div>
              <div class="w-full text-[0.75rem] text-[var(--ds-color-text-3)] truncate">
                {{ realAuthorName(item) || item.authorName || '未知' }} · {{ formatShanghaiFull(item.createdAt) }}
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
          <t-card v-if="currentItem" :key="currentItem.id" :bordered="false" class="min-w-0 wrap-anywhere">
            <div class="flex flex-col gap-4">
              <div class="flex items-start justify-between gap-3 flex-wrap">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2 flex-wrap">
                    <h2 class="text-[1.125rem] font-semibold">
                      {{ isCommentItem(currentItem) || currentItem.postKind === 'moment' ? itemKindLabel(currentItem) : itemSummaryTitle(currentItem) }}
                    </h2>
                    <RouterLink
                      v-if="currentItem.parentId"
                      :to="`/post/${encodeURIComponent(currentItem.parentId)}`"
                      target="_blank"
                      rel="noopener noreferrer"
                      class="text-[0.75rem] text-[var(--ds-color-brand-text)] no-underline hover:underline"
                    >
                      原帖 #{{ currentItem.parentId }}
                    </RouterLink>
                  </div>
                  <div class="text-[0.75rem] text-[var(--ds-color-text-3)] mt-1 flex items-center gap-2 flex-wrap">
                    <span v-if="realAuthorName(currentItem)">
                      实名作者：<strong>{{ realAuthorName(currentItem) }}</strong>
                      <template v-if="currentItem.authorUsername || currentItem.authorId">
                        ({{ currentItem.authorUsername || currentItem.authorId }})
                      </template>
                    </span>
                    <span v-else>
                      作者：<strong>{{ currentItem.authorName || '匿名用户' }}</strong>
                    </span>
                    <t-tag v-if="currentItem.isAnonymous" size="small" theme="warning" variant="light">前端匿名</t-tag>
                    <span v-if="currentItem.blockName">板块：{{ currentItem.blockName }}</span>
                    <span>{{ formatShanghaiFull(currentItem.createdAt) }}</span>
                  </div>
                </div>
                <span class="text-[0.75rem] tabular-nums text-[var(--ds-color-text-3)]">
                  {{ selectedIdx + 1 }} / {{ items.length }}{{ hasMore ? '+' : '' }}
                </span>
              </div>

              <!-- Internal Risk Tags & AI Summary -->
              <div
                v-if="currentItem.riskTags?.length || currentItem.matchedWords?.length || currentItem.aiSummary || currentItem.reviewReason"
                class="p-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)] flex flex-col gap-2"
              >
                <div v-if="currentItem.riskTags?.length || currentItem.matchedWords?.length" class="flex items-center gap-1.5 flex-wrap">
                  <t-tag
                    v-for="tag in currentItem.riskTags || []"
                    :key="tag"
                    size="small"
                    variant="light"
                    :theme="RISK_TAG_LABELS[tag]?.theme || 'warning'"
                  >
                    {{ RISK_TAG_LABELS[tag]?.label || tag }}
                  </t-tag>
                  <t-tag v-for="w in currentItem.matchedWords || []" :key="w" size="small" variant="light">
                    {{ w }}
                  </t-tag>
                </div>
                <div v-if="currentItem.aiSummary || currentItem.reviewReason" class="text-[0.8125rem]">
                  {{ currentItem.aiSummary || currentItem.reviewReason }}
                </div>
              </div>

              <!-- Highlighted Content -->
              <div
                v-if="currentItem.content"
                class="whitespace-pre-wrap wrap-anywhere text-[0.9375rem] leading-[1.85]"
                v-html="highlightInternalHits(currentItem.content, currentItem.matchedWords)"
              />

              <!-- Attached Images -->
              <div v-if="currentImageMedia.length" class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                <button
                  v-for="m in currentImageMedia"
                  :key="m.id"
                  type="button"
                  class="p-0 bg-[var(--ds-color-surface-soft)] rounded-[var(--ds-radius-md)] overflow-hidden cursor-zoom-in block w-full h-36"
                  aria-label="查看大图"
                  @click="openLightbox(m.url!)"
                >
                  <img
                    :src="m.url!"
                    loading="lazy"
                    decoding="async"
                    referrerpolicy="no-referrer"
                    alt="待审图片"
                    class="w-full h-full object-cover block"
                  />
                </button>
              </div>

              <!-- Non-image Attachments -->
              <div v-if="currentAttachmentMedia.length" class="flex flex-col gap-2">
                <div
                  v-for="m in currentAttachmentMedia"
                  :key="m.id"
                  class="p-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)] flex flex-col gap-2"
                >
                  <div class="flex items-center justify-between gap-2 text-xs">
                    <div class="min-w-0 flex items-center gap-2">
                      <span class="font-medium truncate">{{ m.originalName || m.id }}</span>
                      <span v-if="m.mimeType" class="text-[var(--ds-color-text-3)] shrink-0">{{ m.mimeType }}</span>
                      <span v-if="typeof m.sizeBytes === 'number' && m.sizeBytes > 0" class="text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                        {{ formatBytes(m.sizeBytes) }}
                      </span>
                    </div>
                    <a
                      v-if="m.url"
                      :href="m.url"
                      target="_blank"
                      rel="noopener noreferrer"
                      :download="m.originalName || true"
                      class="text-[var(--ds-color-brand-text)] no-underline hover:underline shrink-0"
                    >
                      下载
                    </a>
                    <span v-else class="text-[var(--ds-color-text-3)] shrink-0">不可预览</span>
                  </div>
                  <audio
                    v-if="m.url && attachmentMediaKind(m) === 'audio'"
                    controls
                    preload="none"
                    :src="m.url"
                    class="w-full"
                  />
                  <video
                    v-else-if="m.url && attachmentMediaKind(m) === 'video'"
                    controls
                    preload="none"
                    :src="m.url"
                    class="w-full max-h-[320px] rounded"
                  />
                </div>
              </div>

              <!-- Reason Input & Fast Action Buttons -->
              <div class="pt-4 flex flex-col gap-3">
                <input v-model="rejectReason" class="ds-input" type="text" :disabled="acting"
                  aria-label="审核备注" maxlength="120" />
                <div class="grid grid-cols-2 sm:flex items-center gap-2 flex-wrap">
                  <t-button theme="primary" aria-keyshortcuts="Alt+A" :loading="acting" @click="handleAction('approve', false)">
                    通过<kbd>Alt+A</kbd>
                  </t-button>
                  <t-button v-if="currentItem.status !== 'rejected'" variant="outline" aria-keyshortcuts="Alt+R" :loading="acting" @click="handleAction('reject', false)">
                    驳回<kbd>Alt+R</kbd>
                  </t-button>
                  <t-button
                    theme="danger"
                    variant="text"
                    class="sm:ml-auto"
                    :loading="acting"
                    @click="handleAction('delete', false)"
                  >
                    {{ isCommentItem(currentItem) ? '删除' : '删帖' }}
                  </t-button>
                  <t-button
                    v-if="canBanUsers"
                    theme="danger"
                    variant="outline"
                    aria-keyshortcuts="Alt+D"
                    :loading="acting"
                    @click="handleAction('delete', true)"
                  >
                    删除并封禁<kbd>Alt+D</kbd>
                  </t-button>
                </div>
              </div>
            </div>
          </t-card>
        </Transition>
      </div>
    </Transition>

    <ImageLightbox
      v-if="lightboxMounted"
      :src="lightboxSrc"
      :images="currentMediaUrls"
      :initial-index="lightboxIndex"
      alt="待审图片"
      @close="lightboxSrc = null"
    />
  </div>
</template>

<style scoped>
.review-row {
  color: var(--ds-color-text-2);
  background: transparent;
}
.review-row:hover {
  background: var(--ds-color-surface-soft);
}
.review-row[aria-current] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
}
kbd {
  display: none;
  margin-left: 0.45rem;
  font: inherit;
  font-size: 0.75rem;
  opacity: 0.8;
}
@media (hover: hover) and (min-width: 640px) {
  kbd { display: inline-block; }
}
</style>
