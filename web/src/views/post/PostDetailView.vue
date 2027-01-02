<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { PollPanel } from '@web/installed';
import { api, ApiError, type CommentItem, type PostItem, type PostRevisionItem } from '@web/api/client';
import { MAX_COMMENT_LENGTH, POST_SLUG_PATTERN, type PostVisibility } from '@shared/constants';
import { PERM } from '@shared/permissions';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { usePrefsStore } from '@web/stores/prefs';
import { useModalA11y } from '@web/composables/useModalA11y';
import { confirmAction } from '@web/composables/useConfirm';
import { extractMarkdownToc, renderSafeMarkdown } from '@web/utils/markdown';
import MarkdownBody from '@web/components/MarkdownBody.vue';
import { setPostMetadata } from '@web/utils/seo';
import { canOfferShare, PostShareDialog } from '@web/utils/post-share';
import { postHeading } from '@shared/seo';
import { formatRelativeTime, formatShanghaiFull, isValidPostId, displayAuthorName } from '@web/utils/format';
import AvatarBadge from '@web/components/AvatarBadge.vue';
import PostOverflow from '@web/components/PostOverflow.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import IconSvg from '@web/components/IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();
const prefs = usePrefsStore();
const pollsEnabled = computed(() => site.isPluginEnabled('polls'));

const post = ref<PostItem | null>(null);
const comments = ref<CommentItem[]>([]);
const commentsLoading = ref(false);
const commentsError = ref('');
const commentsEl = ref<HTMLElement | null>(null);
const commentEditor = ref<HTMLTextAreaElement | null>(null);
let anchorPending = route.hash === '#comments';

watch(() => route.hash, hash => {
  anchorPending = hash === '#comments';
});
watch([commentsEl, () => route.hash], ([el]) => {
  if (!el || !anchorPending) return;
  anchorPending = false;
  el.scrollIntoView?.({ block: 'start' });
}, { flush: 'post' });
const loading = ref(true);
const errorMsg = ref('');
const canRetryPost = ref(false);

const resolvedMediaUrls = ref<Record<string, string>>({});
const lightboxSrc = ref<string | null>(null);
const lightboxMounted = ref(false);
const reportTarget = ref<{ type: 'post' | 'comment'; id: string } | null>(null);
const reportMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined, isAnonymous?: boolean) {
  if (!uid || isAnonymous) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}

const commentInput = ref('');
const commentAnon = ref(false);
const commentSubmitting = ref(false);
const commentsHasMore = ref(false);
const commentsNextOffset = ref<number | null>(null);
const loadingMoreComments = ref(false);
const replyTarget = ref<{ id: string; name: string } | null>(null);
const replyDrafts = ref(new Map<string, { text: string; anonymous: boolean }>());
const replyDraft = computed(() => replyDrafts.value.get(replyTarget.value?.id ?? ''));
const replySubmitting = ref(false);
// Keep the original choice until the reader explicitly opts out of anonymity.
const commentAnonBlocked = computed(() => commentAnon.value && !site.config.allowAnonymous);
const replyAnonBlocked = computed(() => replyDraft.value?.anonymous && !site.config.allowAnonymous);
const isOwner = ref(false);
const visPanelOpen = ref(false);
const visDraft = ref<PostVisibility>('public');
const visAllowedText = ref('');
const visSaving = ref(false);
const visError = ref('');
const deleting = ref(false);
const hiding = ref(false);
const serverCanPin = ref(false);
const liking = ref(false);
const bookmarking = ref(false);
const pinning = ref(false);
const revisionsOpen = ref(false);
const revisionsDialog = ref<HTMLElement | null>(null);
useModalA11y(revisionsOpen, revisionsDialog, {
  onClose: () => { revisionsOpen.value = false; },
});
const revisionsLoading = ref(false);
const revisionsError = ref('');
const revisions = ref<PostRevisionItem[]>([]);
const rollbackBusyId = ref<string | null>(null);
let loadSeq = 0;
let actionVersion = 0;

// The same route can outlive an account change or a pending action.
function trackAction() {
  const version = actionVersion;
  return () => version === actionVersion;
}

const detail = ref<PostDetailResponse | null>(null);

type PostDetailResponse = Awaited<ReturnType<typeof api.getPost>> & {
  hasVoted?: boolean;
  canPin?: boolean;
  votedIndex?: number | null;
  votedIndices?: number[] | null;
  isOwner?: boolean;
};

async function loadMoreComments() {
  if (!post.value || loadingMoreComments.value || !commentsHasMore.value) return;
  if (!auth.isLoggedIn && site.config.loginWall === 'soft') {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const seq = loadSeq;
  loadingMoreComments.value = true;
  try {
    const res = await api.getComments(post.value.id, {
      limit: 50,
      offset: commentsNextOffset.value ?? comments.value.length,
    });
    if (seq !== loadSeq) return;
    const more = res.items || res.comments || [];
    const seen = new Set(comments.value.map((c) => c.id));
    let added = 0;
    for (const c of more) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        comments.value.push(c);
        added += 1;
      }
    }
    commentsNextOffset.value = res.nextOffset ?? null;
    commentsHasMore.value = Boolean(res.hasMore && more.length > 0 && added > 0 && res.nextOffset !== null);
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      auth.openAuthModal('login', '请先登录');
    } else {
      site.notify(err instanceof ApiError ? err.message : '加载更多评论失败', 'error');
    }
  } finally {
    if (seq === loadSeq) {
      loadingMoreComments.value = false;
    }
  }
}

const loadingReplies = ref(new Set<string>());

async function loadMoreReplies(root: CommentItem) {
  if (!post.value || root.nextReplyOffset == null || loadingReplies.value.has(root.id)) return;
  if (!auth.isLoggedIn && site.config.loginWall === 'soft') {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const seq = loadSeq;
  loadingReplies.value.add(root.id);
  try {
    const res = await api.getComments(post.value.id, { rootId: root.id, replyOffset: root.nextReplyOffset });
    if (seq !== loadSeq) return;
    const page = res.items.find(item => item.id === root.id);
    const replies = new Map((root.replies ?? []).map(reply => [reply.id, reply]));
    for (const reply of page?.replies ?? []) replies.set(reply.id, reply);
    root.replies = [...replies.values()].sort((a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id)
    );
    root.nextReplyOffset = page?.nextReplyOffset ?? null;
  } catch (err) {
    if (seq !== loadSeq) return;
    if (err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      auth.openAuthModal('login', '请先登录');
    } else {
      site.notify(err instanceof ApiError ? err.message : '加载回复失败', 'error');
    }
  } finally {
    loadingReplies.value.delete(root.id);
  }
}

function openReport(type: 'post' | 'comment', id: string) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  reportMounted.value = true;
  reportTarget.value = { type, id };
}

function openLightbox(url: string | null) {
  if (!url) return;
  lightboxMounted.value = true;
  lightboxSrc.value = url;
}

// Reading progress (rAF-throttled direct DOM transform so scrolling never re-renders comments)
const progressBarRef = ref<HTMLElement | null>(null);
let rafPending = false;
let scrollRafId = 0;

const postId = computed(() => String(route.params.id || '').trim());

// v-memo skips unchanged threads. Keep rendered HTML only while its comment is live.
const commentHtmlCache = new WeakMap<CommentItem, { content: string; html: string }>();

function commentHtml(comment: CommentItem): string {
  const { content } = comment;
  const hit = commentHtmlCache.get(comment);
  if (hit && hit.content === content) return hit.html;
  const html = renderSafeMarkdown(content);
  commentHtmlCache.set(comment, { content, html });
  return html;
}

const activeReplyRootId = computed<string | null>(() => {
  const tid = replyTarget.value?.id;
  if (!tid) return null;
  for (const c of comments.value) {
    if (c.id === tid || c.replies?.some((r) => r.id === tid)) {
      return c.id;
    }
  }
  return null;
});

const lightboxImages = computed<string[]>(() => {
  if (!post.value?.media?.length) return [];
  const urls: string[] = [];
  for (const m of post.value.media) {
    if (m.mediaKind && m.mediaKind !== 'image') continue;
    const u = resolvedMediaUrls.value[m.id] || m.url;
    if (u) urls.push(u);
  }
  return urls;
});

const imageMediaList = computed(() =>
  (post.value?.media ?? []).filter((m) => !m.mediaKind || m.mediaKind === 'image')
);

const attachmentMediaList = computed(() =>
  (post.value?.media ?? []).filter((m) => m.mediaKind && m.mediaKind !== 'image')
);

const tocItems = computed(() =>
  post.value?.postKind !== 'moment' && post.value?.tocEnabled !== false && post.value?.content
    ? extractMarkdownToc(post.value.content)
    : []
);

function scrollToHeading(id: string) {
  const el = document.getElementById(id);
  el?.scrollIntoView?.({ behavior: prefs.motionReduced ? 'instant' : 'smooth', block: 'start' });
}

const canPin = computed(() => serverCanPin.value || auth.can(PERM.PIN_POST));

const canModerate = computed(() => auth.canAdmin('moderatePost'));

const showAdminHide = computed(() => canModerate.value && post.value?.status === 'published');

async function resolvePrivateMedia(p: PostItem, seq: number) {
  if (!p.media?.length) return;
  await Promise.all(
    p.media.map(async (m) => {
      if (seq !== loadSeq) return;
      if (m.url) {
        resolvedMediaUrls.value[m.id] = m.url;
      } else if (m.visibility === 'private' && m.id) {
        try {
          const res = await api.getPrivateMediaUrl(m.id);
          if (seq !== loadSeq) return;
          if (res.url) resolvedMediaUrls.value[m.id] = res.url;
        } catch {
          // user lacks view rights or media still pending
        }
      }
    })
  );
}

async function loadComments(seq = loadSeq, targetId = post.value?.id || postId.value) {
  commentsLoading.value = true;
  commentsError.value = '';
  commentsHasMore.value = false;
  commentsNextOffset.value = null;
  try {
    const data = await api.getComments(targetId, { limit: 50 });
    if (seq !== loadSeq) return;
    comments.value = data.items || data.comments || [];
    commentsNextOffset.value = data.nextOffset ?? null;
    commentsHasMore.value = Boolean(data.hasMore);
  } catch (err) {
    if (seq !== loadSeq) return;
    commentsError.value = err instanceof ApiError ? err.message : '评论加载失败';
  } finally {
    if (seq === loadSeq) commentsLoading.value = false;
  }
}

let revisionsRequest = 0;
async function loadRevisions() {
  if (!post.value) return;
  const request = ++revisionsRequest;
  const targetPostId = post.value.id;
  revisionsLoading.value = true;
  revisionsError.value = '';
  try {
    const res = await api.listPostRevisions(targetPostId);
    if (request !== revisionsRequest || !revisionsOpen.value || post.value?.id !== targetPostId) return;
    revisions.value = res.revisions || [];
  } catch (err) {
    if (request !== revisionsRequest || !revisionsOpen.value || post.value?.id !== targetPostId) return;
    revisionsError.value = err instanceof ApiError ? err.message : '加载修订历史失败';
  } finally {
    if (request === revisionsRequest) revisionsLoading.value = false;
  }
}

async function openRevisionsModal() {
  if (!post.value) return;
  revisionsOpen.value = true;
  revisions.value = [];
  await loadRevisions();
}

async function rollbackToRevision(revId: string) {
  if (!post.value || rollbackBusyId.value) return;
  const targetPostId = post.value.id;
  const rev = revisions.value.find((item) => item.id === revId);
  const current = trackAction();
  const confirmed = await confirmAction({
    title: '恢复历史版本',
    message: rev ? `将帖子恢复为 v${rev.version}，当前正文将被覆盖。` : '将帖子恢复为此历史版本，当前正文将被覆盖。',
    confirmText: '恢复',
    danger: true,
  });
  if (!confirmed || !current() || !post.value || post.value.id !== targetPostId || rollbackBusyId.value) return;
  rollbackBusyId.value = revId;
  try {
    await api.rollbackPostRevision(targetPostId, revId);
    if (!current() || post.value?.id !== targetPostId) return;
    revisionsOpen.value = false;
    site.notify('已恢复到历史版本', 'success');
    await loadPostAndComments();
  } catch (err) {
    if (current() && post.value?.id === targetPostId) {
      site.notify(err instanceof ApiError ? err.message : '恢复失败', 'error');
    }
  } finally {
    if (current()) rollbackBusyId.value = null;
  }
}

async function loadPostAndComments() {
  const seq = ++loadSeq;
  canRetryPost.value = false;
  const numericId = isValidPostId(postId.value);
  const validSlug = POST_SLUG_PATTERN.test(postId.value.toLowerCase());
  if (!numericId && !validSlug) {
    post.value = null;
    detail.value = null;
    commentsError.value = '';
    setPostMetadata(null);
    errorMsg.value = '无效的帖子编号';
    loading.value = false;
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    if (numericId) void loadComments(seq, postId.value);
    const postRes = await api.getPost(postId.value) as PostDetailResponse;
    if (seq !== loadSeq) return;
    detail.value = postRes;
    post.value = postRes.post;
    if (!numericId && post.value?.id) void loadComments(seq, post.value.id);
    setPostMetadata(post.value);
    isOwner.value = Boolean(postRes.isOwner);
    serverCanPin.value = Boolean(postRes.canPin ?? postRes.post?.canPin);
    if (post.value) {
      void resolvePrivateMedia(post.value, seq);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : '加载帖子详情失败';
    canRetryPost.value = !(err instanceof ApiError) || [0, 408, 429].includes(err.status) || err.status >= 500;
    setPostMetadata(null);
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
    }
  }
}

async function onLike() {
  if (!post.value || liking.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const current = trackAction();
  liking.value = true;
  try {
    const res = await api.toggleLike(post.value.id);
    if (current() && post.value) {
      post.value.liked = res.liked;
      post.value.likeCount = res.likeCount;
    }
  } catch (err) {
    if (current()) site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    if (current()) liking.value = false;
  }
}

async function onBookmark() {
  if (!post.value || bookmarking.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const current = trackAction();
  bookmarking.value = true;
  try {
    const res = await api.toggleBookmark(post.value.id);
    if (!current()) return;
    if (post.value) {
      post.value.bookmarked = res.bookmarked;
    }
    site.notify(res.bookmarked ? '已加入收藏' : '已取消收藏', 'success', 2000);
  } catch (err) {
    if (current()) site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    if (current()) bookmarking.value = false;
  }
}

async function onPin() {
  if (!post.value || pinning.value) return;
  const current = trackAction();
  pinning.value = true;
  try {
    const res = await api.togglePinPost({ postId: post.value.id });
    if (!current()) return;
    post.value.isPinned = res.pinned;
    site.notify(res.pinned ? '帖子已置顶' : '已取消置顶', 'success');
  } catch (err) {
    if (current()) site.notify(err instanceof ApiError ? err.message : '置顶操作失败', 'error');
  } finally {
    if (current()) pinning.value = false;
  }
}

async function submitComment() {
  if (!post.value || commentSubmitting.value || commentsLoading.value || commentAnonBlocked.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const draft = commentInput.value;
  const text = draft.trim();
  if (!text) return;

  const current = trackAction();
  const targetPostId = post.value.id;
  commentSubmitting.value = true;
  try {
    const res = await api.createComment({
      postId: targetPostId,
      content: text,
      isAnonymous: commentAnon.value,
    });
    if (!current() || post.value?.id !== targetPostId) return;
    if (commentInput.value === draft) commentInput.value = '';
    if (res.status === 'pending') {
      site.notify('评论已提交，审核通过后展示', 'info');
    } else {
      if (res.comment && !commentsError.value && !commentsHasMore.value) {
        comments.value.push({ ...res.comment, replies: res.comment.replies ?? [] });
        post.value.commentCount = Number(post.value.commentCount ?? 0) + 1;
      } else if (res.comment && !commentsError.value) {
        post.value.commentCount = Number(post.value.commentCount ?? 0) + 1;
      } else {
        await loadComments();
        if (!current()) return;
      }
      const awarded = site.isPluginEnabled('levels') ? res.expAwarded ?? 0 : 0;
      if (awarded > 0 && auth.user) {
        auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + awarded });
      }
      site.notify(awarded > 0 ? `评论发布成功 +${awarded} EXP` : '评论发布成功', 'success', 2400);
    }
  } catch (err) {
    if (current() && post.value?.id === targetPostId) {
      site.notify(err instanceof ApiError ? err.message : '发布评论失败', 'error');
    }
  } finally {
    if (current()) commentSubmitting.value = false;
  }
}

function openReply(c: CommentItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  replyTarget.value = { id: c.id, name: displayAuthorName(c) };
  if (!replyDrafts.value.has(c.id)) {
    replyDrafts.value.set(c.id, { text: '', anonymous: false });
  }
  void nextTick(() => commentsEl.value?.querySelector<HTMLTextAreaElement>('textarea[data-reply]')?.focus());
}

function cancelReply() {
  if (replyTarget.value) replyDrafts.value.delete(replyTarget.value.id);
  replyTarget.value = null;
}

function appendReplyToTree(comment: CommentItem) {
  const targetId = comment.replyToId || '';
  let root = comments.value.find((r) => r.id === targetId);
  if (!root) {
    root = comments.value.find((r) => (r.replies ?? []).some((x) => x.id === targetId));
  }
  if (!root) {
    void loadPostAndComments();
    return;
  }
  const existing = root.replies ?? [];
  if (root.nextReplyOffset != null) return;
  if (!existing.some((x) => x.id === comment.id)) {
    root.replies = [...existing, comment];
  }
}

async function submitReply() {
  if (!post.value || !replyTarget.value || replySubmitting.value || replyAnonBlocked.value) return;
  const targetId = replyTarget.value.id;
  const draft = replyDraft.value;
  if (!draft) return;
  const sentText = draft.text;
  const sentAnon = draft.anonymous;
  const text = sentText.trim();
  if (!text) return;

  const current = trackAction();
  const targetPostId = post.value.id;
  replySubmitting.value = true;
  try {
    const res = await api.createComment({
      postId: targetPostId,
      content: text,
      isAnonymous: sentAnon,
      replyToId: targetId,
    });
    if (!current() || post.value?.id !== targetPostId) return;
    if (res.status === 'pending') {
      site.notify('回复已提交，审核通过后展示', 'info');
    } else if (res.comment) {
      appendReplyToTree(res.comment);
      post.value.commentCount = Number(post.value.commentCount ?? 0) + 1;
      const awarded = site.isPluginEnabled('levels') ? res.expAwarded ?? 0 : 0;
      if (awarded > 0 && auth.user) {
        auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + awarded });
      }
      site.notify(awarded > 0 ? `回复发布成功 +${awarded} EXP` : '回复发布成功', 'success', 2400);
    } else {
      await loadPostAndComments();
      if (!current()) return;
    }
    if (replyDrafts.value.get(targetId) === draft && draft.text === sentText && draft.anonymous === sentAnon) {
      replyDrafts.value.delete(targetId);
      if (replyTarget.value?.id === targetId) replyTarget.value = null;
    }
  } catch (err) {
    if (current() && post.value?.id === targetPostId) {
      site.notify(err instanceof ApiError ? err.message : '发布回复失败', 'error');
    }
  } finally {
    if (current()) replySubmitting.value = false;
  }
}

function onReplyKeydown(e: KeyboardEvent) {
  if (!e.isComposing && !e.repeat && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitReply();
  }
}

/* ---------- 作者：修改可见范围 / 删除帖子 ---------- */

const allowUserPlaceholder = computed(() =>
  auth.user?.role === 'super_admin'
    ? '手机号 / 用户名 / 昵称 / 用户 ID'
    : '用户名 / 昵称 / 用户 ID'
);

function openVisibilityPanel() {
  if (!post.value) return;
  visDraft.value = (post.value.visibility ?? 'public') as PostVisibility;
  visAllowedText.value = Array.isArray(post.value.allowedUserIds)
    ? post.value.allowedUserIds.join(', ')
    : '';
  visError.value = '';
  visPanelOpen.value = true;
}

async function saveVisibility() {
  if (!post.value || visSaving.value) return;
  const allowedUserIds =
    visDraft.value === 'selected'
      ? visAllowedText.value
          .split(/[\s,，;；]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  if (visDraft.value === 'selected' && (!allowedUserIds || allowedUserIds.length === 0)) {
    visError.value = auth.user?.role === 'super_admin'
      ? '请填写至少一位用户的手机号、用户名、昵称或 ID'
      : '请填写至少一位用户的用户名、昵称或 ID';
    return;
  }

  const current = trackAction();
  visSaving.value = true;
  visError.value = '';
  try {
    const res = await api.updatePostVisibility({
      postId: post.value.id,
      visibility: visDraft.value,
      allowedUserIds,
    });
    if (!current() || post.value?.id !== res.id) return;
    // The previous public-board check included the old visibility. Sharing will recheck it.
    if (post.value.visibility !== res.visibility) post.value.publiclyVisible = undefined;
    post.value.visibility = res.visibility;
    // PATCH returns a count only. Keep the accepted input for this editor;
    // the next detail load supplies the server's canonical list.
    post.value.allowedUserIds = res.visibility === 'selected' ? allowedUserIds : [];
    if (res.visibility !== 'public') post.value.isPinned = false;
    visPanelOpen.value = false;
    void site.refreshBlocks(true);
    site.notify('可见范围已更新', 'success');
  } catch (err) {
    if (current()) visError.value = err instanceof ApiError ? err.message : '修改失败';
  } finally {
    if (current()) visSaving.value = false;
  }
}

async function onDeletePost() {
  if (!post.value || deleting.value) return;
  const current = trackAction();
  const confirmed = await confirmAction({
    title: '删除帖子',
    message: '删除后无法恢复，评论与置顶将一并下架。',
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed || !current()) return;

  deleting.value = true;
  try {
    await api.deletePost(post.value.id);
    if (!current()) return;
    site.notify('帖子已删除', 'success');
    void site.refreshBlocks(true);
    const back = window.history.state?.back?.split(/[?#]/)[0];
    if (['/', '/articles', '/saved', '/me', '/boards'].includes(back)) router.back();
    else void router.replace('/');
  } catch (err) {
    if (current()) site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  } finally {
    if (current()) deleting.value = false;
  }
}

/* ---------- 管理员：强制隐藏并送后台复审 ---------- */

async function onAdminHide() {
  if (!post.value || hiding.value) return;
  const current = trackAction();
  const confirmed = await confirmAction({
    title: '强制隐藏并送复审',
    message: '该帖子将立即从前台隐藏，并进入后台复审队列。',
    confirmText: '隐藏并送审',
    danger: true,
  });
  if (!confirmed || !current()) return;

  hiding.value = true;
  try {
    const res = await api.adminPostStatus({
      postId: post.value.id,
      action: 'hide',
      reason: '管理员强制隐藏，等待复审',
    });
    if (!current()) return;
    if (post.value) {
      post.value.status = res.status ?? 'pending';
      post.value.isPinned = false;
    }
    void site.refreshBlocks(true);
    site.notify('已隐藏并送入复审队列', 'success');
  } catch (err) {
    if (current()) site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    if (current()) hiding.value = false;
  }
}

const sharing = ref(false);

function goBack() {
  if (typeof window !== 'undefined' && window.history.state?.back) {
    router.back();
  } else {
    void router.replace('/articles');
  }
}

function onCommentKeydown(e: KeyboardEvent) {
  if (!e.isComposing && !e.repeat && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitComment();
  }
}

function onScroll() {
  if (rafPending) return;
  rafPending = true;
  scrollRafId = requestAnimationFrame(() => {
    rafPending = false;
    scrollRafId = 0;
    const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const progress = Math.min(1, Math.max(0, window.scrollY / maxScroll));
    if (progressBarRef.value) {
      progressBarRef.value.style.transform = `scaleX(${progress})`;
    }
  });
}

watch(
  [postId, () => auth.currentUid, () => auth.isLoggedIn],
  ([id, uid], [previousId, previousUid]) => {
    ++actionVersion;
    ++revisionsRequest;
    sharing.value = false;
    revisionsOpen.value = false;
    revisionsLoading.value = false;
    revisionsError.value = '';
    rollbackBusyId.value = null;
    // Let a guest finish writing after sign-in. Never carry drafts across accounts.
    if (id !== previousId || (previousUid && uid !== previousUid)) {
      commentInput.value = '';
      commentAnon.value = false;
      replyTarget.value = null;
      replyDrafts.value.clear();
    }
    if (id !== previousId) {
      post.value = null;
      detail.value = null;
      commentsError.value = '';
      setPostMetadata(null);
    }
    liking.value = bookmarking.value = pinning.value = false;
    deleting.value = hiding.value = visSaving.value = false;
    loadingReplies.value.clear();
    resolvedMediaUrls.value = {};
    comments.value = [];
    commentsHasMore.value = false;
    commentsNextOffset.value = null;
    loadingMoreComments.value = false;
    commentSubmitting.value = false;
    replySubmitting.value = false;
    isOwner.value = false;
    visPanelOpen.value = false;
    visAllowedText.value = '';
    visError.value = '';
    if (progressBarRef.value) {
      progressBarRef.value.style.transform = 'scaleX(0)';
    }
    reportTarget.value = null;
    lightboxSrc.value = null;
    serverCanPin.value = false;
    void loadPostAndComments();
  },
  { immediate: true }
);

// A post loaded while polls were disabled has no poll data in its response.
watch(pollsEnabled, enabled => { if (enabled) void loadPostAndComments(); });

let progressObserver: ResizeObserver | undefined;
onMounted(() => {
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  if (typeof ResizeObserver !== 'undefined') {
    progressObserver = new ResizeObserver(onScroll);
    progressObserver.observe(document.body);
  }
  onScroll();
});
onUnmounted(() => {
  ++revisionsRequest;
  ++actionVersion;
  ++loadSeq;
  progressObserver?.disconnect();
  window.removeEventListener('resize', onScroll);
  window.removeEventListener('scroll', onScroll);
  if (scrollRafId) {
    cancelAnimationFrame(scrollRafId);
    scrollRafId = 0;
  }
  rafPending = false;
});
</script>

<template>
  <div class="min-w-0">
    <!-- Reading Progress Bar -->
    <div
      ref="progressBarRef"
      class="fixed top-14 left-0 right-0 h-[2px] z-20 origin-left pointer-events-none"
      style="background: var(--ds-color-indicator); transform: scaleX(0)"
    />

    <div class="flex min-h-12 items-center justify-between md:mb-2 max-md:sticky max-md:top-0 max-md:z-10 max-md:min-h-14 max-md:-mx-3 max-md:px-3 max-md:bg-[var(--ds-color-surface)]">
      <button type="button" class="post-action" @click="goBack">
        <IconSvg name="back" :size="18" /> 返回
      </button>
      <div v-if="post && !loading && !errorMsg" class="flex items-center gap-2">
        <button v-if="canOfferShare(post)" type="button" class="post-action" @click="sharing = true">
          <IconSvg name="share" :size="17" /> 分享
        </button>
        <PostShareDialog v-if="sharing && canOfferShare(post)" :post-id="post.id" @close="sharing = false" />
        <PostOverflow direction="down" @report="openReport('post', post.id)">
          <RouterLink v-if="isOwner" :to="`/compose?edit=${encodeURIComponent(post.id)}`">
            <IconSvg name="pen" :size="17" /> 编辑
          </RouterLink>
          <button v-if="isOwner || canModerate" type="button" @click="openRevisionsModal">
            <IconSvg name="article" :size="17" /> 编辑历史
          </button>
          <RouterLink
            v-if="auth.isLoggedIn && !post.isAnonymous && post.authorId && post.authorId !== auth.user?.id"
            :to="`/messages?peer=${encodeURIComponent(post.authorId)}`"
          >
            <IconSvg name="mail" :size="17" /> 私信作者
          </RouterLink>
          <button v-if="canPin" type="button" :disabled="pinning" @click="onPin">
            <IconSvg name="pin" :size="17" /> {{ post.isPinned ? '取消置顶' : '置顶' }}
          </button>
          <button v-if="isOwner" type="button" @click="openVisibilityPanel">
            <IconSvg name="lock" :size="17" /> 可见范围
          </button>
          <button v-if="showAdminHide" type="button" :disabled="hiding" @click="onAdminHide">
            <IconSvg name="eye-off" :size="17" /> {{ hiding ? '处理中…' : '隐藏并送审' }}
          </button>
          <button v-if="isOwner" type="button" :disabled="deleting" class="!text-[var(--ds-color-danger)]" @click="onDeletePost">
            <IconSvg name="trash" :size="17" /> {{ deleting ? '删除中…' : '删除' }}
          </button>
        </PostOverflow>
      </div>
    </div>

    <Transition name="ds-fade" type="transition" mode="out-in">
      <div v-if="loading" key="loading" role="status" class="ds-mobile-flat p-4 md:px-0 animate-pulse flex flex-col gap-4">
          <span class="sr-only">加载中…</span>
          <div class="flex items-center gap-3">
            <div class="w-10 h-10 rounded-full" style="background: var(--ds-color-surface-sink)" />
            <div class="flex flex-col gap-1.5 flex-1">
              <div class="h-3.5 w-28 rounded" style="background: var(--ds-color-surface-sink)" />
              <div class="h-3 w-40 rounded" style="background: var(--ds-color-surface-soft)" />
            </div>
          </div>
          <div class="h-6 w-3/4 rounded" style="background: var(--ds-color-surface-sink)" />
          <div class="flex flex-col gap-2.5 pt-2">
            <div class="h-4 w-full rounded" style="background: var(--ds-color-surface-soft)" />
            <div class="h-4 w-11/12 rounded" style="background: var(--ds-color-surface-soft)" />
            <div class="h-4 w-2/3 rounded" style="background: var(--ds-color-surface-soft)" />
          </div>
      </div>

      <div v-else-if="errorMsg || !post" key="error" class="ds-mobile-flat ds-state" role="alert">
        <IconSvg name="alert" :size="24" class="text-[var(--ds-color-danger)]" />
        <p>{{ errorMsg || '帖子不存在或无权查看' }}</p>
        <button v-if="canRetryPost" type="button" class="ds-btn ds-btn--sm" @click="!loading && loadPostAndComments()">
          <IconSvg name="refresh" :size="14" /> 重试
        </button>
        <button v-else type="button" class="ds-btn ds-btn--sm" @click="router.push('/')">返回首页</button>
      </div>

      <div v-else key="content" class="ds-mobile-flat px-4 md:px-0">
        <article class="flex min-w-0 flex-col gap-4 -mx-1 p-4 md:-mx-[var(--stream-gutter)] md:px-[var(--stream-gutter)] rounded-[var(--ds-radius-md)] bg-[var(--ds-color-post)]">
          <!-- Visibility Editor (author only) -->
          <div
            v-if="visPanelOpen && isOwner"
            class="p-3.5 rounded-[var(--ds-radius-md)] flex flex-col gap-2.5"
            style="background: var(--ds-color-surface-soft)"
          >
            <div class="flex flex-wrap items-center gap-2">
              <label
                v-for="opt in [
                  { val: 'public', label: '公开' },
                  { val: 'private', label: '仅自己可见' },
                  { val: 'selected', label: '指定用户可见' },
                ] as const"
                :key="opt.val"
                class="inline-flex items-center gap-1.5 min-h-11 text-sm cursor-pointer"
              >
                <input v-model="visDraft" type="radio" :value="opt.val" class="accent-[var(--ds-color-brand)]" />
                {{ opt.label }}
              </label>
            </div>
            <input
              v-if="visDraft === 'selected'"
              v-model="visAllowedText"
              type="text"
              class="ds-input"
              aria-label="指定可见用户"
              :placeholder="allowUserPlaceholder"
            />
            <p v-if="visError" class="text-[0.75rem] text-[var(--ds-color-danger)]">{{ visError }}</p>
            <div class="flex items-center justify-end gap-2">
              <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="visPanelOpen = false">取消</button>
              <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="visSaving" @click="saveVisibility">
                {{ visSaving ? '保存中…' : '保存' }}
              </button>
            </div>
          </div>

          <div
            v-if="post.status && post.status !== 'published'"
            class="px-3.5 py-2 rounded-[var(--ds-radius-md)] text-[0.8125rem]"
            style="background: var(--ds-color-warning-soft); color: var(--ds-color-warning)"
          >
            {{
              post.status === 'pending'
                ? '审核中'
                : post.status === 'folded'
                  ? '已折叠'
                  : '未通过审核'
            }}
          </div>

          <div class="flex items-center justify-between gap-3">
            <div class="flex items-center gap-3 min-w-0">
              <button
                v-if="!post.isAnonymous && post.authorId"
                type="button"
                class="border-0 bg-transparent p-0 cursor-pointer shrink-0"
                aria-label="查看作者资料"
                @click="openUserProfile(post.authorId, post.isAnonymous)"
              >
                <AvatarBadge
                  :name="post.authorName"
                  :avatar-url="post.authorAvatarUrl"
                  :role="post.authorRole"
                  :level="post.authorLevel"
                  size="lg"
                />
              </button>
              <AvatarBadge
                v-else
                :name="post.isAnonymous ? '匿名用户' : post.authorName"
                :avatar-url="post.isAnonymous ? null : post.authorAvatarUrl"
                :role="post.authorRole"
                :level="post.authorLevel"
                :anonymous="Boolean(post.isAnonymous)"
                size="lg"
              />
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <button
                    v-if="!post.isAnonymous && post.authorId"
                    type="button"
                    class="text-base font-semibold text-left [overflow-wrap:anywhere] cursor-pointer hover:underline"
                    @click="openUserProfile(post.authorId, post.isAnonymous)"
                  >
                    {{ displayAuthorName(post) }}
                  </button>
                  <span
                    v-else
                    class="text-base font-semibold [overflow-wrap:anywhere]"
                  >
                    {{ displayAuthorName(post) }}
                  </span>
                  <VerifiedBadges
                    v-if="!post.isAnonymous"
                    :role="post.authorRole"
                    :is-verified="post.authorIsVerified"
                    size="sm"
                  />
                </div>
                <div class="flex flex-wrap items-center gap-x-2 text-[0.8125rem] text-[var(--ds-color-text-3)]">
                  <span>{{ post.postKind === 'moment' ? '说说' : '长文' }}</span>
                  <time :datetime="post.publishedAt ?? post.createdAt" class="tabular-nums">{{ formatShanghaiFull(post.publishedAt ?? post.createdAt) }}</time>
                  <span v-if="post.viewCount != null" class="min-[420px]:hidden tabular-nums">{{ post.viewCount }} 次浏览</span>
                  <template v-if="post.blockName">
                    <RouterLink v-if="post.blockSlug" :to="{ path: '/articles', query: { block: post.blockSlug } }"
                      class="text-[var(--ds-color-brand-text)] hover:underline [overflow-wrap:anywhere]">{{ post.blockName }}</RouterLink>
                    <span v-else class="[overflow-wrap:anywhere]">{{ post.blockName }}</span>
                  </template>
                </div>
              </div>
            </div>

            <div v-if="post.isPinned || post.visibility === 'private' || post.visibility === 'selected'" class="flex shrink-0 items-center gap-2">
              <Transition name="ds-pop">
                <span v-if="post.isPinned" class="inline-flex items-center text-[var(--ds-color-accent-text)]" role="img" title="置顶" aria-label="置顶">
                  <IconSvg name="pin" :size="15" />
                </span>
              </Transition>
              <span v-if="post.visibility === 'private'" class="inline-flex items-center text-[var(--ds-color-text-3)]" title="仅自己可见" aria-label="仅自己可见">
                <IconSvg name="lock" :size="14" />
              </span>
              <span v-else-if="post.visibility === 'selected'" class="text-[0.8125rem] text-[var(--ds-color-text-3)]">指定可见</span>
            </div>
          </div>

          <h1 v-if="post.postKind === 'moment'" class="sr-only">说说详情</h1>
          <h1 v-else class="text-[1.25rem] sm:text-[1.5rem] font-semibold leading-[1.45] text-[var(--ds-color-text)] break-words pt-1">
            {{ postHeading(post) }}
          </h1>

          <div v-if="post.seriesName || (post.tags && post.tags.length)" class="post-topics">
            <RouterLink v-if="post.seriesName" to="/series" class="series-link">
              专题：{{ post.seriesName }}
            </RouterLink>
            <RouterLink
              v-for="tag in post.tags || []"
              :key="tag.id"
              :to="`/tags/${encodeURIComponent(tag.slug)}`"
            >
              #{{ tag.name }}
            </RouterLink>
          </div>

          <nav v-if="tocItems.length >= 2" aria-label="长文目录" class="post-toc">
            <div class="ds-label mb-1">目录</div>
            <ul class="text-sm">
              <li v-for="item in tocItems" :key="item.id" :style="{ paddingLeft: `${(item.level - 1) * 12}px` }">
                <button type="button" @click="scrollToHeading(item.id)">
                  {{ item.text }}
                </button>
              </li>
            </ul>
          </nav>

          <p v-if="post.postKind === 'moment'" data-moment-body class="text-base leading-[1.75] whitespace-pre-wrap [overflow-wrap:anywhere]">{{ post.content }}</p>
          <MarkdownBody v-else :source="post.content || ''" />

          <!-- Post Images -->
          <div
            v-if="imageMediaList.length"
            class="grid grid-cols-1 gap-2"
            :class="{ 'sm:grid-cols-2': imageMediaList.length > 1 }"
          >
            <div
              v-for="img in imageMediaList"
              :key="img.id"
              class="rounded-[var(--ds-radius-md)] overflow-hidden bg-[var(--ds-color-surface-soft)]"
            >
              <button
                v-if="resolvedMediaUrls[img.id] || img.url"
                type="button"
                class="block w-full p-0 border-0 bg-transparent cursor-zoom-in"
                aria-label="查看大图"
                @click="openLightbox(resolvedMediaUrls[img.id] || img.url || null)"
              >
                <img
                  :src="resolvedMediaUrls[img.id] || img.url || ''"
                  alt="帖子附图"
                  loading="lazy"
                  decoding="async"
                  referrerpolicy="no-referrer"
                  class="w-full block"
                  :class="imageMediaList.length === 1 ? 'max-h-[66vh] object-contain' : 'aspect-[16/10] max-h-[420px] object-cover'"
                />
              </button>
              <div v-else class="min-h-[160px] flex items-center justify-center p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                {{ img.status === 'review' ? '审核中' : '无查看权限' }}
              </div>
            </div>
          </div>

          <!-- Audio / Video / File Attachments -->
          <div v-if="attachmentMediaList.length" class="flex flex-col gap-2.5">
            <div
              v-for="att in attachmentMediaList"
              :key="att.id"
              class="p-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)]"
            >
              <template v-if="resolvedMediaUrls[att.id] || att.url">
                <audio v-if="att.mediaKind === 'audio'" controls preload="metadata" :src="resolvedMediaUrls[att.id] || att.url || ''" class="w-full" />
                <video v-else-if="att.mediaKind === 'video'" controls preload="metadata" :src="resolvedMediaUrls[att.id] || att.url || ''" class="w-full max-h-[420px] rounded" />
                <a
                  v-else
                  :href="resolvedMediaUrls[att.id] || att.url || '#'"
                  target="_blank"
                  rel="noopener noreferrer"
                  :download="att.originalName || true"
                  class="flex items-center justify-between gap-2 text-sm text-[var(--ds-color-brand-text)] no-underline hover:underline"
                >
                  <span class="truncate">{{ att.originalName || '下载附件' }}</span>
                  <span class="text-xs text-[var(--ds-color-text-3)] shrink-0">下载</span>
                </a>
              </template>
              <div v-else class="text-xs text-[var(--ds-color-text-3)]">{{ att.originalName || '附件' }} · 无查看权限</div>
            </div>
          </div>

          <PollPanel v-if="pollsEnabled && post.poll?.options?.length && detail" :key="post.id" :detail="detail" />

          <div class="post-tools">
            <span v-if="post.viewCount != null" class="mr-auto text-[0.8125rem] tabular-nums max-[420px]:hidden">{{ post.viewCount }} 次浏览</span>
            <button type="button" class="post-action" @click="commentEditor?.focus()">
              <IconSvg name="comment" /> 评论
            </button>
            <button
              type="button" class="post-action tabular-nums"
              :class="{ '!text-[var(--ds-color-post-liked)]': post.liked }"
              :aria-pressed="Boolean(post.liked)"
              @click="onLike"
            >
              <IconSvg :name="post.liked ? 'heart-filled' : 'heart'" /> 赞 {{ post.likeCount ?? 0 }}
            </button>
            <button
              type="button" class="post-action"
              :class="{ '!text-[var(--ds-color-brand-text)]': post.bookmarked }"
              :aria-pressed="Boolean(post.bookmarked)"
              @click="onBookmark"
            >
              <IconSvg :name="post.bookmarked ? 'bookmark-filled' : 'bookmark'" />
              {{ post.bookmarked ? '已收藏' : '收藏' }}
            </button>
          </div>
        </article>

        <section id="comments" ref="commentsEl" class="scroll-mt-[72px] py-5 flex flex-col gap-4">
          <h2 class="text-base font-semibold">
            评论
            <span v-if="post.commentCount != null || (!commentsError && !commentsLoading)" class="ml-1 text-sm font-normal tabular-nums text-[var(--ds-color-text-3)]">{{ post.commentCount ?? comments.length }}</span>
          </h2>

          <!-- Comment Composer -->
          <form class="flex flex-col gap-2.5" @submit.prevent="submitComment">
            <textarea
              ref="commentEditor"
              v-model="commentInput"
              rows="2"
              :maxlength="MAX_COMMENT_LENGTH"
              class="ds-textarea !text-base !leading-relaxed"
              aria-label="评论内容"
              :placeholder="auth.isLoggedIn ? '写评论…' : '登录后评论'"
              @keydown="onCommentKeydown"
            />
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                <label
                  v-if="site.config.allowAnonymous || commentAnon"
                  class="inline-flex items-center gap-1.5 min-h-11 text-sm text-[var(--ds-color-text-3)] cursor-pointer select-none"
                >
                  <input v-model="commentAnon" type="checkbox" class="size-4 accent-[var(--ds-color-brand)]" />
                  匿名评论
                </label>
                <span v-if="commentAnon" role="status" class="text-xs"
                  :class="commentAnonBlocked ? 'text-[var(--ds-color-danger)]' : 'text-[var(--ds-color-text-2)]'">
                  {{ commentAnonBlocked ? '匿名评论已关闭' : '站长可查看昵称' }}
                </span>
                <Transition name="ds-fade">
                  <span v-if="commentInput.length > 0" class="text-[0.75rem] text-[var(--ds-color-muted)] tabular-nums">
                    {{ commentInput.length }}/{{ MAX_COMMENT_LENGTH }}
                  </span>
                </Transition>
              </div>
              <button
                type="submit"
                class="ds-btn ds-btn--primary ds-btn--sm ml-auto"
                :disabled="commentsLoading || commentSubmitting || commentAnonBlocked || !commentInput.trim()"
              >
                {{ commentSubmitting ? '发送中…' : '发送' }}
              </button>
            </div>
          </form>

          <Transition name="ds-fade" mode="out-in">
            <div v-if="commentsLoading" key="comments-loading" role="status" class="py-6 text-center text-sm">加载中…</div>
            <div v-else-if="commentsError" key="comments-error" class="py-5 text-center">
              <p role="alert" class="text-sm mb-3 text-[var(--ds-color-danger)]">{{ commentsError }}</p>
              <button type="button" class="ds-btn ds-btn--sm" @click="loadComments()">重试</button>
            </div>
            <div v-else-if="!comments.length" key="comments-empty" class="py-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
              暂无评论
            </div>

            <TransitionGroup
              v-else
              key="comments-list"
              name="ds-list"
              tag="div"
              class="flex flex-col"
            >
              <div
                v-for="c in comments"
                :key="c.id"
                v-memo="[
                  c.id,
                  c.content,
                  c.replies,
                  c.replies?.length ?? 0,
                  c.nextReplyOffset,
                  loadingReplies.has(c.id),
                  activeReplyRootId === c.id,
                  activeReplyRootId === c.id ? replyTarget?.id : '',
                  activeReplyRootId === c.id ? replyDraft?.text : '',
                  activeReplyRootId === c.id ? replyDraft?.anonymous : false,
                  activeReplyRootId === c.id ? replySubmitting : false,
                  site.config.allowAnonymous,
                  activeReplyRootId === c.id ? replyTarget?.name : '',
                ]"
                class="ds-cv-comment py-4 first:pt-1 last:pb-1 flex flex-col gap-3"
              >
                <div class="flex gap-3">
                  <AvatarBadge
                    :name="c.isAnonymous ? '匿名用户' : c.authorName"
                    :avatar-url="c.isAnonymous ? null : c.authorAvatarUrl"
                    :role="c.authorRole"
                    :level="c.authorLevel"
                    :anonymous="Boolean(c.isAnonymous)"
                    size="md"
                  />
                  <div class="flex-1 min-w-0 flex flex-col gap-1">
                    <div class="flex flex-wrap items-center gap-1.5 text-[0.9375rem] font-semibold">
                      <button
                        v-if="!c.isAnonymous && c.authorId"
                        type="button"
                        class="cursor-pointer text-left [overflow-wrap:anywhere] hover:underline"
                        @click="openUserProfile(c.authorId, c.isAnonymous)"
                      >
                        {{ displayAuthorName(c) }}
                      </button>
                      <span v-else class="[overflow-wrap:anywhere]">{{ displayAuthorName(c) }}</span>
                      <VerifiedBadges v-if="!c.isAnonymous" :role="c.authorRole" :is-verified="c.authorIsVerified" size="xs" />
                    </div>
                    <div class="md-prose !text-base" v-html="commentHtml(c)" />
                    <div class="comment-actions">
                      <time :datetime="c.createdAt">{{ formatRelativeTime(c.createdAt) }}</time>
                      <button type="button" class="post-action" @click="openReply(c)">回复</button>
                      <PostOverflow @report="openReport('comment', c.id)" />
                    </div>
                  </div>
                </div>

                <!-- Replies -->
                <div
                  v-if="c.replies && c.replies.length"
                  class="sm:ml-11 flex flex-col gap-3 p-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-color-surface-soft)]"
                >
                  <div v-for="r in c.replies" :key="r.id" class="flex gap-2.5">
                    <AvatarBadge
                      :name="r.isAnonymous ? '匿名用户' : r.authorName"
                      :avatar-url="r.isAnonymous ? null : r.authorAvatarUrl"
                      :role="r.authorRole"
                      :level="r.authorLevel"
                      :anonymous="Boolean(r.isAnonymous)"
                      size="sm"
                    />
                    <div class="flex-1 min-w-0 flex flex-col gap-1">
                      <div class="flex items-center gap-1.5 flex-wrap text-sm [overflow-wrap:anywhere]">
                        <button
                          v-if="!r.isAnonymous && r.authorId" type="button"
                          class="font-semibold cursor-pointer text-left hover:underline"
                          @click="openUserProfile(r.authorId, r.isAnonymous)"
                        >
                          {{ displayAuthorName(r) }}
                        </button>
                        <span v-else class="font-semibold">{{ displayAuthorName(r) }}</span>
                        <VerifiedBadges v-if="!r.isAnonymous" :role="r.authorRole" :is-verified="r.authorIsVerified" size="xs" />
                        <span v-if="r.replyToName" class="text-[var(--ds-color-text-3)]">回复 @{{ r.replyToName }}</span>
                      </div>
                      <div class="md-prose !text-[0.9375rem]" v-html="commentHtml(r)" />
                      <div class="comment-actions">
                        <time :datetime="r.createdAt">{{ formatRelativeTime(r.createdAt) }}</time>
                        <button type="button" class="post-action" @click="openReply(r)">回复</button>
                        <PostOverflow @report="openReport('comment', r.id)" />
                      </div>
                    </div>
                  </div>
                </div>

                <button
                  v-if="c.nextReplyOffset != null"
                  type="button"
                  class="ds-btn ds-btn--ghost ds-btn--sm self-start ml-4 sm:ml-9"
                  :disabled="loadingReplies.has(c.id)"
                  @click="loadMoreReplies(c)"
                >{{ loadingReplies.has(c.id) ? '加载中…' : '加载更多回复' }}</button>

                <!-- Reply Composer -->
                <form
                  v-if="activeReplyRootId === c.id && replyDraft"
                  class="sm:ml-11 flex flex-col gap-2"
                  @submit.prevent="submitReply"
                >
                  <textarea
                    v-model="replyDraft.text" data-reply
                    rows="2"
                    :maxlength="MAX_COMMENT_LENGTH"
                    class="ds-textarea !text-base !leading-relaxed"
                    :aria-label="`回复 ${replyTarget?.name || ''}`"
                    :placeholder="`回复 @${replyTarget?.name || ''}…`"
                    @keydown="onReplyKeydown"
                  />
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <label
                      v-if="site.config.allowAnonymous || replyDraft.anonymous"
                      class="inline-flex items-center gap-1.5 min-h-11 text-sm text-[var(--ds-color-text-3)] cursor-pointer select-none"
                    >
                      <input v-model="replyDraft.anonymous" type="checkbox" class="size-4 accent-[var(--ds-color-brand)]" />
                      匿名回复
                    </label>
                    <span v-if="replyDraft.anonymous" role="status" class="text-xs"
                      :class="replyAnonBlocked ? 'text-[var(--ds-color-danger)]' : 'text-[var(--ds-color-text-2)]'">
                      {{ replyAnonBlocked ? '匿名回复已关闭' : '站长可查看昵称' }}
                    </span>
                    <div class="flex items-center gap-2 ml-auto">
                      <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="cancelReply">取消</button>
                      <button
                        type="submit"
                        class="ds-btn ds-btn--primary ds-btn--sm"
                        :disabled="replySubmitting || replyAnonBlocked || !replyDraft.text.trim()"
                      >
                        {{ replySubmitting ? '发送中…' : '发送' }}
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </TransitionGroup>
          </Transition>

          <Transition name="ds-fade">
            <div v-if="commentsHasMore" class="flex justify-center pt-1">
              <button
                type="button"
                class="ds-btn ds-btn--soft ds-btn--sm"
                :disabled="loadingMoreComments"
                @click="loadMoreComments"
              >
                {{ loadingMoreComments ? '加载中…' : '加载更多评论' }}
              </button>
            </div>
          </Transition>
        </section>
      </div>
    </Transition>

    <ReportModal
      v-if="reportMounted"
      :open="Boolean(reportTarget)"
      :target-type="reportTarget?.type || 'post'"
      :target-id="reportTarget?.id || ''"
      @close="reportTarget = null"
    />
    <ImageLightbox
      v-if="lightboxMounted"
      :src="lightboxSrc"
      :images="lightboxImages"
      @close="lightboxSrc = null"
    />
    <UserProfileModal
      v-if="profileMounted"
      :open="Boolean(profileUserId)"
      :user-id="profileUserId"
      @close="profileUserId = null"
    />
    <Teleport to="body">
      <div
        v-if="revisionsOpen"
        class="ds-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="编辑历史"
        @click.self="revisionsOpen = false"
      >
        <div ref="revisionsDialog" tabindex="-1" class="ds-modal [--ds-modal-width:560px]">
          <div class="flex items-center justify-between mb-3">
            <h2 class="text-base font-semibold">编辑历史</h2>
            <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="revisionsOpen = false">关闭</button>
          </div>
          <p v-if="revisionsLoading" class="py-6 text-center text-sm text-[var(--ds-color-text-3)]">加载中…</p>
          <div v-else-if="revisionsError" class="py-6 text-center flex flex-col items-center gap-2.5">
            <p role="alert" class="text-sm text-[var(--ds-color-danger)]">{{ revisionsError }}</p>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadRevisions">重试</button>
          </div>
          <p v-else-if="!revisions.length" class="py-6 text-center text-sm text-[var(--ds-color-text-3)]">暂无修订记录</p>
          <div v-else class="max-h-[60vh] overflow-y-auto">
            <div v-for="rev in revisions" :key="rev.id" class="p-3 flex items-center justify-between gap-3 rounded-[var(--ds-radius-control)] even:bg-[var(--ds-color-surface-soft)]">
              <div class="min-w-0">
                <div class="text-sm font-medium truncate">v{{ rev.version }} · {{ rev.title }}</div>
                <div class="text-xs text-[var(--ds-color-text-3)]">{{ formatShanghaiFull(rev.createdAt) }} {{ rev.summary ? `· ${rev.summary}` : '' }}</div>
              </div>
              <button
                v-if="isOwner"
                type="button"
                class="ds-btn ds-btn--sm shrink-0"
                :disabled="Boolean(rollbackBusyId)"
                @click="rollbackToRevision(rev.id)"
              >
                {{ rollbackBusyId === rev.id ? '恢复中…' : '恢复此版本' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.post-topics {
  display: flex;
  flex-wrap: wrap;
  gap: 0 16px;
  font-size: var(--ds-text-xs);
  margin-block: -6px;
}
.post-topics a, .post-toc button {
  display: flex;
  align-items: center;
  min-height: var(--ds-control-sm);
  color: var(--ds-color-text-2);
  overflow-wrap: anywhere;
}
.post-topics .series-link {
  width: 100%;
  text-wrap: balance;
  color: var(--ds-color-brand-strong);
  font-weight: var(--td-font-weight-medium);
}
.post-toc {
  background: var(--ds-color-surface);
  padding: 12px 16px;
  border-radius: var(--ds-radius-md);
}
.post-toc button { width: 100%; text-align: left; cursor: pointer; }
.post-topics a:hover, .post-toc button:hover {
  color: var(--ds-color-brand-strong);
  text-decoration: underline;
  text-underline-offset: .2em;
}
@media (width < 48rem) {
  .post-toc button, .post-topics a { min-height: var(--ds-control-touch); }
}
.post-tools {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  color: var(--ds-color-text-3);
  background: var(--ds-color-surface);
  padding: 4px;
  border-radius: var(--ds-radius-md);
}
.post-tools > span { padding-inline: 8px; }
.post-tools .post-action { padding-inline: 10px; }
.post-tools [aria-pressed="true"] { background: var(--ds-color-brand-soft); }
@media (max-width: 420px) {
  .post-tools .post-action { flex: auto; padding-inline: 4px; }
}
.post-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  padding: 0 4px;
  border-radius: var(--ds-radius-control);
  font-size: var(--ds-text-sm);
  color: var(--ds-color-text-2);
  cursor: pointer;
}
.post-action:hover { color: var(--ds-color-brand-strong); background: var(--ds-color-brand-soft); }
.comment-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-block: -4px;
  font-size: 0.8125rem;
  color: var(--ds-color-text-3);
}
.comment-actions time { margin-right: auto; }
@media (min-width: 48rem) {
  .post-action { min-height: 34px; }
}
</style>
