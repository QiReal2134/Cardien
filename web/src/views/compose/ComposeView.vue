<script setup lang="ts">
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  MAX_IMAGES_PER_POST,
  MAX_POLL_OPTIONS,
  MIN_POLL_OPTIONS,
  RECOMMENDED_COMPRESSED_IMAGE_BYTES,
  type MediaVisibility,
  type PostVisibility,
} from '@shared/constants';
import { api, ApiError, uploadFileToPresignedUrl } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import { renderSafeMarkdown } from '@web/utils/markdown';
import { compressImageForUpload, formatBytes } from '@web/utils/image-compress';
import { formatShanghaiTime } from '@web/utils/format';
import { useUnsavedChanges } from '@web/composables/useUnsavedChanges';
import { confirmAction } from '@web/composables/useConfirm';
import IconSvg from '@web/components/IconSvg.vue';

interface UploadedImageEntry {
  localId: string;
  mediaId?: string;
  previewUrl: string;
  visibility: MediaVisibility;
  status: 'compressing' | 'uploading' | 'checking' | 'approved' | 'review' | 'error';
  progress: number;
  sizeText: string;
  errorText?: string;
}

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();

// App keys the editor by edit ID. Keep the outgoing editor's mode stable
// during the leave transition so it never writes a post into the new draft.
const editPostId = typeof route.query.edit === 'string' ? route.query.edit.trim() : '';
const isEditMode = Boolean(editPostId);
const editReady = ref(!isEditMode);
let editSeq = 0;
const loadingEdit = ref(false);

const blockId = ref('');
const title = ref('');
const content = ref('');
const isAnonymous = ref(false);
const visibility = ref<PostVisibility>('public');
const allowedUserIdsText = ref('');

const pollEnabled = ref(false);
const pollMultiple = ref(false);
const pollExpireHours = ref('');
const pollOptions = ref<string[]>(['', '']);
let nextPollKey = 2;
const pollOptionKeys = ref<number[]>([0, 1]);

const editorMode = ref<'write' | 'preview' | 'split'>('write');
const textareaEl = ref<HTMLTextAreaElement | null>(null);
const fileInputEl = ref<HTMLInputElement | null>(null);

const images = ref<UploadedImageEntry[]>([]);
const draftSavedAt = ref<number | null>(null);
const submitting = ref(false);
const submitError = ref('');
const careNotice = ref('');
const pendingSubmittedWithCare = ref(false);

let draftTimer: number | null = null;
let restoring = false;
const submitted = ref(false);
const saveFailed = ref(false);
let initialEdit = '';
function editSnapshot() {
  return JSON.stringify([title.value, content.value, visibility.value, allowedUserIdsText.value,
    images.value.map(image => image.localId)]);
}

function hasUnsavedChanges() {
  if (submitted.value) return false;
  if (isEditMode) return editReady.value && editSnapshot() !== initialEdit;
  return images.value.length > 0 || (hasDraftContent() && (!draftSavedAt.value || noLocalDraft.value));
}

const draftStatus = computed(() => {
  if (!hasDraftContent() && !images.value.length) return '';
  if (noLocalDraft.value || !auth.currentUid) return '仅本次保留';
  if (saveFailed.value) return '保存失败';
  if (images.value.length) return draftSavedAt.value ? '文字已保存，图片未保存' : '未保存';
  return draftSavedAt.value ? '已自动保存 ' + formatShanghaiTime(draftSavedAt.value) : '未保存';
});
let isUnmounted = false;

const postableBlocks = computed(() =>
  site.blocks.filter((b) => b.canPost !== false)
);

const selectedBlock = computed(
  () => site.blocks.find((b) => b.id === blockId.value || b.slug === blockId.value) ?? null
);

const noLocalDraft = computed(() =>
  isAnonymous.value || visibility.value !== 'public' || Boolean(selectedBlock.value?.isPrivate)
);

const requiredMediaVisibility = computed<MediaVisibility>(() =>
  visibility.value === 'public' && !selectedBlock.value?.isPrivate ? 'public' : 'private'
);

const renderedPreview = computed(() => renderSafeMarkdown(content.value));

const readyMediaIds = computed(() =>
  images.value
    .filter((i) => (i.status === 'approved' || i.status === 'review') && i.mediaId)
    .map((i) => i.mediaId!)
);

const hasUploadingImage = computed(() =>
  images.value.some((i) => i.status === 'compressing' || i.status === 'uploading' || i.status === 'checking')
);

const hasFailedImage = computed(() =>
  images.value.some((i) => i.status === 'error')
);

const hasVisibilityMismatchImage = computed(() =>
  images.value.some(
    (i) => (i.status === 'approved' || i.status === 'review') && i.visibility !== requiredMediaVisibility.value
  )
);

function loadDraftForCurrentUser() {
  const uid = auth.currentUid;
  if (!uid) return;
  const saved = prefs.readComposeDraft(uid);
  if (!saved) return;

  if (saved.blockId) blockId.value = saved.blockId;
  title.value = saved.title;
  content.value = saved.content;
  isAnonymous.value = saved.isAnonymous;
  visibility.value = saved.visibility;
  allowedUserIdsText.value = saved.allowedUserIdsText;
  pollEnabled.value = saved.pollEnabled;
  pollMultiple.value = Boolean(saved.pollMultiple);
  pollExpireHours.value = saved.pollExpiresHours ? String(saved.pollExpiresHours) : '';
  pollOptions.value = saved.pollOptions.length >= 2 ? [...saved.pollOptions] : ['', ''];
  pollOptionKeys.value = pollOptions.value.map(() => ++nextPollKey);
  draftSavedAt.value = saved.updatedAt;
}

function cancelDraftSave() {
  if (draftTimer !== null) window.clearTimeout(draftTimer);
  draftTimer = null;
}

function hasDraftContent(): boolean {
  return Boolean(
    title.value.trim() ||
      content.value.trim() ||
      allowedUserIdsText.value.trim() ||
      (pollEnabled.value && pollOptions.value.some((o) => o.trim().length > 0))
  );
}

function saveDraftNow(targetUid?: string | null) {
  cancelDraftSave();
  if (submitted.value || isEditMode) return;
  // Save using explicit targetUid if provided, otherwise currentUid (or lastKnownUid while sessionExpired so accidental 401 keeps edits safe!)
  const ownerUid =
    targetUid !== undefined
      ? targetUid
      : (auth.currentUid ?? (auth.sessionExpired ? auth.lastKnownUid : null));
  if (!ownerUid) return;
  if (!hasDraftContent() || noLocalDraft.value) {
    prefs.clearComposeDraft(ownerUid);
    draftSavedAt.value = null;
    return;
  }
  const saved = prefs.saveComposeDraft(ownerUid, {
    blockId: blockId.value,
    title: title.value,
    content: content.value,
    isAnonymous: isAnonymous.value,
    visibility: visibility.value,
    allowedUserIdsText: allowedUserIdsText.value,
    pollEnabled: pollEnabled.value,
    pollMultiple: pollMultiple.value,
    pollExpiresHours: Number(pollExpireHours.value),
    pollOptions: [...pollOptions.value],
  });
  draftSavedAt.value = saved?.updatedAt ?? null;
  saveFailed.value = !saved;
}

function scheduleDraftSave() {
  if (isEditMode || restoring || !auth.currentUid) return;
  draftSavedAt.value = null;
  saveFailed.value = false;
  if (pendingSubmittedWithCare.value && hasDraftContent()) {
    submitted.value = false;
    pendingSubmittedWithCare.value = false;
  }
  cancelDraftSave();
  if (submitted.value) return;
  if (noLocalDraft.value || !hasDraftContent()) {
    prefs.clearComposeDraft(auth.currentUid);
    return;
  }
  draftTimer = window.setTimeout(() => saveDraftNow(), 500);
}

function resetComposeFields() {
  cancelDraftSave();
  for (const img of images.value) {
    if (img.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(img.previewUrl);
    }
  }
  images.value = [];
  blockId.value = postableBlocks.value[0]?.id || '';
  title.value = '';
  content.value = '';
  isAnonymous.value = false;
  visibility.value = 'public';
  allowedUserIdsText.value = '';
  pollEnabled.value = false;
  pollMultiple.value = false;
  pollExpireHours.value = '';
  pollOptions.value = ['', ''];
  pollOptionKeys.value = [++nextPollKey, ++nextPollKey];
  draftSavedAt.value = null;
}

async function discardDraft() {
  const ok = await confirmAction({
    title: '清空草稿',
    message: '确定清空当前草稿吗？',
    confirmText: '清空',
    danger: true,
  });
  if (!ok) return;
  cancelDraftSave();
  const ownerUid = auth.currentUid ?? auth.lastKnownUid;
  prefs.clearComposeDraft(ownerUid);
  for (const img of images.value) {
    if (img.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(img.previewUrl);
    }
  }
  images.value = [];
  title.value = '';
  content.value = '';
  isAnonymous.value = false;
  visibility.value = 'public';
  allowedUserIdsText.value = '';
  pollEnabled.value = false;
  pollMultiple.value = false;
  pollExpireHours.value = '';
  pollOptions.value = ['', ''];
  pollOptionKeys.value = [++nextPollKey, ++nextPollKey];
  draftSavedAt.value = null;
  site.notify('已清空草稿', 'info', 2000);
}

useUnsavedChanges(hasUnsavedChanges, '离开后未保存的内容将丢失。', {
  flush: () => { if (draftTimer !== null) saveDraftNow(); },
  guardEditId: true,
});

function cancelCompose() {
  void router.push('/');
}

function insertMarkdown(before: string, after = '', placeholder = '文本') {
  const el = textareaEl.value;
  if (!el) {
    content.value += `${before}${placeholder}${after}`;
    return;
  }
  const start = el.selectionStart ?? content.value.length;
  const end = el.selectionEnd ?? start;
  const selected = content.value.slice(start, end) || placeholder;
  content.value = content.value.slice(0, start) + before + selected + after + content.value.slice(end);
  requestAnimationFrame(() => {
    el.focus();
    el.setSelectionRange(start + before.length, start + before.length + selected.length);
  });
}

function addPollOption() {
  if (pollOptions.value.length < MAX_POLL_OPTIONS) {
    pollOptions.value.push('');
    pollOptionKeys.value.push(++nextPollKey);
  }
}

function removePollOption(idx: number) {
  if (pollOptions.value.length > MIN_POLL_OPTIONS) {
    pollOptions.value.splice(idx, 1);
    pollOptionKeys.value.splice(idx, 1);
  }
}

async function handleFilesSelected(evt: Event) {
  const input = evt.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = '';
  if (!files.length) return;

  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }

  const remaining = MAX_IMAGES_PER_POST - images.value.length;
  if (remaining <= 0) {
    site.notify(`最多附加 ${MAX_IMAGES_PER_POST} 张图片`, 'warning');
    return;
  }

  for (const file of files.slice(0, remaining)) {
    if (isUnmounted) return;
    const mediaVisibility = requiredMediaVisibility.value;
    const entry = reactive<UploadedImageEntry>({
      localId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      previewUrl: '',
      visibility: mediaVisibility,
      status: 'compressing',
      progress: 5,
      sizeText: formatBytes(file.size),
    });
    images.value.push(entry);

    try {
      const compressed = await compressImageForUpload(file, {
        targetMaxBytes: RECOMMENDED_COMPRESSED_IMAGE_BYTES,
        maxDimension: 1920,
        onProgress: (p) => {
          entry.progress = Math.round(p.percent * 0.35);
        },
      });
      if (isUnmounted || !images.value.some((i) => i.localId === entry.localId)) {
        if (compressed.previewUrl.startsWith('blob:')) {
          URL.revokeObjectURL(compressed.previewUrl);
        }
        if (isUnmounted) return;
        continue;
      }
      entry.previewUrl = compressed.previewUrl;
      entry.sizeText = formatBytes(compressed.sizeBytes);
      entry.status = 'uploading';
      entry.progress = 40;

      const currentMediaVisibility = requiredMediaVisibility.value;
      entry.visibility = currentMediaVisibility;
      const presign = await api.presignUpload({
        sha256: compressed.sha256,
        sizeBytes: compressed.sizeBytes,
        mimeType: compressed.mimeType,
        visibility: currentMediaVisibility,
        filename: `${compressed.sha256.slice(0, 12)}.${compressed.extension}`,
      });
      if (isUnmounted || !images.value.some((i) => i.localId === entry.localId)) {
        if (isUnmounted) return;
        continue;
      }

      entry.mediaId = presign.mediaId;

      if (presign.deduplicated) {
        entry.status = presign.status === 'review' ? 'review' : 'approved';
        entry.progress = 100;
        continue;
      }

      if (!presign.uploadUrl) {
        throw new Error('服务端未返回预签名直传地址');
      }

      await uploadFileToPresignedUrl(
        presign.uploadUrl,
        compressed.blob,
        compressed.mimeType,
        (pct) => {
          entry.progress = 40 + Math.round(pct * 0.45);
        },
        presign.requiredHeaders
      );
      if (isUnmounted || !images.value.some((i) => i.localId === entry.localId)) {
        if (isUnmounted) return;
        continue;
      }

      entry.status = 'checking';
      entry.progress = 90;

      const done = await api.completeUpload({ mediaId: presign.mediaId });
      if (isUnmounted || !images.value.some((i) => i.localId === entry.localId)) {
        if (isUnmounted) return;
        continue;
      }
      if (done.status === 'blocked') {
        entry.status = 'error';
        entry.errorText = done.message || '图片未通过安全审核';
      } else {
        entry.status = done.status === 'review' ? 'review' : 'approved';
        entry.progress = 100;
      }
    } catch (err) {
      if (isUnmounted || !images.value.some((i) => i.localId === entry.localId)) {
        if (isUnmounted) return;
        continue;
      }
      entry.status = 'error';
      entry.errorText = err instanceof Error ? err.message : '图片处理或上传失败';
    }
  }
}

function removeImage(localId: string) {
  const idx = images.value.findIndex((i) => i.localId === localId);
  if (idx !== -1) {
    const [removed] = images.value.splice(idx, 1);
    if (removed?.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(removed.previewUrl);
    }
  }
}

async function submitPost() {
  if (submitting.value || !editReady.value || loadingEdit.value) return;
  submitError.value = '';
  careNotice.value = '';
  pendingSubmittedWithCare.value = false;

  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }

  const trimmedTitle = title.value.trim();
  const trimmedContent = content.value.trim();
  if (!trimmedTitle) {
    submitError.value = '请填写帖子标题';
    return;
  }
  if (!trimmedContent) {
    submitError.value = '请填写帖子正文内容';
    return;
  }
  if (hasUploadingImage.value) {
    submitError.value = '请等待图片处理完成';
    return;
  }
  if (hasFailedImage.value) {
    submitError.value = '有图片上传失败';
    return;
  }
  if (hasVisibilityMismatchImage.value) {
    submitError.value = '部分图片与当前帖子或板块的可见范围不匹配，请移除后重新上传';
    return;
  }
  if (!blockId.value) {
    submitError.value = '暂无可用板块';
    return;
  }

  let validPollOptions: string[] | undefined;
  let pollExpiresAt: string | null | undefined;
  if (!isEditMode && pollEnabled.value) {
    validPollOptions = pollOptions.value.map((o) => o.trim()).filter(Boolean);
    if (validPollOptions.length < MIN_POLL_OPTIONS) {
      submitError.value = `投票至少需要 ${MIN_POLL_OPTIONS} 个非空选项`;
      return;
    }
    if (validPollOptions.length > MAX_POLL_OPTIONS) {
      submitError.value = `投票最多支持 ${MAX_POLL_OPTIONS} 个选项`;
      return;
    }
    if (pollExpireHours.value) {
      const hours = Number(pollExpireHours.value);
      if (Number.isFinite(hours) && hours > 0) {
        pollExpiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
      }
    } else {
      pollExpiresAt = null;
    }
  }

  const allowedUserIds =
    visibility.value === 'selected'
      ? allowedUserIdsText.value
          .split(/[\s,，;；]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  if (visibility.value === 'selected' && (!allowedUserIds || allowedUserIds.length === 0)) {
    submitError.value = '请填写至少一位用户的手机号、昵称或 ID';
    return;
  }

  submitting.value = true;
  try {
    if (isEditMode) {
      const res = await api.updatePost({
        id: editPostId,
        title: trimmedTitle,
        content: trimmedContent,
        mediaIds: readyMediaIds.value,
        visibility: visibility.value,
        allowedUserIds,
      });
      if (isUnmounted) return;
      submitted.value = true;
      site.notify(res.status === 'pending' ? '修改已提交，等待审核' : '已保存修改', 'success');
      router.push(`/post/${encodeURIComponent(editPostId)}`);
      return;
    }

    const blk = selectedBlock.value;
    const res = await api.createPost({
      blockId: blk?.id || blockId.value || undefined,
      block: blk?.slug || undefined,
      title: trimmedTitle,
      content: trimmedContent,
      isAnonymous: isAnonymous.value,
      visibility: visibility.value,
      allowedUserIds,
      mediaIds: readyMediaIds.value.length ? readyMediaIds.value : undefined,
      pollOptions: validPollOptions,
      ...(validPollOptions ? { pollMultiple: pollMultiple.value, pollExpiresAt } : {}),
    });

    submitted.value = true;
    cancelDraftSave();
    prefs.clearComposeDraft(auth.currentUid);
    if (res.expAwarded && auth.user) {
      auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + res.expAwarded });
    }

    if (res.careNotice) {
      careNotice.value = res.careNotice;
    }

    if (res.status === 'pending') {
      site.notify(res.message || '帖子已提交，等待审核', 'info', 4500);
      if (res.careNotice) {
        resetComposeFields();
        pendingSubmittedWithCare.value = true;
      } else {
        router.push('/me');
      }
    } else {
      const awarded = typeof res.expAwarded === 'number' ? res.expAwarded : 10;
      site.notify(awarded > 0 ? `发布成功！+${awarded} EXP` : '发布成功', 'success');
      router.push(res.post?.id ? `/post/${res.post.id}` : '/');
    }
  } catch (err) {
    if (
      err instanceof ApiError &&
      err.details &&
      typeof err.details === 'object' &&
      typeof (err.details as Record<string, unknown>).careNotice === 'string'
    ) {
      careNotice.value = (err.details as Record<string, unknown>).careNotice as string;
    }
    submitError.value = err instanceof ApiError ? err.message : '发布失败';
  } finally {
    submitting.value = false;
  }
}

watch(
  [
    blockId,
    title,
    content,
    isAnonymous,
    visibility,
    allowedUserIdsText,
    pollEnabled,
    pollMultiple,
    pollExpireHours,
    () => pollOptions.value.join('\0'),
    () => selectedBlock.value?.isPrivate,
  ],
  () => scheduleDraftSave(),
  { flush: 'sync' }
);

watch(
  () => auth.currentUid,
  (uid, prev) => {
    if (uid === prev) return;
    // 先按旧 UID 落盘，再清空编辑区，禁止把旧账号内容写入新账号草稿。
    if (prev && draftTimer !== null) saveDraftNow(prev);
    restoring = true;
    try {
      submitted.value = false;
      saveFailed.value = false;
      pendingSubmittedWithCare.value = false;
      resetComposeFields();
      if (isEditMode) {
        editSeq++;
        editReady.value = false;
        loadingEdit.value = false;
        if (uid) void loadEditPost();
      } else if (uid) loadDraftForCurrentUser();
    } finally {
      restoring = false;
    }
  },
  { immediate: true }
);

// Initialize the account's draft before giving an empty editor its default block.
watch(postableBlocks, list => {
  if (!blockId.value && list.length > 0) blockId.value = list[0]!.id;
});

function onEditorKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitPost();
  }
}

async function loadEditPost() {
  if (!editPostId) return;
  const seq = ++editSeq;
  loadingEdit.value = true;
  submitError.value = '';
  try {
    const res = await api.getPost(editPostId);
    if (seq !== editSeq || isUnmounted) return;
    const p = res.post;
    if (!p || !res.isOwner) {
      submitError.value = '帖子不存在';
      return;
    }
    if (p.blockId) blockId.value = p.blockId;
    title.value = p.title || '';
    content.value = p.content || '';
    isAnonymous.value = Boolean(p.isAnonymous);
    visibility.value = (p.visibility || 'public') as PostVisibility;
    allowedUserIdsText.value =
      p.visibility === 'selected' && Array.isArray(p.allowedUserIds)
        ? p.allowedUserIds.join(', ')
        : '';
    // media contains previewable attachments only; mediaIds preserves every
    // attachment, including pending reviews, in the author's original order.
    const previews = new Map((p.media ?? []).map(m => [m.id, m]));
    images.value = (p.mediaIds ?? [...previews.keys()]).map((id, i): UploadedImageEntry => {
      const m = previews.get(id);
      return {
        localId: `existing-${id}-${i}`,
        mediaId: id,
        previewUrl: m?.url || '',
        visibility: m?.visibility ?? requiredMediaVisibility.value,
        status: !m || m.status === 'review' ? 'review' : 'approved',
        progress: 100,
        sizeText: '',
      };
    });
    initialEdit = editSnapshot();
    editReady.value = true;
    const privateItems = (p.media || []).filter((m) => !m.url && m.visibility === 'private' && m.id);
    if (privateItems.length) {
      void Promise.all(
        privateItems.map(async (m) => {
          try {
            const urlRes = await api.getPrivateMediaUrl(m.id);
            if (isUnmounted || seq !== editSeq || !urlRes.url) return;
            const target = images.value.find((entry) => entry.mediaId === m.id);
            if (target) target.previewUrl = urlRes.url;
          } catch {
            // ignore if user lacks view rights or media unavailable
          }
        })
      );
    }
  } catch (err) {
    if (seq === editSeq) submitError.value = err instanceof ApiError ? err.message : '加载帖子失败';
  } finally {
    if (seq === editSeq) loadingEdit.value = false;
  }
}

onUnmounted(() => {
  isUnmounted = true;
  if (draftTimer !== null) saveDraftNow();
  for (const img of images.value) {
    if (img.previewUrl.startsWith('blob:')) URL.revokeObjectURL(img.previewUrl);
  }
});
</script>

<template>
  <div v-if="!auth.currentUid" class="ds-card max-w-[920px] mx-auto p-8 text-center">
    <p v-if="!auth.initialized && site.loading" role="status">加载中…</p>
    <button v-else-if="!auth.initialized && !site.bootstrapped" type="button" class="ds-btn" @click="site.loadBootstrap()">重试</button>
    <button v-else type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录后写文章</button>
  </div>
  <div v-else class="max-w-[920px] mx-auto flex flex-col gap-4">
    <div class="ds-card p-4 sm:p-6 flex flex-col gap-5">
      <!-- Header + Draft Status Pill -->
      <div class="flex items-center justify-between gap-3 flex-wrap">
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm !px-2"
            aria-label="返回"
            @click="cancelCompose"
          >
            <IconSvg name="back" :size="16" />
          </button>
          <h1 class="text-[1.25rem] font-semibold tracking-[-0.02em]">
            {{ isEditMode ? '编辑帖子' : '写文章' }}
          </h1>
        </div>

        <div v-if="!isEditMode" class="flex items-center gap-2">
          <Transition name="ds-fade">
            <span
              v-if="draftStatus" role="status"
              class="ds-badge ds-badge--brand tabular-nums"
            >
              {{ draftStatus }}
            </span>
          </Transition>
          <Transition name="ds-fade">
            <button
              v-if="hasDraftContent() || images.length"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              @click="discardDraft"
            >
              清空草稿
            </button>
          </Transition>
        </div>
      </div>

      <!-- Auth Banner -->
      <Transition name="ds-expand">
        <div
          v-if="!auth.isLoggedIn"
          class="px-4 py-3 rounded-[var(--ds-radius-md)] border flex items-center justify-between gap-3 flex-wrap text-[0.8125rem]"
          style="background: var(--ds-color-brand-soft); border-color: color-mix(in srgb, var(--ds-color-brand) 30%, transparent)"
        >
          <span>{{ auth.sessionExpired ? '登录已过期，请重新登录' : '请先登录' }}</span>
          <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="auth.openAuthModal('login')">
            {{ auth.sessionExpired ? '重新登录' : '登录' }}
          </button>
        </div>
      </Transition>

      <!-- Care Helpline Notice (when self_harm detected) -->
      <Transition name="ds-expand">
        <div
          v-if="careNotice"
          class="px-4 py-3 rounded-[var(--ds-radius-md)] text-[0.8125rem] leading-relaxed flex items-center justify-between gap-3 flex-wrap"
          style="background: var(--ds-color-success-soft); color: var(--ds-color-success)"
        >
          <span>{{ careNotice }}</span>
          <RouterLink
            v-if="pendingSubmittedWithCare"
            to="/me"
            class="ds-btn ds-btn--sm no-underline shrink-0"
          >
            查看我的文章
          </RouterLink>
        </div>
      </Transition>

      <div v-if="isEditMode && loadingEdit" role="status">加载中…</div>
      <fieldset v-if="editReady" class="flex flex-col gap-5 min-w-0 border-0 p-0 m-0" :disabled="submitting">
      <!-- Block & Title Row -->
      <div class="grid grid-cols-1 sm:grid-cols-[200px_minmax(0,1fr)] gap-3.5">
        <div class="flex flex-col gap-1.5">
          <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="compose-block">选择板块</label>
          <select id="compose-block" v-model="blockId" class="ds-select" :disabled="isEditMode">
            <option v-if="!postableBlocks.length" value="" disabled>暂无可用板块</option>
            <option v-for="b in postableBlocks" :key="b.id" :value="b.id">
              {{ b.name }}{{ b.isPrivate ? '（私密）' : '' }}
            </option>
          </select>
        </div>

        <div class="flex flex-col gap-1.5">
          <label class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]" for="compose-title">
            帖子标题 <span class="font-normal text-[var(--ds-color-text-3)]">({{ title.length }}/80)</span>
          </label>
          <input
            id="compose-title"
            v-model="title"
            type="text"
            maxlength="80"
            class="ds-input"
            placeholder="标题"
          />
        </div>
      </div>

      <!-- Visibility & Anonymous Options -->
      <div class="flex flex-col gap-3">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <div class="grid grid-cols-1 sm:flex sm:items-center sm:flex-wrap gap-2 w-full sm:w-auto">
            <span class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]">可见范围：</span>
            <label
              v-for="opt in [
                { val: 'public', label: '全校公开' },
                { val: 'private', label: '仅自己可见' },
                { val: 'selected', label: '指定同学可见' },
              ] as const"
              :key="opt.val"
              class="inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-[var(--ds-radius-md)] border text-[0.8125rem] cursor-pointer transition-colors"
              :style="
                visibility === opt.val
                  ? { background: 'var(--ds-color-brand-soft)', borderColor: 'var(--ds-color-brand)', color: 'var(--ds-color-brand-text)' }
                  : { background: 'var(--ds-color-surface)', borderColor: 'var(--ds-color-border)', color: 'var(--ds-color-text-2)' }
              "
            >
              <input v-model="visibility" type="radio" :value="opt.val" class="accent-[var(--ds-color-brand)]" />
              {{ opt.label }}
            </label>
          </div>

          <label
            v-if="!isEditMode && site.config.allowAnonymous"
            class="inline-flex items-center gap-2 text-[0.8125rem] text-[var(--ds-color-text-2)] cursor-pointer select-none"
          >
            <input v-model="isAnonymous" type="checkbox" class="accent-[var(--ds-color-brand)]" />
            匿名发布
          </label>
        </div>

        <Transition name="ds-expand">
          <div v-if="visibility === 'selected'" class="flex flex-col gap-1">
            <label class="text-[0.75rem] text-[var(--ds-color-text-3)]" for="compose-allow">
              可见用户
            </label>
            <input
              id="compose-allow"
              v-model="allowedUserIdsText"
              type="text"
              class="ds-input"
              placeholder="手机号 / 昵称 / 用户 ID"
            />
          </div>
        </Transition>
      </div>

      <!-- Markdown Editor + Live Sanitized Preview -->
      <div class="flex flex-col gap-2">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <div class="flex items-center gap-1 overflow-x-auto no-scrollbar sm:flex-wrap max-w-full">
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="加粗" title="加粗" @click="insertMarkdown('**', '**', '加粗文本')"><strong>B</strong></button>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="斜体" title="斜体" @click="insertMarkdown('*', '*', '斜体文本')"><em>I</em></button>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="二级标题" title="二级标题" @click="insertMarkdown('\n## ', '', '小标题')">H2</button>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="引用" title="引用" @click="insertMarkdown('\n> ', '', '引用内容')">引用</button>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="行内代码" title="行内代码" @click="insertMarkdown('`', '`', '代码')">代码</button>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" aria-label="无序列表" title="无序列表" @click="insertMarkdown('\n- ', '', '列表项')">列表</button>
          </div>

          <div class="flex items-center gap-2.5">
            <span class="text-[0.75rem] text-[var(--ds-color-muted)] tabular-nums">
              {{ content.length }} 字
            </span>
            <div class="inline-flex p-0.5 rounded-[9px] gap-0.5" style="background: var(--ds-color-surface-sink)">
              <button
                v-for="m in [
                  { key: 'write', label: '编辑' },
                  { key: 'preview', label: '预览' },
                  { key: 'split', label: '分栏' },
                ] as const"
                :key="m.key"
                type="button"
                class="h-7 px-3 rounded-[7px] text-[0.75rem] border-0 cursor-pointer transition-all"
                :class="m.key === 'split' ? 'hidden md:inline-flex items-center' : ''"
                :style="
                  editorMode === m.key
                    ? { background: 'var(--ds-color-surface)', color: 'var(--ds-color-text)', fontWeight: 500, boxShadow: '0 1px 2px rgba(0,0,0,0.06)' }
                    : { background: 'transparent', color: 'var(--ds-color-text-3)' }
                "
                @click="editorMode = m.key"
              >
                {{ m.label }}
              </button>
            </div>
          </div>
        </div>

        <Transition name="ds-fade" mode="out-in">
          <div
            :key="editorMode"
            class="grid gap-3"
            :class="editorMode === 'split' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'"
          >
            <textarea
              v-if="editorMode !== 'preview'"
              ref="textareaEl"
              v-model="content"
              rows="11"
              maxlength="20000"
              class="ds-textarea font-mono text-[0.875rem] leading-relaxed min-h-[200px] sm:min-h-[260px]"
              aria-label="帖子正文"
              placeholder="正文…"
              @keydown="onEditorKeydown"
            />

            <div
              v-if="editorMode !== 'write'"
              class="min-h-[200px] sm:min-h-[260px] max-h-[420px] overflow-y-auto p-4 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)]"
              style="background: var(--ds-color-surface-soft)"
            >
              <Transition name="ds-fade" mode="out-in">
                <div v-if="content.trim()" key="preview-body" class="md-prose" v-html="renderedPreview" />
                <div v-else key="preview-empty" class="text-[0.8125rem] text-[var(--ds-color-text-3)]">暂无预览</div>
              </Transition>
            </div>
          </div>
        </Transition>
      </div>

      <!-- R2 Presigned Image Uploader -->
      <div class="flex flex-col gap-2.5">
        <span class="text-[0.8125rem] font-semibold text-[var(--ds-color-text-2)]">
          图片（{{ images.length }}/{{ MAX_IMAGES_PER_POST }}）
        </span>

        <input
          ref="fileInputEl"
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          multiple
          class="hidden"
          @change="handleFilesSelected"
        />

        <TransitionGroup name="ds-list" tag="div" class="flex flex-wrap gap-3 relative">
          <div
            v-for="img in images"
            :key="img.localId"
            class="relative w-28 h-28 rounded-[var(--ds-radius-md)] overflow-hidden border border-[var(--ds-color-border)] flex flex-col items-center justify-center text-center"
            style="background: var(--ds-color-surface-soft)"
          >
            <img v-if="img.previewUrl" :src="img.previewUrl" alt="待上传图片" class="w-full h-full object-cover" />
            <Transition name="ds-fade">
              <div
                v-if="img.status !== 'approved' || img.visibility !== requiredMediaVisibility"
                class="absolute inset-0 bg-black/55 text-white p-1.5 flex flex-col items-center justify-center gap-1 text-[0.6875rem]"
              >
                <Transition name="ds-fade" mode="out-in">
                  <span v-if="img.status === 'compressing'" key="compressing">压缩中 {{ img.progress }}%</span>
                  <span v-else-if="img.status === 'uploading'" key="uploading">直传中 {{ img.progress }}%</span>
                  <span v-else-if="img.status === 'checking'" key="checking">安全机审中…</span>
                  <span v-else-if="img.status === 'error'" key="error" class="text-red-300 leading-tight">{{ img.errorText }}</span>
                  <span v-else-if="img.visibility !== requiredMediaVisibility" key="mismatch" class="text-amber-300 font-semibold leading-tight">可见性不匹配，请移除重传</span>
                  <span v-else-if="img.status === 'review'" key="review" class="text-amber-300 font-semibold">待人工审</span>
                </Transition>
              </div>
            </Transition>
            <button
              type="button"
              class="absolute top-1 right-1 w-8 h-8 rounded-full bg-black/65 text-white border-0 flex items-center justify-center cursor-pointer transition-transform hover:scale-105 active:scale-95"
              aria-label="移除图片"
              @click="removeImage(img.localId)"
            >
              <IconSvg name="x" :size="13" />
            </button>
          </div>

          <button
            v-if="images.length < MAX_IMAGES_PER_POST"
            key="add-image-btn"
            type="button"
            class="w-28 h-28 rounded-[var(--ds-radius-md)] border border-dashed border-[var(--ds-color-border-hover)] flex flex-col items-center justify-center gap-1.5 text-[0.75rem] text-[var(--ds-color-text-3)] hover:border-[var(--ds-color-brand)] hover:text-[var(--ds-color-brand-text)] bg-transparent cursor-pointer transition-colors"
            @click="fileInputEl?.click()"
          >
            <IconSvg name="image" :size="22" />
            <span>添加图片</span>
          </button>
        </TransitionGroup>
      </div>

      <!-- Poll Builder -->
      <div v-if="!isEditMode" class="p-4 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col gap-3" style="background: var(--ds-color-surface-soft)">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <label class="inline-flex items-center gap-2 text-[0.8125rem] font-semibold cursor-pointer select-none">
            <input v-model="pollEnabled" type="checkbox" class="accent-[var(--ds-color-brand)]" />
            <IconSvg name="poll" :size="15" /> 添加投票
          </label>
          <div v-if="pollEnabled" class="flex items-center gap-3 flex-wrap">
            <label class="inline-flex items-center gap-1.5 text-[0.8125rem] text-[var(--ds-color-text-2)] cursor-pointer select-none">
              <input v-model="pollMultiple" type="checkbox" class="accent-[var(--ds-color-brand)]" />
              多选
            </label>
            <select v-model="pollExpireHours" class="ds-select !w-auto !py-1 !text-[0.8125rem]" aria-label="投票有效期">
              <option value="">不限期</option>
              <option value="24">24 小时</option>
              <option value="72">3 天</option>
              <option value="168">7 天</option>
              <option value="720">30 天</option>
            </select>
          </div>
        </div>

        <Transition name="ds-expand">
          <div v-if="pollEnabled" class="flex flex-col gap-2">
            <TransitionGroup name="ds-list" tag="div" class="flex flex-col gap-2 relative">
              <div v-for="(_, idx) in pollOptions" :key="pollOptionKeys[idx] ?? idx" class="flex items-center gap-2">
                <input
                  v-model="pollOptions[idx]"
                  type="text"
                  maxlength="60"
                  class="ds-input"
                  :aria-label="`投票选项 ${idx + 1}`"
                  :placeholder="`选项 ${idx + 1}`"
                />
                <Transition name="ds-pop">
                  <button
                    v-if="pollOptions.length > MIN_POLL_OPTIONS"
                    type="button"
                    class="ds-btn ds-btn--ghost ds-btn--sm !px-2"
                    aria-label="删除选项"
                    @click="removePollOption(idx)"
                  >
                    <IconSvg name="trash" :size="15" />
                  </button>
                </Transition>
              </div>
            </TransitionGroup>

            <Transition name="ds-fade">
              <button
                v-if="pollOptions.length < MAX_POLL_OPTIONS"
                type="button"
                class="ds-btn ds-btn--sm self-start"
                @click="addPollOption"
              >
                <IconSvg name="plus" :size="14" /> 添加选项
              </button>
            </Transition>
          </div>
        </Transition>
      </div>

      </fieldset>
      <!-- Submit Footer -->
      <Transition name="ds-expand">
        <p
          v-if="submitError"
          class="px-3.5 py-2.5 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
          style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
        >
          {{ submitError }}
        </p>
      </Transition>

      <div class="pt-3 border-t border-[var(--ds-color-border)] flex items-center justify-end gap-2">
        <button type="button" class="ds-btn" @click="cancelCompose">取消</button>
        <button
          type="button"
          class="ds-btn ds-btn--primary ds-btn--lg"
          :disabled="submitting || hasUploadingImage || loadingEdit || !editReady"
          @click="submitPost"
        >
          {{ submitting ? (isEditMode ? '保存中…' : '发布中…') : isEditMode ? '保存' : '发布' }}
        </button>
      </div>
    </div>
  </div>
</template>
