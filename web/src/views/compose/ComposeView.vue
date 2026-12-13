<script setup lang="ts">
import { PollEditor } from '@web/installed';
import { computed, onUnmounted, reactive, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  MAX_IMAGES_PER_POST,
  MAX_POST_CONTENT_LENGTH,
  MAX_POST_TITLE_LENGTH,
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
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useFieldError } from '@web/composables/useFieldError';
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
const blog = computed(() => site.config.siteMode === 'blog');
const blogReadOnly = computed(() => blog.value && (!auth.isLoggedIn || auth.user?.role !== 'super_admin'));

// App keys the editor by edit ID. Keep the outgoing editor's mode stable
// during the leave transition so it never writes a post into the new draft.
const editPostId = typeof route.query.edit === 'string' ? route.query.edit.trim() : '';
const isEditMode = Boolean(editPostId);
const editReady = ref(!isEditMode);
let editSeq = 0;
let submitSeq = 0;
const loadingEdit = ref(false);

const blockId = ref('');
const title = ref('');
const content = ref('');
const isAnonymous = ref(false);
const visibility = ref<PostVisibility>('public');
const allowedUserIdsText = ref('');

const pollsAvailable = computed(() => site.isPluginEnabled('polls'));
const pollEnabled = ref(false);
const pollMultiple = ref(false);
const pollExpireHours = ref('');
const pollOptions = ref<string[]>(['', '']);
const editorMode = ref<'write' | 'preview' | 'split'>('write');
const formatOpen = ref(false);
const canSplit = useMediaQuery('(min-width: 768px)');
watch(canSplit, (wide) => {
  if (!wide && editorMode.value === 'split') editorMode.value = 'write';
});
const textareaEl = ref<HTMLTextAreaElement | null>(null);
const fileInputEl = ref<HTMLInputElement | null>(null);

const images = ref<UploadedImageEntry[]>([]);
const draftSavedAt = ref<number | null>(null);
const submitting = ref(false);
const { error: submitError, invalidId, field, fail, clearError } = useFieldError('compose-error');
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
  site.blocks.filter((b) => b.canPost !== false && (!blog.value || !b.isPrivate))
);

// A draft or an existing post takes precedence over the board we arrived from.
const requestedBlock = typeof route.query.block === 'string' ? route.query.block.trim() : '';
function defaultBlockId() {
  const list = postableBlocks.value;
  const requested = !blog.value && !isEditMode && requestedBlock
    ? list.find(b => b.slug === requestedBlock)
    : undefined;
  return (requested ?? list[0])?.id || '';
}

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

  if (saved.blockId) {
    // A removed or read-only board must not silently redirect a saved draft.
    const board = postableBlocks.value.find(b => b.id === saved.blockId || b.slug === saved.blockId);
    blockId.value = board?.id ?? saved.blockId;
  }
  title.value = saved.title;
  content.value = saved.content;
  isAnonymous.value = saved.isAnonymous;
  visibility.value = saved.visibility;
  allowedUserIdsText.value = saved.allowedUserIdsText;
  pollEnabled.value = saved.pollEnabled;
  pollMultiple.value = Boolean(saved.pollMultiple);
  pollExpireHours.value = saved.pollExpiresHours ? String(saved.pollExpiresHours) : '';
  pollOptions.value = saved.pollOptions.length >= 2 ? [...saved.pollOptions] : ['', ''];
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

function saveDraftNow() {
  cancelDraftSave();
  if (submitted.value || isEditMode) return;
  const ownerUid = auth.currentUid ?? (auth.sessionExpired ? auth.lastKnownUid : null);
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
  formatOpen.value = false;
  editorMode.value = 'write';
  blockId.value = defaultBlockId();
  title.value = '';
  content.value = '';
  isAnonymous.value = false;
  visibility.value = 'public';
  allowedUserIdsText.value = '';
  pollEnabled.value = false;
  pollMultiple.value = false;
  pollExpireHours.value = '';
  pollOptions.value = ['', ''];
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
  draftSavedAt.value = null;
  site.notify('已清空草稿', 'info', 2000);
}

useUnsavedChanges(hasUnsavedChanges, '离开后未保存的内容将丢失。', {
  flush: () => { if (draftTimer !== null) saveDraftNow(); },
  guardEditId: true,
});

function cancelCompose() {
  if (submitting.value) return;
  if (window.history.state?.back) {
    router.back();
  } else if (isEditMode) {
    void router.replace('/post/' + encodeURIComponent(editPostId));
  } else if (!blog.value && requestedBlock && postableBlocks.value.some(b => b.slug === requestedBlock)) {
    void router.replace({ path: '/articles', query: { block: requestedBlock } });
  } else {
    void router.replace('/');
  }
}

function insertMarkdown(before: string, after = '', placeholder = '文本') {
  const el = textareaEl.value;
  if (!el || submitting.value) return;
  const start = el.selectionStart ?? content.value.length;
  const end = el.selectionEnd ?? start;
  const selected = content.value.slice(start, end) || placeholder;
  const formatted = content.value.slice(0, start) + before + selected + after + content.value.slice(end);
  if (formatted.length > MAX_POST_CONTENT_LENGTH) {
    fail('compose-body', '正文不能超过 ' + MAX_POST_CONTENT_LENGTH + ' 字');
    return;
  }
  content.value = formatted;
  requestAnimationFrame(() => {
    if (!el.isConnected) return;
    el.focus();
    el.setSelectionRange(start + before.length, start + before.length + selected.length);
  });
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
  if (blogReadOnly.value || submitting.value || !editReady.value || loadingEdit.value) return;
  clearError();
  careNotice.value = '';
  pendingSubmittedWithCare.value = false;

  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }

  const trimmedTitle = title.value.trim();
  const trimmedContent = content.value.trim();
  if (!trimmedTitle) {
    fail('compose-title', '请填写帖子标题');
    return;
  }
  if (!trimmedContent) {
    if (editorMode.value === 'preview') editorMode.value = 'write';
    fail('compose-body', '请填写正文');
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
  if (!blog.value && !isEditMode && !postableBlocks.value.some(b => b.id === blockId.value)) {
    fail('compose-block', postableBlocks.value.length ? '请选择板块' : '暂无可用板块');
    return;
  }

  let validPollOptions: string[] | undefined;
  let pollExpiresAt: string | null | undefined;
  if (!isEditMode && pollsAvailable.value && pollEnabled.value) {
    validPollOptions = pollOptions.value.map((o) => o.trim()).filter(Boolean);
    if (validPollOptions.length < MIN_POLL_OPTIONS) {
      fail('compose-option-' + pollOptions.value.findIndex(o => !o.trim()), '投票至少需要 ' + MIN_POLL_OPTIONS + ' 个非空选项');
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
    fail('compose-allow', '请填写至少一位用户的手机号、昵称或 ID');
    return;
  }

  const seq = ++submitSeq;
  const owner = auth.currentUid;
  const isCurrent = () => !isUnmounted && submitSeq === seq && auth.currentUid === owner;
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
      if (!isCurrent()) return;
      submitted.value = true;
      site.notify(res.status === 'pending' ? '修改已提交，等待审核' : '已保存修改', 'success');
      const target = '/post/' + encodeURIComponent(editPostId);
      if (!blog.value) void site.refreshBlocks(true);
      if (window.history.state?.back?.split(/[?#]/)[0] === target) router.back();
      else void router.replace(target);
      return;
    }

    const blk = selectedBlock.value;
    const res = await api.createPost({
      blockId: blog.value ? undefined : blk?.id || blockId.value || undefined,
      block: blog.value ? undefined : blk?.slug || undefined,
      title: trimmedTitle,
      content: trimmedContent,
      isAnonymous: !blog.value && isAnonymous.value,
      visibility: visibility.value,
      allowedUserIds,
      mediaIds: readyMediaIds.value.length ? readyMediaIds.value : undefined,
      ...(validPollOptions ? { pollOptions: validPollOptions, pollMultiple: pollMultiple.value, pollExpiresAt } : {}),
    });

    if (!isCurrent()) return;
    submitted.value = true;
    cancelDraftSave();
    prefs.clearComposeDraft(owner);
    if (site.isPluginEnabled('levels') && res.expAwarded && auth.user) {
      auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + res.expAwarded });
    }

    if (res.careNotice) {
      careNotice.value = res.careNotice;
    }

    if (res.status === 'published' && !blog.value && visibility.value === 'public') void site.refreshBlocks(true);
    if (res.status === 'pending') {
      site.notify(res.message || '帖子已提交，等待审核', 'info', 4500);
      if (res.careNotice) {
        resetComposeFields();
        pendingSubmittedWithCare.value = true;
      } else {
        void router.replace('/me');
      }
    } else {
      const awarded = site.isPluginEnabled('levels') ? res.expAwarded ?? 0 : 0;
      site.notify(awarded > 0 ? `发布成功！+${awarded} EXP` : '发布成功', 'success');
      void router.replace(res.post?.id ? `/post/${res.post.id}` : '/');
    }
  } catch (err) {
    if (!isCurrent()) return;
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
    if (submitSeq === seq) submitting.value = false;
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
    ++submitSeq;
    submitting.value = false;
    // Explicit logout/account switch already purged the previous drafts. An
    // expired session keeps its UID, so it never takes this reset path.
    cancelDraftSave();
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
  if (isEditMode) return;
  const board = list.find(b => b.id === blockId.value || b.slug === blockId.value);
  if (board) blockId.value = board.id;
  else if (!hasDraftContent() && !images.value.length) blockId.value = defaultBlockId();
});

function focusInvalidBody() {
  if (invalidId.value === 'compose-body') {
    textareaEl.value?.focus();
    textareaEl.value?.scrollIntoView?.({ block: 'center' });
  }
}

watch([visibility, pollEnabled, pollsAvailable], clearError);

function onEditorKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.altKey || e.shiftKey || !(e.metaKey || e.ctrlKey)) return;
  const key = e.key.toLowerCase();
  if (key !== 'enter' && key !== 'b' && key !== 'i') return;
  e.preventDefault();
  if (e.repeat) return;
  if (key === 'enter') void submitPost();
  else if (key === 'b') insertMarkdown('**', '**', '加粗文本');
  else insertMarkdown('*', '*', '斜体文本');
}

async function loadEditPost() {
  if (!editPostId) return;
  const seq = ++editSeq;
  loadingEdit.value = true;
  clearError();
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
  <div v-if="blogReadOnly" class="ds-card ds-mobile-flat max-w-[800px] mx-auto p-8 text-center">
    <p class="mb-3">仅站长可写文章</p><RouterLink to="/" class="ds-btn">返回首页</RouterLink>
  </div>
  <div v-else-if="!auth.currentUid" class="ds-card ds-mobile-flat max-w-[800px] mx-auto p-8 text-center">
    <p v-if="!auth.initialized && site.loading" role="status">加载中…</p>
    <button v-else-if="!auth.initialized && !site.bootstrapped" type="button" class="ds-btn" @click="site.loadBootstrap()">重试</button>
    <button v-else type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录后发帖</button>
  </div>
  <div v-else class="max-w-[900px] lg:max-w-[var(--ds-workspace-width)] mx-auto">
    <div class="ds-card ds-mobile-flat px-4 pb-5 md:px-8 md:py-6 flex flex-col gap-3">
      <header class="grid grid-cols-[1fr_auto_1fr] items-center min-h-14 border-b border-[var(--ds-color-border)] max-md:sticky max-md:top-0 max-md:z-10 max-md:-mx-4 max-md:px-4 max-md:bg-[var(--ds-color-surface)] md:pb-4">
        <button type="button" class="compose-tool justify-self-start" :disabled="submitting" @click="cancelCompose">
          取消
        </button>
        <h1 class="text-lg font-semibold">{{ blog ? (isEditMode ? '编辑文章' : '写文章') : (isEditMode ? '编辑帖子' : '发帖') }}</h1>
        <button
          type="button" class="ds-btn ds-btn--primary justify-self-end min-h-11 md:min-h-10"
          :disabled="submitting || hasUploadingImage || loadingEdit || !editReady"
          @click="submitPost"
        >
          {{ submitting ? (isEditMode ? '保存中…' : '发布中…') : isEditMode ? '保存' : '发布' }}
        </button>
      </header>

      <Transition name="ds-expand">
        <p
          v-if="submitError && !invalidId" role="alert"
          class="px-3.5 py-2.5 rounded-[var(--ds-radius-sm)] text-[0.8125rem]"
          style="background: var(--ds-color-danger-soft); color: var(--ds-color-danger)"
        >
          {{ submitError }}
        </p>
      </Transition>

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
            我的帖子
          </RouterLink>
        </div>
      </Transition>

      <div v-if="isEditMode && loadingEdit" role="status">加载中…</div>
      <fieldset v-if="editReady" class="min-w-0 border-0 p-0 m-0" :disabled="submitting">
        <div class="compose-grid">
          <div class="min-w-0 flex flex-col">
            <div class="flex items-center gap-3">
              <input
                v-bind="field('compose-title')"
                v-model="title"
                type="text"
                :maxlength="MAX_POST_TITLE_LENGTH"
                class="compose-title min-w-0 flex-1"
                aria-label="帖子标题"
                placeholder="标题"
              />
              <span v-if="title.length" class="text-[0.8125rem] text-[var(--ds-color-text-3)] tabular-nums">{{ title.length }}/{{ MAX_POST_TITLE_LENGTH }}</span>
            </div>
            <p v-if="invalidId === 'compose-title'" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>

            <p v-if="invalidId === 'compose-body'" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>
            <Transition name="ds-fade" mode="out-in" @after-enter="focusInvalidBody">
              <div
                :key="editorMode"
                class="grid gap-3"
                :class="editorMode === 'split' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'"
              >
                <textarea
                  v-if="editorMode !== 'preview'"
                  ref="textareaEl" v-bind="field('compose-body')"
                  v-model="content"
                  rows="7"
                  :maxlength="MAX_POST_CONTENT_LENGTH"
                  class="compose-body"
                  aria-label="帖子正文"
                  placeholder="正文…"
                  @keydown="onEditorKeydown"
                />

                <div
                  v-if="editorMode !== 'write'"
                  class="compose-preview"
                  :class="{ 'border-l border-[var(--ds-color-border)] pl-4': editorMode === 'split' }"
                >
                  <Transition name="ds-fade" mode="out-in">
                    <div v-if="content.trim()" key="preview-body" class="md-prose" v-html="renderedPreview" />
                    <div v-else key="preview-empty" class="text-[0.8125rem] text-[var(--ds-color-text-3)]">暂无预览</div>
                  </Transition>
                </div>
              </div>
            </Transition>

            <div class="flex items-center justify-between flex-wrap gap-x-3 border-b border-[var(--ds-color-border)]">
              <div class="flex items-center gap-1">
                <button v-if="editorMode !== 'preview'" type="button" class="compose-tool"
                  :aria-expanded="formatOpen" aria-controls="compose-format" @click="formatOpen = !formatOpen">
                  格式
                </button>
                <span class="px-1 text-[0.8125rem] text-[var(--ds-color-muted)] tabular-nums">{{ content.length }} 字</span>
              </div>
              <div class="flex items-center gap-2">
                <button
                  v-for="m in [
                    { key: 'write', label: '编辑' },
                    { key: 'preview', label: '预览' },
                    { key: 'split', label: '分栏' },
                  ] as const"
                  v-show="m.key !== 'split' || canSplit"
                  :key="m.key"
                  type="button"
                  class="compose-tool mode-option"
                  :aria-pressed="editorMode === m.key"
                  @click="editorMode = m.key"
                >{{ m.label }}</button>
              </div>
            </div>
            <div v-show="formatOpen && editorMode !== 'preview'" id="compose-format"
              class="flex flex-wrap gap-1 py-1 border-b border-[var(--ds-color-border)]">
                <button type="button" class="compose-tool" aria-label="加粗" title="加粗" aria-keyshortcuts="Control+B Meta+B" @click="insertMarkdown('**', '**', '加粗文本')"><strong>B</strong></button>
                <button type="button" class="compose-tool" aria-label="斜体" title="斜体" aria-keyshortcuts="Control+I Meta+I" @click="insertMarkdown('*', '*', '斜体文本')"><em>I</em></button>
                <button type="button" class="compose-tool" aria-label="二级标题" title="二级标题" @click="insertMarkdown('\n## ', '', '小标题')">H2</button>
                <button type="button" class="compose-tool" aria-label="引用" title="引用" @click="insertMarkdown('\n> ', '', '引用内容')">引用</button>
                <button type="button" class="compose-tool" aria-label="行内代码" title="行内代码" @click="insertMarkdown('`', '`', '代码')">代码</button>
                <button type="button" class="compose-tool" aria-label="无序列表" title="无序列表" @click="insertMarkdown('\n- ', '', '列表项')">列表</button>
            </div>
          </div>

          <section aria-label="发布设置" class="min-w-0 lg:border-l lg:border-[var(--ds-color-border)] lg:pl-6">
            <h2 class="hidden lg:block font-semibold pt-2">发布设置</h2>
            <div v-if="!blog" class="flex flex-wrap gap-x-3 items-center justify-between pt-2">
              <div class="flex min-w-0 flex-1 gap-3 items-center">
                <label for="compose-block" class="shrink-0 text-sm text-[var(--ds-color-text-3)]">板块</label>
                <select v-bind="field('compose-block')" v-model="blockId" class="compose-board" :disabled="isEditMode">
                  <option v-if="!postableBlocks.some(b => b.id === blockId)" :value="blockId" disabled>
                    {{ isEditMode && selectedBlock ? selectedBlock.name : postableBlocks.length ? '请选择板块' : '暂无可用板块' }}
                  </option>
                  <option v-for="b in postableBlocks" :key="b.id" :value="b.id">
                    {{ b.name }}{{ b.isPrivate ? '（私密）' : '' }}
                  </option>
                </select>
              </div>
              <label v-if="!isEditMode && site.config.allowAnonymous" class="compose-choice">
                <input v-model="isAnonymous" type="checkbox" /> 匿名发布
              </label>
            </div>
            <p v-if="invalidId === 'compose-block'" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>
            <div class="flex flex-wrap items-center gap-x-4" role="radiogroup" aria-label="可见范围">
              <label
                v-for="opt in [
                  { val: 'public', label: '公开' },
                  { val: 'private', label: '仅自己' },
                  { val: 'selected', label: '指定用户' },
                ] as const"
                :key="opt.val" class="compose-choice"
              >
                <input v-model="visibility" type="radio" name="visibility" :value="opt.val" />
                {{ opt.label }}
              </label>
            </div>
            <Transition name="ds-expand">
              <div v-if="visibility === 'selected'" class="flex flex-col gap-1">
                <label class="text-[0.75rem] text-[var(--ds-color-text-3)]" for="compose-allow">
                  可见用户
                </label>
                <input
                  v-bind="field('compose-allow')"
                  v-model="allowedUserIdsText"
                  type="text"
                  class="ds-input"
                  placeholder="手机号 / 昵称 / 用户 ID"
                />
                <p v-if="invalidId === 'compose-allow'" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>
              </div>
            </Transition>

            <input
              ref="fileInputEl"
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              multiple
              class="hidden"
              @change="handleFilesSelected"
            />

            <div class="flex flex-wrap gap-x-5 items-center border-t border-[var(--ds-color-border)] mt-2 py-1">
              <button type="button" class="compose-tool" :disabled="images.length >= MAX_IMAGES_PER_POST" @click="fileInputEl?.click()">
                <IconSvg name="image" :size="18" /> 添加图片
                <span v-if="images.length" class="tabular-nums text-[0.8125rem]">{{ images.length }}/{{ MAX_IMAGES_PER_POST }}</span>
              </button>
              <label v-if="!isEditMode && pollsAvailable" class="compose-choice">
                <input v-model="pollEnabled" type="checkbox" />
                <IconSvg name="poll" :size="17" /> 添加投票
              </label>
            </div>
            <TransitionGroup v-if="images.length" name="ds-list" tag="div" class="flex flex-wrap gap-3 relative pb-3">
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
                      <span v-else-if="img.status === 'uploading'" key="uploading">上传中 {{ img.progress }}%</span>
                      <span v-else-if="img.status === 'checking'" key="checking">审核中…</span>
                      <span v-else-if="img.status === 'error'" key="error" class="text-red-300 leading-tight">{{ img.errorText }}</span>
                      <span v-else-if="img.visibility !== requiredMediaVisibility" key="mismatch" class="text-amber-300 font-semibold leading-tight">可见性不匹配，请移除重传</span>
                      <span v-else-if="img.status === 'review'" key="review" class="text-amber-300 font-semibold">待人工审核</span>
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

            </TransitionGroup>

            <PollEditor v-if="!isEditMode && pollsAvailable && pollEnabled"
              v-model:options="pollOptions" v-model:multiple="pollMultiple" v-model:hours="pollExpireHours"
              :field="field" :invalid-id="invalidId" :submit-error="submitError" />
          </section>
        </div>
      </fieldset>
      <div v-if="!isEditMode && draftStatus" class="flex flex-wrap justify-between items-center gap-2">
        <span
          role="status"
          class="text-[0.8125rem] tabular-nums text-[var(--ds-color-text-3)]"
          :class="{ '!text-[var(--ds-color-danger)]': saveFailed }"
        >
          {{ draftStatus }}
        </span>
        <button type="button" class="compose-tool" :disabled="submitting" @click="discardDraft">
          清空草稿
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media (min-width: 1024px) {
  .compose-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(320px, 29%, 400px);
    gap: 24px;
  }
  .compose-grid :is(.compose-body, .compose-preview) {
    min-height: clamp(300px, 42dvh, 520px);
  }
}

.compose-title,
.compose-body,
.compose-board {
  background: transparent;
  color: var(--ds-color-text);
  border: 0;
}
.compose-title {
  min-height: 48px;
  font-size: 1.25rem;
  font-weight: 600;
}
.compose-title::placeholder,
.compose-body::placeholder { color: var(--td-text-color-placeholder); }
.compose-title:focus:not([aria-invalid]),
.compose-body:focus:not([aria-invalid]) {
  outline: 2px solid transparent;
  box-shadow: inset 0 -1px var(--ds-color-brand);
}
.compose-body,
.compose-preview {
  width: 100%;
  min-height: 200px;
  font-size: 1rem;
  line-height: 1.75;
  padding-block: 8px;
}
.compose-body { resize: vertical; }
.compose-preview {
  max-height: 440px;
  overflow-y: auto;
}
.compose-board {
  min-width: 0;
  max-width: min(70%, 240px);
  min-height: 44px;
  font-size: 1rem;
  cursor: pointer;
}
.compose-board option { background: var(--ds-color-surface); }
.compose-choice,
.compose-tool {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  font-size: 0.875rem;
  color: var(--ds-color-text-2);
  cursor: pointer;
}
.compose-choice input {
  width: 16px;
  height: 16px;
  accent-color: var(--ds-color-brand);
}
.compose-tool:disabled { opacity: 0.5; cursor: default; }
.compose-tool:hover:not(:disabled),
.mode-option[aria-pressed="true"] { color: var(--ds-color-brand-text); }
.mode-option[aria-pressed="true"] {
  font-weight: 600;
  box-shadow: inset 0 -2px currentColor;
}
@media (min-width: 768px) {
  .compose-title { font-size: 1.5rem; }
  .compose-body,
  .compose-preview { min-height: 280px; }
}
</style>
