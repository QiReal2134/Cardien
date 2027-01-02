<script lang="ts">
import { UPLOAD_MIME_TO_EXT } from '@shared/upload-extensions';
import {
  ALLOWED_AUDIO_MIME_TYPES,
  ALLOWED_FILE_MIME_TYPES,
  ALLOWED_UPLOAD_MIME_SET,
  ALLOWED_VIDEO_MIME_TYPES,
} from '@shared/constants';

const MIME_ALIASES: Readonly<Record<string, string>> = {
  'application/x-zip-compressed': 'application/zip',
  'application/x-zip': 'application/zip',
  'multipart/x-zip': 'application/zip',
  'audio/x-m4a': 'audio/mp4',
  'audio/m4a': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'audio/mp3': 'audio/mpeg',
  'audio/x-mpeg': 'audio/mpeg',
  'application/ogg': 'audio/ogg',
  'text/x-markdown': 'text/markdown',
  'image/jpg': 'image/jpeg',
};

// Keep alternate extensions in addition to each upload format's canonical extension.
const EXT_TO_UPLOAD_MIME: Readonly<Record<string, string>> = {
  ...Object.fromEntries(Object.entries(UPLOAD_MIME_TO_EXT).map(([mime, ext]) => [ext, mime])),
  jpeg: 'image/jpeg',
  oga: 'audio/ogg',
  markdown: 'text/markdown',
};

function resolveAttachmentMime(file: Pick<File, 'name' | 'type'>): string | null {
  const raw = (file.type || '').split(';')[0]!.trim().toLowerCase();
  if (raw && raw !== 'application/octet-stream') {
    const mapped = MIME_ALIASES[raw] ?? raw;
    return ALLOWED_UPLOAD_MIME_SET.has(mapped) ? mapped : null;
  }
  const dot = file.name.lastIndexOf('.');
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    const mapped = EXT_TO_UPLOAD_MIME[ext];
    if (mapped && ALLOWED_UPLOAD_MIME_SET.has(mapped)) return mapped;
  }
  return null;
}

const attachmentAccept = [
  ...ALLOWED_AUDIO_MIME_TYPES,
  ...ALLOWED_VIDEO_MIME_TYPES,
  ...ALLOWED_FILE_MIME_TYPES,
  '.mp3,.ogg,.wav,.weba,.m4a,.mp4,.webm,.md,.markdown,.txt,.pdf,.zip',
].join(',');
</script>

<script setup lang="ts">
import { PollEditor } from '@web/installed';
import { computed, onUnmounted, reactive, ref, watch, type Ref } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import {
  ATTACHMENT_VERIFY_TIMEOUT_MS,
  MAX_IMAGE_SIZE_BYTES,
  MAX_IMAGES_PER_POST,
  MAX_POLL_OPTIONS,
  MAX_SERIES_NAME_LENGTH,
  MAX_TAGS_PER_POST,
  MIN_POLL_OPTIONS,
  RECOMMENDED_COMPRESSED_IMAGE_BYTES,
  type MediaVisibility,
  type PostVisibility,
  type PostStatus,
} from '@shared/constants';
import { POST_KIND_LABELS, type PostKind } from '@shared/post-kind';
import { formatAttachmentSizeLimit, formatUploadSizeError, getAttachmentSizeLimit } from '@shared/levels';
import { api, ApiError, uploadFileToPresignedUrl, uploadMultipartFile, type UploadCompletedPart, type UploadCompleteResult } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';
import MarkdownEditor from './MarkdownEditor.vue';
import { computeAttachmentSha256 } from '@web/utils/attachment-hash';
import { compressImageForUpload, formatBytes } from '@web/utils/image-compress';
import { formatShanghaiTime } from '@web/utils/format';
import { useFieldError } from '@web/composables/useFieldError';
import { composeRouteKey } from '@web/composables/usePostNavigation';
import { useUnsavedChanges } from '@web/composables/useUnsavedChanges';
import { confirmAction } from '@web/composables/useConfirm';
import { campusBoard, campusTopic, type CampusTopic } from '@web/utils/campus-topics';
import IconSvg from '@web/components/IconSvg.vue';

interface UploadEntry {
  localId: string;
  order: number;
  mediaId?: string;
  visibility: MediaVisibility;
  status: 'compressing' | 'uploading' | 'checking' | 'approved' | 'review' | 'error';
  cancel?: () => void;
  progress: number;
  sizeText: string;
  errorText?: string;
}

interface UploadedImageEntry extends UploadEntry {
  previewUrl: string;
}

interface UploadedAttachmentEntry extends UploadEntry {
  name: string;
  mimeType: string;
  mediaKind: 'audio' | 'video' | 'file';
  status: Exclude<UploadEntry['status'], 'compressing'>;
}

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const prefs = usePrefsStore();
const site = useSiteStore();
const isSiteOwner = computed(() => auth.user?.role === 'super_admin');
const allowUserPlaceholder = computed(() =>
  isSiteOwner.value ? '用户名 / 昵称 / 手机号 / 用户 ID' : '用户名 / 昵称 / 用户 ID'
);

// App keys the editor by edit ID or template and board. Keep the outgoing editor's mode stable
// during the leave transition so it never writes a post into the new draft.
const editPostId = typeof route.query.edit === 'string' ? route.query.edit.trim() : '';
const isEditMode = Boolean(editPostId);
const requestedKind = route.query.postKind === 'article' || route.query.postKind === 'moment'
  ? route.query.postKind : undefined;
const postKind = ref<PostKind>(requestedKind ?? 'moment');
const isArticle = computed(() => postKind.value === 'article');
const kindLabel = computed(() => POST_KIND_LABELS[postKind.value]);
const originalStatus = ref<PostStatus>();
let originalFields: ReturnType<typeof draftFields> | undefined;
let originalMediaIds: string[] = [];
let originalCanonicalUrl: string | undefined;
const commaSeparatedTags = ref(false);
let nextMediaOrder = 0;
const editableSchedule = computed(() => !isEditMode || ['draft', 'scheduled', 'published'].includes(originalStatus.value ?? ''));
const editReady = ref(!isEditMode);
const editBlockIsPrivate = ref(false);
let editSeq = 0;
let submitSeq = 0;
const loadingEdit = ref(false);

const blockId = ref('');
const title = ref('');
const content = ref('');
const slug = ref('');
const seriesName = ref('');
const tagsText = ref('');
const scheduledAtLocal = ref('');
const tocEnabled = ref(true);
const seoMetaTitle = ref('');
const seoMetaDescription = ref('');
const seoKeywords = ref('');
const isAnonymous = ref(false);
const visibility = ref<PostVisibility>('public');
const allowedUserIdsText = ref('');

const pollsAvailable = computed(() => site.isPluginEnabled('polls'));
const pollEnabled = ref(false);
const pollMultiple = ref(false);
const pollExpireHours = ref('');
const pollOptions = ref<string[]>(['', '']);
const hasPollContent = computed(() => pollEnabled.value && pollOptions.value.some(option => option.trim()));
const editorSession = ref(0);
const fileInputEl = ref<HTMLInputElement | null>(null);
const attachInputEl = ref<HTMLInputElement | null>(null);
const attachmentLimit = computed(() => getAttachmentSizeLimit(auth.user));
const attachmentLimitText = computed(() => formatAttachmentSizeLimit(attachmentLimit.value));
const images = ref<UploadedImageEntry[]>([]);
const attachments = ref<UploadedAttachmentEntry[]>([]);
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
const mediaCount = computed(() => images.value.length + attachments.value.length);
const remainingMedia = computed(() => Math.max(0, MAX_IMAGES_PER_POST - mediaCount.value));
const remainingAttachments = computed(() => Math.min(remainingMedia.value, Math.max(0, 6 - attachments.value.length)));

function draftFields() {
  return {
    postKind: postKind.value, blockId: blockId.value, title: title.value, content: content.value,
    isAnonymous: isAnonymous.value, visibility: visibility.value, allowedUserIdsText: allowedUserIdsText.value,
    pollEnabled: pollEnabled.value, pollMultiple: pollMultiple.value, pollExpiresHours: Number(pollExpireHours.value),
    pollOptions: [...pollOptions.value], slug: slug.value, seriesName: seriesName.value,
    tagsText: tagsText.value, scheduledAtLocal: scheduledAtLocal.value, tocEnabled: tocEnabled.value,
    seoMetaTitle: seoMetaTitle.value, seoMetaDescription: seoMetaDescription.value, seoKeywords: seoKeywords.value,
  };
}

function editSnapshot() {
  return JSON.stringify([draftFields(), images.value.map(image => image.localId),
    attachments.value.map(file => file.localId)]);
}

function hasUnsavedChanges() {
  if (submitted.value) return false;
  if (isEditMode) return editReady.value && editSnapshot() !== initialEdit;
  return mediaCount.value > 0 || (hasDraftContent() && (!draftSavedAt.value || noLocalDraft.value));
}

const draftStatus = computed(() => {
  if (!hasDraftContent() && !mediaCount.value) return '';
  if (noLocalDraft.value || !auth.currentUid) return '仅本次保留';
  if (saveFailed.value) return '保存失败';
  if (mediaCount.value) return draftSavedAt.value ? '文字已保存，附件未保存' : '未保存';
  return draftSavedAt.value ? '已自动保存 ' + formatShanghaiTime(draftSavedAt.value) : '未保存';
});
let isUnmounted = false;

const postableBlocks = computed(() => site.blocks.filter((b) => b.canPost !== false));

// A draft or an existing post takes precedence over the board we arrived from.
const requestedBlock = typeof route.query.block === 'string' ? route.query.block.trim() : '';
const requestedTopic = route.query.topic;
const activeTopic = ref<CampusTopic>();
const unavailableTopic = ref('');
const preserveDraft = ref(false);
let starterSnapshot = '';
function defaultBlockId() {
  const list = postableBlocks.value;
  const requested = !isEditMode && requestedBlock
    ? list.find(b => b.slug === requestedBlock)
    : undefined;
  return (requested ?? list[0])?.id || '';
}

const selectedBlock = computed(
  () => site.blocks.find((b) => b.id === blockId.value || b.slug === blockId.value) ?? null
);

const noLocalDraft = computed(() =>
  preserveDraft.value || isAnonymous.value || visibility.value !== 'public' || Boolean(selectedBlock.value?.isPrivate)
);

const requiredMediaVisibility = computed<MediaVisibility>(() =>
  visibility.value === 'public' && !editBlockIsPrivate.value && !selectedBlock.value?.isPrivate ? 'public' : 'private'
);

const readyMediaIds = computed(() => {
  const ready = [...images.value, ...attachments.value]
    .filter(m => m.status === 'approved' || m.status === 'review')
    .sort((a, b) => a.order - b.order)
    .map(m => m.mediaId).filter((id): id is string => Boolean(id));
  return [...new Set(ready)];
});

const hasUploadingImage = computed(() =>
  images.value.some((i) => i.status === 'compressing' || i.status === 'uploading' || i.status === 'checking') ||
  attachments.value.some((a) => a.status === 'uploading' || a.status === 'checking')
);

const hasFailedImage = computed(() =>
  images.value.some((i) => i.status === 'error') ||
  attachments.value.some((a) => a.status === 'error')
);

const blocksKnown = computed(() =>
  !isEditMode || Boolean(selectedBlock.value) || site.blocks.length > 0
);

const hasVisibilityMismatchMedia = computed(() => {
  if (!blocksKnown.value && visibility.value === 'public') return false;
  return [...images.value, ...attachments.value].some(
    (i) => (i.status === 'approved' || i.status === 'review') && i.visibility !== requiredMediaVisibility.value
  );
});

function isImageVisibilityMismatch(img: UploadedImageEntry): boolean {
  if (!blocksKnown.value && visibility.value === 'public') return false;
  return img.visibility !== requiredMediaVisibility.value;
}

function loadDraftForCurrentUser() {
  const uid = auth.currentUid;
  if (!uid) return;
  const saved = prefs.readComposeDraft(uid);
  const topic = campusTopic(requestedTopic, site.config.campusTopicsEnabled,
    site.config.allowAnonymous, pollsAvailable.value);
  // Drafts predating postKind were written in the full editor, even before a title was typed.
  const draftKind = saved?.postKind ?? 'article';
  const differentKind = Boolean(saved && requestedKind && draftKind !== requestedKind);
  if (topic && !topic.anonymous && saved?.topicId === topic.id && !differentKind) {
    activeTopic.value = topic;
  } else if (topic) {
    // Keep a separate unfinished draft intact, including on publish, discard or account switch.
    preserveDraft.value = Boolean(saved);
    activeTopic.value = topic;
    blockId.value = campusBoard(postableBlocks.value, topic)?.id ?? '';
    postKind.value = requestedKind ?? (topic.title ? 'article' : 'moment');
    title.value = isArticle.value ? topic.title : '';
    content.value = isArticle.value ? topic.body ?? '' : [topic.title, topic.body].filter(Boolean).join('\n\n');
    tagsText.value = topic.tag;
    isAnonymous.value = Boolean(topic.anonymous);
    if (topic.options) {
      pollEnabled.value = true;
      pollOptions.value = [...topic.options];
      pollExpireHours.value = '72';
    }
    starterSnapshot = JSON.stringify(draftFields());
    return;
  } else if (requestedTopic === 'anonymous' || requestedTopic === 'poll') {
    // A bookmark can outlive a site setting. Never substitute an ordinary signed post.
    preserveDraft.value = Boolean(saved);
    unavailableTopic.value = requestedTopic === 'anonymous' ? '匿名投稿未开启' : '投票未开启';
    return;
  }
  if (!saved) return;
  if (differentKind) {
    preserveDraft.value = true;
    return;
  }
  postKind.value = draftKind;

  if (saved.blockId) {
    // A removed or read-only board must not silently redirect a saved draft.
    const board = postableBlocks.value.find(b => b.id === saved.blockId || b.slug === saved.blockId);
    blockId.value = board?.id ?? saved.blockId;
  }
  title.value = saved.title;
  content.value = saved.content;
  slug.value = saved.slug ?? '';
  seriesName.value = saved.seriesName ?? '';
  tagsText.value = saved.tagsText ?? '';
  scheduledAtLocal.value = saved.scheduledAtLocal ?? '';
  seoMetaTitle.value = saved.seoMetaTitle ?? '';
  seoMetaDescription.value = saved.seoMetaDescription ?? '';
  seoKeywords.value = saved.seoKeywords ?? '';
  tocEnabled.value = saved.tocEnabled !== false;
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
  if (starterSnapshot && starterSnapshot === JSON.stringify(draftFields())) return false;
  return Boolean(
    title.value.trim() ||
      content.value.trim() ||
      allowedUserIdsText.value.trim() || seriesName.value.trim() || slug.value.trim() ||
      tagsText.value.trim() || scheduledAtLocal.value || !tocEnabled.value ||
      seoMetaTitle.value.trim() || seoMetaDescription.value.trim() || seoKeywords.value.trim() ||
      hasPollContent.value
  );
}

function saveDraftNow() {
  cancelDraftSave();
  if (submitted.value || isEditMode || preserveDraft.value) return;
  const ownerUid = auth.currentUid ?? (auth.sessionExpired ? auth.lastKnownUid : null);
  if (!ownerUid) return;
  if (!hasDraftContent() || noLocalDraft.value) {
    prefs.clearComposeDraft(ownerUid);
    draftSavedAt.value = null;
    return;
  }
  const saved = prefs.saveComposeDraft(ownerUid, { ...draftFields(), topicId: activeTopic.value?.id });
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
    if (!preserveDraft.value) prefs.clearComposeDraft(auth.currentUid);
    return;
  }
  draftTimer = window.setTimeout(() => saveDraftNow(), 500);
}

function resetComposeFields() {
  cancelDraftSave();
  starterSnapshot = '';
  activeTopic.value = undefined;
  unavailableTopic.value = '';
  for (const img of images.value) {
    img.cancel?.();
    releasePreview(img.previewUrl);
  }
  images.value = [];
  for (const entry of attachments.value) entry.cancel?.();
  attachments.value = [];
  editorSession.value++;
  clearError();
  blockId.value = defaultBlockId();
  title.value = '';
  content.value = '';
  slug.value = '';
  seriesName.value = '';
  tagsText.value = '';
  scheduledAtLocal.value = '';
  tocEnabled.value = true;
  seoMetaTitle.value = '';
  seoMetaDescription.value = '';
  seoKeywords.value = '';
  isAnonymous.value = false;
  visibility.value = 'public';
  allowedUserIdsText.value = '';
  pollEnabled.value = false;
  pollMultiple.value = false;
  pollExpireHours.value = '';
  pollOptions.value = ['', ''];
  draftSavedAt.value = null;
}

function clearCurrentDraft() {
  resetComposeFields();
  // Clearing text must not silently switch an anonymous submission to a signed one.
  if (requestedTopic === 'anonymous') loadDraftForCurrentUser();
}

async function discardDraft() {
  const session = editorSession.value;
  const ok = await confirmAction({
    title: '清空草稿',
    message: '确定清空当前草稿吗？',
    confirmText: '清空',
    danger: true,
  });
  if (!ok || isUnmounted || session !== editorSession.value) return;
  if (!preserveDraft.value) prefs.clearComposeDraft(auth.currentUid ?? auth.lastKnownUid);
  restoring = true;
  try {
    clearCurrentDraft();
    submitted.value = false;
    saveFailed.value = false;
    pendingSubmittedWithCare.value = false;
    careNotice.value = '';
  } finally {
    restoring = false;
  }
  site.notify('已清空草稿', 'info', 2000);
}

useUnsavedChanges(hasUnsavedChanges, '离开后未保存的内容将丢失。', {
  flush: () => { if (draftTimer !== null) saveDraftNow(); },
  queryKey: composeRouteKey,
});

function cancelCompose() {
  if (submitting.value) return;
  if (window.history.state?.back) {
    router.back();
  } else if (isEditMode) {
    void router.replace('/post/' + encodeURIComponent(editPostId));
  } else if (requestedBlock && postableBlocks.value.some(b => b.slug === requestedBlock)) {
    void router.replace({ path: '/articles', query: { block: requestedBlock } });
  } else {
    void router.replace('/');
  }
}

function enqueueUpload<T extends UploadEntry>(list: Ref<T[]>, entry: T, signal: AbortSignal) {
  const index = list.value.push(entry) - 1;
  return () => {
    if (signal.aborted || isUnmounted) return true;
    // Appends leave the slot stable. Removing an earlier file can shift the entry.
    const items = list.value;
    return items[index]?.localId !== entry.localId && !items.some(item => item.localId === entry.localId);
  };
}

function markUploaded(entry: UploadEntry, status: string) {
  entry.status = status === 'review' ? 'review' : 'approved';
  entry.progress = 100;
}

function finishUpload(entry: UploadEntry, done: UploadCompleteResult, blocked: string) {
  if (done.status === 'blocked') {
    entry.status = 'error';
    entry.errorText = done.message || blocked;
  } else {
    markUploaded(entry, done.status);
  }
}

function releasePreview(url: string) {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url);
}

function takeFiles(evt: Event) {
  const input = evt.target as HTMLInputElement;
  const files = Array.from(input.files || []);
  input.value = '';
  return files;
}

function handleFilesSelected(evt: Event) {
  void addImages(takeFiles(evt));
}

async function addImages(files: File[]) {
  if (!files.length || submitting.value) return;
  const session = editorSession.value;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }

  const remaining = remainingMedia.value;
  if (files.length > remaining) {
    site.notify(`图片和附件共限 ${MAX_IMAGES_PER_POST} 个`, 'warning');
  }

  for (const file of files.slice(0, remaining)) {
    if (isUnmounted || session !== editorSession.value || !remainingMedia.value) return;
    const mediaVisibility = requiredMediaVisibility.value;
    const controller = new AbortController();
    const entry = reactive<UploadedImageEntry>({
      order: nextMediaOrder++,
      localId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      previewUrl: '',
      visibility: mediaVisibility,
      status: 'compressing',
      cancel: () => controller.abort(),
      progress: 5,
      sizeText: formatBytes(file.size),
    });
    const inactive = enqueueUpload(images, entry, controller.signal);

    try {
      const compressed = await compressImageForUpload(file, {
        targetMaxBytes: RECOMMENDED_COMPRESSED_IMAGE_BYTES,
        maxDimension: 1920,
        onProgress: (p) => {
          entry.progress = Math.round(p.percent * 0.35);
        },
      });
      if (inactive()) {
        releasePreview(compressed.previewUrl);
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
      }, { signal: controller.signal });
      if (inactive()) continue;

      entry.mediaId = presign.mediaId;

      if (presign.deduplicated) {
        markUploaded(entry, presign.status);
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
        presign.requiredHeaders,
        controller.signal
      );
      if (inactive()) continue;

      entry.status = 'checking';
      entry.progress = 90;

      const done = await api.completeUpload({ mediaId: presign.mediaId }, { signal: controller.signal });
      if (inactive()) continue;
      finishUpload(entry, done, '图片未通过安全审核');
    } catch (err) {
      if (inactive()) continue;
      entry.status = 'error';
      entry.errorText = err instanceof Error ? err.message : '图片处理或上传失败';
    } finally {
      entry.cancel = undefined;
    }
  }
}

function removeImage(localId: string) {
  const idx = images.value.findIndex((i) => i.localId === localId);
  if (idx !== -1) {
    const [removed] = images.value.splice(idx, 1);
    removed?.cancel?.();
    if (removed) releasePreview(removed.previewUrl);
  }
}

function handleAttachSelected(evt: Event) {
  void addAttachments(takeFiles(evt));
}

async function addAttachments(files: File[]) {
  if (!files.length || submitting.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const session = editorSession.value;
  const warnings = new Set<string>();
  const accepted: Array<{ file: File; mime: string }> = [];
  for (const file of files) {
    if (file.size <= 0) {
      warnings.add('文件不能为空');
      continue;
    }
    const mime = resolveAttachmentMime(file);
    if (!mime) {
      warnings.add('不支持的媒体或附件格式');
      continue;
    }
    // The file picker can override `accept`. This path sends original bytes without image compression.
    const isImage = mime.startsWith('image/');
    const limit = isImage ? MAX_IMAGE_SIZE_BYTES : attachmentLimit.value;
    if (file.size > limit) {
      warnings.add(formatUploadSizeError(limit, isImage));
      continue;
    }
    accepted.push({ file, mime });
  }
  for (const warning of warnings) site.notify(warning, 'warning');
  if (accepted.length > remainingAttachments.value) {
    site.notify(`还可添加 ${remainingAttachments.value} 个附件`, 'warning');
  }
  for (const { file, mime } of accepted.slice(0, remainingAttachments.value)) {
    if (isUnmounted || session !== editorSession.value || !remainingAttachments.value) return;
    const kind: 'audio' | 'video' | 'file' = mime.startsWith('audio/')
      ? 'audio'
      : mime.startsWith('video/')
        ? 'video'
        : 'file';
    const mediaVisibility = requiredMediaVisibility.value;
    const controller = new AbortController();
    const entry = reactive<UploadedAttachmentEntry>({
      order: nextMediaOrder++,
      localId: `att-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name: file.name,
      mimeType: mime,
      mediaKind: kind,
      visibility: mediaVisibility,
      status: 'uploading',
      progress: 0,
      cancel: () => controller.abort(),
      sizeText: formatBytes(file.size),
    });
    const inactive = enqueueUpload(attachments, entry, controller.signal);
    let activeMultipartMediaId: string | undefined;
    function abortActiveUpload() {
      const mediaId = activeMultipartMediaId;
      activeMultipartMediaId = undefined;
      if (mediaId) void api.abortMultipartUpload({ mediaId }).catch(() => {});
    }
    try {
      const sha256 = await computeAttachmentSha256(file, controller.signal, fraction => {
        entry.progress = Math.round(fraction * 20);
      });
      if (controller.signal.aborted || isUnmounted || session !== editorSession.value || !attachments.value.includes(entry)) continue;
      const currentMediaVisibility = requiredMediaVisibility.value;
      entry.visibility = currentMediaVisibility;
      const presign = await api.presignUpload({
        sha256,
        sizeBytes: file.size,
        mimeType: mime,
        visibility: currentMediaVisibility,
        purpose: 'attachment',
        filename: file.name,
        allowMultipart: true,
      }, { signal: controller.signal });
      if (inactive()) {
        if (presign.multipart) {
          void api.abortMultipartUpload({ mediaId: presign.mediaId }).catch(() => {});
        }
        continue;
      }
      entry.mediaId = presign.mediaId;
      if (presign.deduplicated) {
        markUploaded(entry, presign.status);
        continue;
      }
      let completedParts: UploadCompletedPart[] | undefined;
      if (presign.multipart) {
        activeMultipartMediaId = presign.mediaId;
        completedParts = await uploadMultipartFile({
          mediaId: presign.mediaId,
          blob: file,
          partSize: presign.multipart.partSize,
          partCount: presign.multipart.partCount,
          onProgress: (pct) => { entry.progress = 20 + Math.round(pct * 0.7); },
          signal: controller.signal,
        });
      } else {
        if (!presign.uploadUrl) throw new Error('未返回上传地址');
        await uploadFileToPresignedUrl(
          presign.uploadUrl,
          file,
          mime,
          (pct) => { entry.progress = 20 + Math.round(pct * 0.7); },
          presign.requiredHeaders,
          controller.signal,
        );
      }
      if (inactive()) {
        abortActiveUpload();
        continue;
      }
      entry.status = 'checking';
      activeMultipartMediaId = undefined;
      const done = await api.completeUpload(
        completedParts ? { mediaId: presign.mediaId, parts: completedParts } : { mediaId: presign.mediaId },
        { timeoutMs: ATTACHMENT_VERIFY_TIMEOUT_MS, signal: controller.signal },
      );
      if (inactive()) continue;
      finishUpload(entry, done, '附件未通过审核');
    } catch (err) {
      abortActiveUpload();
      if (inactive()) continue;
      entry.status = 'error';
      entry.errorText = err instanceof Error ? err.message : '附件上传失败';
    } finally {
      entry.cancel = undefined;
    }
  }
}

function removeAttachment(localId: string) {
  const idx = attachments.value.findIndex((a) => a.localId === localId);
  if (idx !== -1) attachments.value.splice(idx, 1)[0]?.cancel?.();
}

function parseTagList(): string[] {
  const separator = commaSeparatedTags.value ? /[,，]/ : /[,，\s]+/;
  return [...new Set(tagsText.value.split(separator).map(s => s.trim()).filter(Boolean))].slice(0, MAX_TAGS_PER_POST);
}

function buildCustomSeoPayload() {
  const metaTitle = seoMetaTitle.value.trim();
  const metaDescription = seoMetaDescription.value.trim();
  const keywords = seoKeywords.value.trim();
  const canonicalUrl = originalCanonicalUrl;
  if (!metaTitle && !metaDescription && !keywords && !canonicalUrl) return undefined;
  return {
    ...(canonicalUrl ? { canonicalUrl } : {}),
    ...(metaTitle ? { metaTitle } : {}),
    ...(metaDescription ? { metaDescription } : {}),
    ...(keywords ? { keywords } : {}),
  };
}

const canWithdraw = computed(() => isEditMode && ['published', 'scheduled', 'pending'].includes(originalStatus.value ?? ''));
const primaryAction = computed(() => {
  if (scheduledAtLocal.value && editableSchedule.value) return '定时发布';
  if (!isEditMode || originalStatus.value === 'draft') return '发布';
  if (originalStatus.value === 'scheduled') return '立即发布';
  return '保存修改';
});

async function saveDraft() {
  if (canWithdraw.value) {
    const session = editorSession.value;
    const ok = await confirmAction({
      title: '撤回为草稿？', message: isArticle.value ? title.value : content.value.slice(0, 60), confirmText: '撤回', danger: true,
    });
    if (!ok || isUnmounted || session !== editorSession.value) return;
  }
  await submitPost(true);
}

async function submitPost(submitAsDraft = false) {
  if (submitting.value || !editReady.value || loadingEdit.value) return;
  clearError();
  careNotice.value = '';
  pendingSubmittedWithCare.value = false;

  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }

  const trimmedTitle = title.value.trim();
  const trimmedContent = content.value.trim();
  if (!isEditMode && isAnonymous.value && !site.config.allowAnonymous) {
    submitError.value = '匿名发布已关闭';
    return;
  }
  // Empty poll controls can disappear when the plugin is disabled. Never discard filled options.
  if (!isEditMode && hasPollContent.value && !pollsAvailable.value) {
    submitError.value = '投票已关闭';
    return;
  }
  if (isArticle.value && !trimmedTitle) {
    fail('compose-title', '请填写长文标题');
    return;
  }
  if (!trimmedContent) {
    fail('compose-body', isArticle.value ? '请填写正文' : '请填写说说内容');
    return;
  }
  if (hasUploadingImage.value) {
    submitError.value = '请等待上传完成';
    return;
  }
  if (hasFailedImage.value) {
    submitError.value = '存在上传失败的文件';
    return;
  }
  if (hasVisibilityMismatchMedia.value) {
    submitError.value = '可见性不匹配，请移除重传';
    return;
  }
  if (!isEditMode && !postableBlocks.value.some(b => b.id === blockId.value)) {
    fail('compose-block', postableBlocks.value.length ? '请选择板块' : '暂无可用板块');
    return;
  }

  const cleanSlug = isArticle.value ? slug.value.trim().toLowerCase() || undefined : undefined;
  const cleanSeries = isArticle.value ? seriesName.value.trim() || undefined : undefined;
  const parsedTags = parseTagList();
  const customSeo = isArticle.value ? buildCustomSeoPayload() : undefined;
  let targetStatus: 'published' | 'draft' | 'scheduled' = submitAsDraft ? 'draft' : 'published';
  let scheduledIso: string | undefined;
  if (!submitAsDraft && editableSchedule.value && scheduledAtLocal.value) {
    const dt = new Date(scheduledAtLocal.value);
    if (Number.isNaN(dt.getTime()) || dt.getTime() <= Date.now()) {
      submitError.value = '定时发布时间须晚于当前时间';
      return;
    }
    targetStatus = 'scheduled';
    scheduledIso = dt.toISOString();
  }

  let validPollOptions: string[] | undefined;
  let pollDurationHours: number | undefined;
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
    if (pollExpireHours.value) pollDurationHours = Number(pollExpireHours.value);
  }

  const allowedUserIds =
    visibility.value === 'selected'
      ? allowedUserIdsText.value
          .split(/[\s,，;；]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  if (visibility.value === 'selected' && (!allowedUserIds || allowedUserIds.length === 0)) {
    fail(
      'compose-allow',
      isSiteOwner.value
        ? '请填写至少一位用户的用户名、昵称、手机号或 ID'
        : '请填写至少一位用户的用户名、昵称或 ID'
    );
    return;
  }

  const seq = ++submitSeq;
  const owner = auth.currentUid;
  const isCurrent = () => !isUnmounted && submitSeq === seq && auth.currentUid === owner;
  submitting.value = true;
  try {
    if (isEditMode) {
      // Keep untouched fields out of PATCH. Another editor may have changed
      // them since this form loaded, including the post's visibility.
      const before = originalFields;
      if (!before) return;
      const patch: Parameters<typeof api.updatePost>[0] = { id: editPostId };
      if (isArticle.value && title.value !== before.title) patch.title = trimmedTitle;
      if (content.value !== before.content) patch.content = trimmedContent;
      if (slug.value !== before.slug) patch.slug = cleanSlug ?? null;
      if (seriesName.value !== before.seriesName) patch.seriesName = cleanSeries ?? null;
      if (tagsText.value !== before.tagsText) patch.tags = parsedTags;
      if (tocEnabled.value !== before.tocEnabled) patch.tocEnabled = tocEnabled.value;
      if (seoMetaTitle.value !== before.seoMetaTitle || seoMetaDescription.value !== before.seoMetaDescription ||
          seoKeywords.value !== before.seoKeywords) patch.customSeo = customSeo ?? null;
      if (visibility.value !== before.visibility || allowedUserIdsText.value !== before.allowedUserIdsText) {
        patch.visibility = visibility.value;
        if (allowedUserIds) patch.allowedUserIds = allowedUserIds;
      }
      const ids = readyMediaIds.value;
      if (ids.length !== originalMediaIds.length || ids.some((id, i) => id !== originalMediaIds[i])) {
        patch.mediaIds = ids;
      }
      if (submitAsDraft || originalStatus.value === 'draft' ||
          (targetStatus === 'scheduled' && originalStatus.value !== 'scheduled') ||
          (originalStatus.value === 'scheduled' && targetStatus === 'published')) {
        patch.status = targetStatus;
      }
      if (scheduledIso && scheduledAtLocal.value !== before.scheduledAtLocal) patch.scheduledAt = scheduledIso;
      if (Object.keys(patch).length === 1) {
        site.notify('没有修改');
        return;
      }
      const res = await api.updatePost(patch);
      if (!isCurrent()) return;
      submitted.value = true;
      const status = res.status ?? res.post?.status ?? (submitAsDraft ? 'draft' : originalStatus.value);
      site.notify(status === 'pending' ? '修改已提交，等待审核' : status === 'draft' ? '已保存草稿'
        : status === 'scheduled' ? '已设定时发布' : status === 'published' && originalStatus.value !== 'published'
          ? '发布成功' : '已保存修改', 'success');
      const target = status === 'draft' || status === 'scheduled' || status === 'pending'
        ? '/me' : '/post/' + encodeURIComponent(res.post?.slug || editPostId);
      void site.refreshBlocks(true);
      if (!submitAsDraft && window.history.state?.back?.split(/[?#]/)[0] === target) router.back();
      else void router.replace(target);
      return;
    }

    const blk = selectedBlock.value;
    const res = await api.createPost({
      blockId: blk?.id || blockId.value || undefined,
      block: blk?.slug || undefined,
      postKind: postKind.value,
      ...(isArticle.value ? { title: trimmedTitle } : {}),
      content: trimmedContent,
      ...(cleanSlug ? { slug: cleanSlug } : {}),
      ...(cleanSeries ? { seriesName: cleanSeries } : {}),
      ...(parsedTags.length ? { tags: parsedTags } : {}),
      status: targetStatus,
      ...(scheduledIso ? { scheduledAt: scheduledIso } : {}),
      tocEnabled: isArticle.value && tocEnabled.value,
      ...(customSeo ? { customSeo } : {}),
      isAnonymous: isAnonymous.value,
      visibility: visibility.value,
      allowedUserIds,
      mediaIds: readyMediaIds.value.length ? readyMediaIds.value : undefined,
      ...(validPollOptions ? { pollOptions: validPollOptions, pollMultiple: pollMultiple.value, pollDurationHours } : {}),
    });

    if (!isCurrent()) return;
    submitted.value = true;
    cancelDraftSave();
    if (!preserveDraft.value) prefs.clearComposeDraft(owner);
    if (site.isPluginEnabled('levels') && res.expAwarded && auth.user) {
      auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + res.expAwarded });
    }

    if (res.careNotice) {
      careNotice.value = res.careNotice;
    }

    if (res.status === 'published' && visibility.value === 'public') void site.refreshBlocks(true);
    if (res.status === 'draft' || res.status === 'scheduled') {
      site.notify(res.status === 'draft' ? '已存为草稿' : '已设定时发布', 'success');
      void router.replace('/me');
    } else if (res.status === 'pending') {
      site.notify(res.message || '已提交，等待审核', 'info', 4500);
      if (res.careNotice) {
        clearCurrentDraft();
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
  [draftFields, () => selectedBlock.value?.isPrivate],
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
      preserveDraft.value = false;
      postKind.value = requestedKind ?? 'moment';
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
  else if (!hasDraftContent() && !mediaCount.value) {
    blockId.value = activeTopic.value ? campusBoard(list, activeTopic.value)?.id ?? '' : defaultBlockId();
  }
});

watch([postKind, visibility, pollEnabled, pollsAvailable], clearError);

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
      submitError.value = '动态不存在';
      return;
    }
    if (p.blockId) blockId.value = p.blockId;
    editBlockIsPrivate.value = Boolean((p as { blockIsPrivate?: boolean }).blockIsPrivate);
    postKind.value = p.postKind ?? 'article';
    title.value = isArticle.value ? p.title || '' : '';
    content.value = p.content || '';
    slug.value = p.slug || '';
    seriesName.value = p.seriesName || '';
    const tagNames = (p.tags ?? []).map(t => t.name);
    commaSeparatedTags.value = tagNames.some(name => /\s/.test(name));
    tagsText.value = tagNames.join(', ');
    originalCanonicalUrl = p.customSeo?.canonicalUrl;
    tocEnabled.value = p.tocEnabled !== false;
    seoMetaTitle.value = p.customSeo?.metaTitle || '';
    seoMetaDescription.value = p.customSeo?.metaDescription || '';
    seoKeywords.value = p.customSeo?.keywords || '';
    originalStatus.value = p.status;
    scheduledAtLocal.value = '';
    if (p.status === 'scheduled' && p.scheduledAt) {
      const d = new Date(p.scheduledAt);
      if (d.getTime() > Date.now()) {
        scheduledAtLocal.value = new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      }
    }
    isAnonymous.value = Boolean(p.isAnonymous);
    visibility.value = (p.visibility || 'public') as PostVisibility;
    allowedUserIdsText.value =
      p.visibility === 'selected' && Array.isArray(p.allowedUserIds)
        ? p.allowedUserIds.join(', ')
        : '';
    // media contains previewable attachments only; mediaIds preserves every
    // attachment, including pending reviews, in the author's original order.
    const previews = new Map((p.media ?? []).map(m => [m.id, m]));
    const fallbackVisibility: MediaVisibility =
      (p as { blockIsPrivate?: boolean }).blockIsPrivate === true ||
      visibility.value !== 'public' ||
      Boolean(selectedBlock.value?.isPrivate)
        ? 'private'
        : 'public';
    const allMediaIds = p.mediaIds ?? [...previews.keys()];
    nextMediaOrder = allMediaIds.length;
    images.value = [];
    attachments.value = [];
    const privateImageIds = new Set<string>();
    allMediaIds.forEach((id, i) => {
      const m = previews.get(id);
      if (m && m.mediaKind && m.mediaKind !== 'image') {
        attachments.value.push({
          order: i,
          localId: `existing-att-${id}-${i}`,
          mediaId: id,
          name: m.originalName || id,
          mimeType: m.mimeType || 'application/octet-stream',
          mediaKind: m.mediaKind,
          visibility: m.visibility ?? fallbackVisibility,
          status: m.status === 'review' ? 'review' : 'approved',
          progress: 100,
          sizeText: m.sizeBytes ? formatBytes(m.sizeBytes) : '',
        });
      } else {
        if (id) privateImageIds.add(id);
        images.value.push({
          order: i,
          localId: `existing-${id}-${i}`,
          mediaId: id,
          previewUrl: m?.url || '',
          visibility: m?.visibility ?? fallbackVisibility,
          status: !m || m.status === 'review' ? 'review' : 'approved',
          progress: 100,
          sizeText: '',
        });
      }
    });
    originalFields = draftFields();
    originalMediaIds = readyMediaIds.value;
    initialEdit = editSnapshot();
    editReady.value = true;
    const privateItems = (p.media || []).filter(
      (m) =>
        !m.url &&
        m.visibility === 'private' &&
        Boolean(m.id) &&
        privateImageIds.has(m.id) &&
        (!m.mediaKind || m.mediaKind === 'image') &&
        (!m.mimeType || m.mimeType.startsWith('image/'))
    );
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
    if (seq === editSeq) submitError.value = err instanceof ApiError ? err.message : '加载动态失败';
  } finally {
    if (seq === editSeq) loadingEdit.value = false;
  }
}

onUnmounted(() => {
  isUnmounted = true;
  for (const entry of attachments.value) entry.cancel?.();
  for (const img of images.value) img.cancel?.();
  if (draftTimer !== null) saveDraftNow();
  for (const img of images.value) releasePreview(img.previewUrl);
});
</script>

<template>
  <div v-if="!auth.currentUid" class="ds-card ds-mobile-flat max-w-[800px] mx-auto p-8 text-center">
    <p v-if="!auth.initialized && site.loading" role="status">加载中…</p>
    <button v-else-if="!auth.initialized && !site.bootstrapped" type="button" class="ds-btn" @click="site.loadBootstrap()">重试</button>
    <button v-else type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录后发布</button>
  </div>
  <div v-else-if="unavailableTopic" class="ds-card ds-mobile-flat max-w-[800px] mx-auto p-8 text-center">
    <p role="status" class="mb-3">{{ unavailableTopic }}</p>
    <RouterLink to="/" class="ds-btn">返回首页</RouterLink>
  </div>
  <div v-else class="max-w-[900px] mx-auto" :class="isArticle ? 'lg:max-w-[var(--ds-workspace-width)]' : 'lg:max-w-[1100px]'">
    <div class="ds-card ds-mobile-flat px-4 pb-5 md:px-8 md:py-6 flex flex-col gap-3">
      <header class="compose-header max-md:sticky max-md:top-0 max-md:z-10 max-md:-mx-4 max-md:px-4 max-md:bg-[var(--ds-color-surface-soft)]">
        <button type="button" class="compose-tool" :disabled="submitting" @click="cancelCompose">
          取消
        </button>
        <h1 class="text-lg font-semibold max-[380px]:sr-only" :class="{ 'sr-only': !isEditMode }">
          {{ isEditMode ? (editReady ? '编辑' + kindLabel : '编辑') : '发布' + kindLabel }}
        </h1>
        <div v-if="!isEditMode" class="kind-options ds-segment" role="group" aria-label="发布类型">
          <button type="button" :aria-pressed="!isArticle" :disabled="submitting" @click="postKind = 'moment'">
            <IconSvg name="chat" :size="18" />说说
          </button>
          <button type="button" :aria-pressed="isArticle" :disabled="submitting" @click="postKind = 'article'">
            <IconSvg name="article" :size="18" />长文
          </button>
        </div>
        <div class="compose-actions">
          <button
            type="button" class="ds-btn ds-btn--ghost min-h-11 md:min-h-10"
            :disabled="submitting || hasUploadingImage || loadingEdit || !editReady"
            v-if="!isEditMode || originalStatus === 'draft' || canWithdraw"
            @click="saveDraft"
          >
            {{ canWithdraw ? '撤回为草稿' : '保存草稿' }}
          </button>
          <button
            type="button" class="ds-btn ds-btn--primary min-h-11 md:min-h-10"
            :disabled="submitting || hasUploadingImage || loadingEdit || !editReady"
            @click="submitPost(false)"
          >
            {{ submitting ? (isEditMode ? '保存中…' : '发布中…') : primaryAction }}
          </button>
        </div>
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
          class="px-4 py-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-brand-soft)] flex items-center justify-between gap-3 flex-wrap text-[0.8125rem]"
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
            我的动态
          </RouterLink>
        </div>
      </Transition>

      <div v-if="isEditMode && loadingEdit" role="status">加载中…</div>
      <fieldset v-if="editReady" class="min-w-0 border-0 p-0 m-0" :disabled="submitting">
        <div v-if="activeTopic || preserveDraft || isAnonymous" class="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-sm">
          <span v-if="activeTopic" class="font-semibold text-[var(--ds-color-brand-text)]">{{ activeTopic.tag }}</span>
          <span v-if="isAnonymous" role="status">对同学匿名，站长可查看账号昵称。请勿透露个人信息。</span>
          <span v-if="preserveDraft" class="text-[var(--ds-color-text-3)]">原草稿已保留，本次不自动保存</span>
          <RouterLink v-if="preserveDraft" to="/compose" class="text-[var(--ds-color-brand-text)]">继续原稿</RouterLink>
        </div>
        <div class="compose-grid">
          <div class="min-w-0">
            <MarkdownEditor
              :key="editorSession + postKind" v-model="content" v-model:title="title"
              :body-placeholder="activeTopic?.placeholder"
              :article="isArticle" :disabled="submitting" :can-upload="remainingMedia > 0"
              :field="field" :invalid-id="invalidId" :error="submitError"
              @invalid="fail('compose-body', $event)" @submit="submitPost(originalStatus === 'draft')"
              @upload="fileInputEl?.click()" @images="addImages"
            />

            <input
              ref="fileInputEl"
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              multiple
              class="hidden"
              @change="handleFilesSelected"
            />
            <input
              ref="attachInputEl"
              type="file"
              :accept="attachmentAccept"
              multiple
              class="hidden"
              @change="handleAttachSelected"
            />

            <div class="flex flex-wrap gap-x-5 items-center mt-2 py-1">
              <button type="button" class="compose-tool" :disabled="!remainingMedia" @click="fileInputEl?.click()">
                <IconSvg name="image" :size="18" /> 添加图片
                <span v-if="mediaCount" class="tabular-nums text-[0.8125rem]">{{ mediaCount }}/{{ MAX_IMAGES_PER_POST }}</span>
              </button>
              <div class="inline-flex items-center gap-1.5">
                <button type="button" class="compose-tool" :disabled="!remainingAttachments"
                  aria-describedby="compose-attachment-limit" @click="attachInputEl?.click()">
                  <IconSvg name="upload" :size="17" /> 附件/音视频
                </button>
                <span id="compose-attachment-limit" class="text-xs text-[var(--ds-color-text-3)]">单文件 ≤ {{ attachmentLimitText }}</span>
              </div>
              <label v-if="!isEditMode && (pollsAvailable || hasPollContent)" class="compose-choice">
                <input v-model="pollEnabled" type="checkbox" />
                <IconSvg name="poll" :size="17" /> {{ pollsAvailable ? '添加投票' : '投票已关闭' }}
              </label>
            </div>

            <div v-if="attachments.length" class="flex flex-col gap-1.5 pb-2">
              <div
                v-for="att in attachments"
                :key="att.localId"
                class="flex items-center justify-between gap-2 px-3 py-2 rounded-[var(--ds-radius-sm)] bg-[var(--ds-color-surface-soft)] text-xs"
              >
                <span class="truncate">{{ att.name }} <span class="text-[var(--ds-color-text-3)]">{{ att.sizeText }}</span></span>
                <span v-if="att.status === 'uploading'" class="text-[var(--ds-color-text-3)] shrink-0">{{ att.progress }}%</span>
                <span v-else-if="att.status === 'checking'" class="text-[var(--ds-color-text-3)] shrink-0" role="status">校验中…</span>
                <span v-else-if="att.status === 'error'" class="text-[var(--ds-color-danger)]">{{ att.errorText }}</span>
                <span v-else-if="att.visibility !== requiredMediaVisibility" class="text-[var(--ds-color-danger)]">可见性不匹配</span>
                <button type="button" class="text-[var(--ds-color-danger)] shrink-0 cursor-pointer min-h-11 min-w-11"
                  :aria-label="'移除附件 ' + att.name" @click="removeAttachment(att.localId)">移除</button>
              </div>
            </div>

            <TransitionGroup v-if="images.length" name="ds-list" tag="div" class="compose-photos relative pb-3">
              <div
                v-for="img in images"
                :key="img.localId"
                class="relative aspect-square rounded-[var(--ds-radius-md)] overflow-hidden flex flex-col items-center justify-center text-center"
                style="background: var(--ds-color-surface-soft)"
              >
                <img v-if="img.previewUrl" :src="img.previewUrl" alt="待上传图片" class="w-full h-full object-cover" />
                <Transition name="ds-fade">
                  <div
                    v-if="img.status !== 'approved' || isImageVisibilityMismatch(img)"
                    class="absolute inset-0 bg-black/55 text-white p-1.5 flex flex-col items-center justify-center gap-1 text-[0.6875rem]"
                  >
                    <Transition name="ds-fade" mode="out-in">
                      <span v-if="img.status === 'compressing'" key="compressing">压缩中 {{ img.progress }}%</span>
                      <span v-else-if="img.status === 'uploading'" key="uploading">上传中 {{ img.progress }}%</span>
                      <span v-else-if="img.status === 'checking'" key="checking">审核中…</span>
                      <span v-else-if="img.status === 'error'" key="error" class="text-red-300 leading-tight">{{ img.errorText }}</span>
                      <span v-else-if="isImageVisibilityMismatch(img)" key="mismatch" class="text-amber-300 font-semibold leading-tight">可见性不匹配，请移除重传</span>
                      <span v-else-if="img.status === 'review'" key="review" class="text-amber-300 font-semibold">待人工审核</span>
                    </Transition>
                  </div>
                </Transition>
                <button
                  type="button"
                  class="absolute top-1.5 right-1.5 w-8 h-8 rounded-full bg-black/65 text-white border-0 flex items-center justify-center cursor-pointer transition-transform hover:scale-105 active:scale-95 after:absolute after:-inset-1.5"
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
          </div>

          <section aria-label="发布设置" class="min-w-0 max-lg:mt-3">
            <h2 class="hidden lg:block font-semibold pt-2">发布设置</h2>
            <div class="flex flex-wrap gap-x-3 items-center justify-between pt-2">
              <div class="flex min-w-0 flex-1 gap-3 items-center">
                <label for="compose-block" class="shrink-0 text-sm text-[var(--ds-color-text-3)]">板块</label>
                <select v-bind="field('compose-block')" v-model="blockId" class="ds-select compose-board" :disabled="isEditMode">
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
                  :placeholder="allowUserPlaceholder"
                />
                <p v-if="invalidId === 'compose-allow'" id="compose-error" role="alert" class="ds-field-error">{{ submitError }}</p>
              </div>
            </Transition>

            <div class="flex flex-col gap-2.5 pt-3 mt-2">
              <input
                v-model="tagsText"
                type="text"
                class="ds-input"
                :placeholder="commaSeparatedTags ? '标签，逗号分隔' : '标签，空格或逗号分隔'"
                aria-label="标签"
              />
              <div v-if="isArticle" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2">
                <input
                  v-model="seriesName"
                  type="text"
                  :maxlength="MAX_SERIES_NAME_LENGTH"
                  class="ds-input"
                  placeholder="专题合集"
                  aria-label="专题合集"
                />
                <input
                  v-model="slug"
                  type="text"
                  maxlength="120"
                  class="ds-input"
                  placeholder="自定义链接 slug"
                  aria-label="自定义链接 slug"
                />
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <select v-if="isArticle" v-model="tocEnabled" aria-label="目录大纲" class="ds-input !w-auto min-w-0 max-w-full text-xs">
                  <option :value="true">目录：自动</option>
                  <option :value="false">目录：关闭</option>
                </select>
                <label v-if="editableSchedule" class="flex items-center flex-wrap gap-2 text-sm text-[var(--ds-color-text-2)]">
                  定时发布
                  <input v-model="scheduledAtLocal" type="datetime-local" class="ds-input !w-auto min-w-0 max-w-full text-xs" aria-label="定时发布时间" />
                </label>
              </div>
              <details v-if="isArticle" class="text-xs text-[var(--ds-color-text-3)]">
                <summary class="cursor-pointer select-none py-3">SEO 设置</summary>
                <div class="flex flex-col gap-2 pt-2">
                  <label class="flex flex-col gap-1 text-[var(--ds-color-text-2)]">SEO 标题
                    <input id="seo-title" v-model="seoMetaTitle" type="text" maxlength="120" class="ds-input" />
                  </label>
                  <label class="flex flex-col gap-1 text-[var(--ds-color-text-2)]">关键词
                    <input v-model="seoKeywords" type="text" maxlength="160" class="ds-input" />
                  </label>
                  <label class="flex flex-col gap-1 text-[var(--ds-color-text-2)]">SEO 摘要
                    <textarea v-model="seoMetaDescription" rows="2" maxlength="300" class="ds-textarea" />
                  </label>
                </div>
              </details>
            </div>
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
.compose-header, .compose-actions {
  display: flex;
  align-items: center;
}
.compose-header {
  min-height: 56px;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 4px;
}
.compose-actions { gap: 8px; }
.compose-photos {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 96px), 1fr));
  gap: 8px;
}
.kind-options button {
  min-width: 64px;
  min-height: var(--ds-control-touch);
  font-size: var(--ds-text-md);
}
@media (max-width: 480px) {
  .compose-photos { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .compose-actions { gap: 2px; }
  .kind-options button { min-width: 44px; padding-inline: 4px; }
  .kind-options button :deep(svg) { display: none; }
  .compose-actions .ds-btn { padding-inline: 8px; }
}
@media (max-width: 359px) {
  .kind-options { order: 1; flex-basis: 100%; }
  .kind-options button { flex: 1; }
}
@media (min-width: 1024px) {
  .compose-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) clamp(320px, 29%, 400px);
    gap: 32px;
  }
}

.compose-board {
  width: auto;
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
}
.compose-tool:disabled { opacity: 0.5; cursor: default; }
@media (hover: hover) {
  .compose-tool:hover:not(:disabled) { color: var(--ds-color-brand-text); }
}
</style>
