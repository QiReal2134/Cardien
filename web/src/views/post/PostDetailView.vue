<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, ApiError, type CommentItem, type PollData, type PostItem } from '@web/api/client';
import type { PostVisibility } from '@shared/constants';
import { PERM } from '@shared/permissions';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { confirmAction } from '@web/composables/useConfirm';
import { renderSafeMarkdown } from '@web/utils/markdown';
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
const isOwner = ref(false);
const visPanelOpen = ref(false);
const visDraft = ref<PostVisibility>('public');
const visAllowedText = ref('');
const visSaving = ref(false);
const visError = ref('');
const deleting = ref(false);
const hiding = ref(false);
const votingIdx = ref<number | null>(null);
const hasVoted = ref(false);
const votedOptionIdx = ref<number | null>(null);
const votedOptionIndices = ref<number[]>([]);
const multiPollSelection = ref<number[]>([]);
const serverCanPin = ref(false);
const liking = ref(false);
const bookmarking = ref(false);
let loadSeq = 0;

type PostDetailResponse = Awaited<ReturnType<typeof api.getPost>> & {
  hasVoted?: boolean;
  canPin?: boolean;
  votedIndex?: number | null;
  votedIndices?: number[] | null;
  isOwner?: boolean;
};

type CastVoteResponse = Awaited<ReturnType<typeof api.castVote>> & {
  votedIndex?: number;
  votedIndices?: number[];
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
  if (root.nextReplyOffset == null || loadingReplies.value.has(root.id)) return;
  const seq = loadSeq;
  loadingReplies.value.add(root.id);
  try {
    const res = await api.getComments(postId.value, { rootId: root.id, replyOffset: root.nextReplyOffset });
    if (seq !== loadSeq) return;
    const page = res.items.find(item => item.id === root.id);
    const replies = new Map((root.replies ?? []).map(reply => [reply.id, reply]));
    for (const reply of page?.replies ?? []) replies.set(reply.id, reply);
    root.replies = [...replies.values()].sort((a, b) =>
      Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id)
    );
    root.nextReplyOffset = page?.nextReplyOffset ?? null;
  } catch (err) {
    if (seq === loadSeq) site.notify(err instanceof ApiError ? err.message : '加载回复失败', 'error');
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

const sanitizedBody = computed(() => renderSafeMarkdown(post.value?.content || ''));

const MAX_COMMENT_HTML_CACHE_ENTRIES = 200;
const commentHtmlCache = new Map<string, { content: string; html: string }>();

function getCachedCommentHtml(id: string, content: string): string {
  const hit = commentHtmlCache.get(id);
  if (hit && hit.content === content) {
    commentHtmlCache.delete(id);
    commentHtmlCache.set(id, hit);
    return hit.html;
  }
  const html = renderSafeMarkdown(content);
  if (commentHtmlCache.has(id)) {
    commentHtmlCache.delete(id);
  } else if (commentHtmlCache.size >= MAX_COMMENT_HTML_CACHE_ENTRIES) {
    const oldest = commentHtmlCache.keys().next().value;
    if (oldest !== undefined) commentHtmlCache.delete(oldest);
  }
  commentHtmlCache.set(id, { content, html });
  return html;
}

const renderedCommentHtml = computed<Record<string, string>>(() => {
  const map: Record<string, string> = {};
  for (const c of comments.value) {
    map[c.id] = getCachedCommentHtml(c.id, c.content);
    if (c.replies?.length) {
      for (const r of c.replies) {
        map[r.id] = getCachedCommentHtml(r.id, r.content);
      }
    }
  }
  return map;
});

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
    const u = resolvedMediaUrls.value[m.id] || m.url;
    if (u) urls.push(u);
  }
  return urls;
});

const canPin = computed(() => serverCanPin.value || auth.can(PERM.PIN_POST));

const canModerate = computed(() => auth.canAdmin('moderatePost'));

const showAdminHide = computed(() => canModerate.value && post.value?.status === 'published');

const pollTotal = computed(() => {
  const p = post.value?.poll;
  if (!p) return 0;
  if (typeof p.totalVotes === 'number') return p.totalVotes;
  return (p.options || []).reduce((acc, o) => acc + Number(o.votes ?? o.count ?? 0), 0);
});

const myPollVote = computed(
  () => votedOptionIdx.value ?? post.value?.poll?.userVote ?? post.value?.poll?.myVote ?? null
);

const myPollVotes = computed<number[]>(() => {
  if (votedOptionIndices.value.length > 0) return votedOptionIndices.value;
  if (post.value?.poll?.votedIndices?.length) return post.value.poll.votedIndices;
  return myPollVote.value !== null ? [myPollVote.value] : [];
});

const isPollExpired = ref(false);
watch(
  () => [post.value?.poll?.expiresAt, post.value?.poll?.expired] as const,
  ([expiresAt, expired], _, onCleanup) => {
    const deadline = expiresAt ? Date.parse(expiresAt) : NaN;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function update() {
      if (timer !== undefined) clearTimeout(timer);
      const remaining = deadline - Date.now();
      isPollExpired.value = Boolean(expired) || remaining <= 0;
      if (!isPollExpired.value && Number.isFinite(remaining)) {
        timer = setTimeout(update, Math.min(remaining, 2_147_483_647));
      }
    }
    update();
    if (Number.isFinite(deadline)) document.addEventListener('visibilitychange', update);
    onCleanup(() => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    });
  },
  { immediate: true }
);

const pollShowResults = computed(
  () => hasVoted.value || myPollVotes.value.length > 0 || isPollExpired.value
);

function isOptionSelected(idx: number): boolean {
  if (pollShowResults.value) {
    return myPollVotes.value.includes(idx);
  }
  return multiPollSelection.value.includes(idx);
}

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

async function loadComments(seq = loadSeq) {
  commentsLoading.value = true;
  commentsError.value = '';
  commentsHasMore.value = false;
  commentsNextOffset.value = null;
  try {
    const data = await api.getComments(postId.value, { limit: 50 });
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

async function loadPostAndComments() {
  const seq = ++loadSeq;
  if (!isValidPostId(postId.value)) {
    errorMsg.value = '无效的帖子编号';
    loading.value = false;
    return;
  }
  loading.value = true;
  errorMsg.value = '';
  try {
    void loadComments(seq);
    const postRes = await api.getPost(postId.value) as PostDetailResponse;
    if (seq !== loadSeq) return;
    post.value = postRes.post;
    isOwner.value = Boolean(postRes.isOwner);
    hasVoted.value = Boolean(postRes.hasVoted ?? postRes.post?.hasVoted);
    votedOptionIdx.value =
      postRes.votedIndex ?? postRes.post?.votedIndex ?? postRes.post?.poll?.votedIndex ?? null;
    votedOptionIndices.value =
      postRes.votedIndices ?? postRes.post?.votedIndices ?? postRes.post?.poll?.votedIndices ?? [];
    multiPollSelection.value = [];
    serverCanPin.value = Boolean(postRes.canPin ?? postRes.post?.canPin);
    if (post.value) {
      void resolvePrivateMedia(post.value, seq);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    errorMsg.value = err instanceof ApiError ? err.message : '加载帖子详情失败';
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
  liking.value = true;
  try {
    const res = await api.toggleLike(post.value.id);
    if (post.value) {
      post.value.liked = res.liked;
      post.value.likeCount = res.likeCount;
    }
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    liking.value = false;
  }
}

async function onBookmark() {
  if (!post.value || bookmarking.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  bookmarking.value = true;
  try {
    const res = await api.toggleBookmark(post.value.id);
    if (post.value) {
      post.value.bookmarked = res.bookmarked;
    }
    site.notify(res.bookmarked ? '已加入收藏' : '已取消收藏', 'success', 2000);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    bookmarking.value = false;
  }
}

async function onPin() {
  if (!post.value) return;
  try {
    const res = await api.togglePinPost({ postId: post.value.id });
    post.value.isPinned = res.pinned;
    site.notify(res.pinned ? '帖子已置顶' : '已取消置顶', 'success');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '置顶操作失败', 'error');
  }
}

function toggleMultiOption(idx: number) {
  if (pollShowResults.value || votingIdx.value !== null) return;
  const cur = multiPollSelection.value;
  if (cur.includes(idx)) {
    multiPollSelection.value = cur.filter((i) => i !== idx);
  } else {
    multiPollSelection.value = [...cur, idx];
  }
}

async function onVote(idx: number) {
  if (!post.value?.poll) return;
  if (post.value.poll.multiple) {
    toggleMultiOption(idx);
    return;
  }
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (votingIdx.value !== null || pollShowResults.value) return;
  votingIdx.value = idx;
  try {
    const res = (await api.castVote({ postId: post.value.id, optionIndex: idx })) as CastVoteResponse;
    if (res.poll) post.value.poll = res.poll as PollData;
    hasVoted.value = true;
    votedOptionIdx.value = res.votedIndex ?? idx;
    votedOptionIndices.value = res.votedIndices ?? [res.votedIndex ?? idx];
    site.notify('投票成功', 'success', 2000);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 409 || err.code === 'ALREADY_VOTED')) {
      hasVoted.value = true;
      try {
        const fresh = (await api.getPost(post.value.id)) as PostDetailResponse;
        if (fresh.post?.poll) post.value.poll = fresh.post.poll;
        if (typeof fresh.hasVoted === 'boolean') hasVoted.value = fresh.hasVoted;
        const freshIdx = fresh.votedIndex ?? fresh.post?.votedIndex ?? fresh.post?.poll?.votedIndex ?? null;
        if (freshIdx !== null) votedOptionIdx.value = freshIdx;
        const freshIndices = fresh.votedIndices ?? fresh.post?.votedIndices ?? fresh.post?.poll?.votedIndices;
        if (freshIndices?.length) votedOptionIndices.value = freshIndices;
      } catch {
        // ignore follow-up refresh error
      }
      site.notify('你已经投过票，已同步最新结果', 'info');
    } else {
      site.notify(err instanceof ApiError ? err.message : '投票失败', 'error');
    }
  } finally {
    votingIdx.value = null;
  }
}

async function submitMultiVote() {
  if (!post.value?.poll || !post.value.poll.multiple) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (votingIdx.value !== null || pollShowResults.value || !multiPollSelection.value.length) return;
  votingIdx.value = -1;
  try {
    const indices = [...multiPollSelection.value].sort((a, b) => a - b);
    const res = (await api.castVote({ postId: post.value.id, optionIndices: indices })) as CastVoteResponse;
    if (res.poll) post.value.poll = res.poll as PollData;
    hasVoted.value = true;
    votedOptionIndices.value = res.votedIndices ?? indices;
    site.notify('投票成功', 'success', 2000);
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '投票失败', 'error');
  } finally {
    votingIdx.value = null;
  }
}

async function submitComment() {
  if (!post.value || commentSubmitting.value || commentsLoading.value) return;
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  const draft = commentInput.value;
  const text = draft.trim();
  if (!text) return;

  const targetPostId = post.value.id;
  commentSubmitting.value = true;
  try {
    const res = await api.createComment({
      postId: targetPostId,
      content: text,
      isAnonymous: commentAnon.value,
    });
    if (post.value?.id !== targetPostId) return;
    if (commentInput.value === draft) commentInput.value = '';
    if (res.status === 'pending') {
      site.notify('评论已提交，审核通过后展示', 'info');
    } else {
      if (res.comment && !commentsError.value) {
        comments.value.push({ ...res.comment, replies: res.comment.replies ?? [] });
        post.value.commentCount = Number(post.value.commentCount ?? 0) + 1;
      } else {
        await loadComments();
      }
      const awarded = typeof res.expAwarded === 'number' ? res.expAwarded : 5;
      if (awarded > 0 && auth.user) {
        auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + awarded });
      }
      site.notify(awarded > 0 ? `评论发布成功 +${awarded} EXP` : '评论发布成功', 'success', 2400);
    }
  } catch (err) {
    if (post.value?.id === targetPostId) {
      site.notify(err instanceof ApiError ? err.message : '发布评论失败', 'error');
    }
  } finally {
    commentSubmitting.value = false;
  }
}

function commentDisplayName(c: CommentItem): string {
  return displayAuthorName(c);
}

function openReply(c: CommentItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  replyTarget.value = { id: c.id, name: commentDisplayName(c) };
  if (!replyDrafts.value.has(c.id)) {
    replyDrafts.value.set(c.id, { text: '', anonymous: false });
  }
  void nextTick(() => commentsEl.value?.querySelector<HTMLTextAreaElement>('textarea[data-reply]')?.focus());
}

function cancelReply() {
  if (replyTarget.value) replyDrafts.value.delete(replyTarget.value.id);
  replyTarget.value = null;
}

function isReplyingTo(c: CommentItem): boolean {
  if (!replyTarget.value) return false;
  if (replyTarget.value.id === c.id) return true;
  return (c.replies ?? []).some((r) => r.id === replyTarget.value?.id);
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
  if (!root.replies) root.replies = [];
  if (!root.replies.some((x) => x.id === comment.id)) root.replies.push(comment);
}

async function submitReply() {
  if (!post.value || !replyTarget.value || replySubmitting.value) return;
  const targetId = replyTarget.value.id;
  const draft = replyDraft.value;
  if (!draft) return;
  const sentText = draft.text;
  const sentAnon = draft.anonymous;
  const text = sentText.trim();
  if (!text) return;

  const targetPostId = post.value.id;
  replySubmitting.value = true;
  try {
    const res = await api.createComment({
      postId: targetPostId,
      content: text,
      isAnonymous: sentAnon,
      replyToId: targetId,
    });
    if (post.value?.id !== targetPostId) return;
    if (res.status === 'pending') {
      site.notify('回复已提交，审核通过后展示', 'info');
    } else if (res.comment) {
      appendReplyToTree(res.comment);
      post.value.commentCount = Number(post.value.commentCount ?? 0) + 1;
      const awarded = typeof res.expAwarded === 'number' ? res.expAwarded : 5;
      if (awarded > 0 && auth.user) {
        auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + awarded });
      }
      site.notify(awarded > 0 ? `回复发布成功 +${awarded} EXP` : '回复发布成功', 'success', 2400);
    } else {
      await loadPostAndComments();
    }
    if (replyDrafts.value.get(targetId) === draft && draft.text === sentText && draft.anonymous === sentAnon) {
      replyDrafts.value.delete(targetId);
      if (replyTarget.value?.id === targetId) replyTarget.value = null;
    }
  } catch (err) {
    if (post.value?.id === targetPostId) {
      site.notify(err instanceof ApiError ? err.message : '发布回复失败', 'error');
    }
  } finally {
    replySubmitting.value = false;
  }
}

function onReplyKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitReply();
  }
}

/* ---------- 作者：修改可见范围 / 删除帖子 ---------- */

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
    visError.value = '请填写至少一位用户的手机号、昵称或 ID';
    return;
  }

  visSaving.value = true;
  visError.value = '';
  try {
    const res = await api.updatePostVisibility({
      postId: post.value.id,
      visibility: visDraft.value,
      allowedUserIds,
    });
    if (post.value) post.value.visibility = res.visibility;
    visPanelOpen.value = false;
    site.notify('可见范围已更新', 'success');
  } catch (err) {
    visError.value = err instanceof ApiError ? err.message : '修改失败';
  } finally {
    visSaving.value = false;
  }
}

async function onDeletePost() {
  if (!post.value || deleting.value) return;
  const confirmed = await confirmAction({
    title: '删除帖子',
    message: '删除后无法恢复，评论与置顶将一并下架。',
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;

  deleting.value = true;
  try {
    await api.deletePost(post.value.id);
    site.notify('帖子已删除', 'success');
    void router.push('/');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '删除失败', 'error');
  } finally {
    deleting.value = false;
  }
}

/* ---------- 管理员：强制隐藏并送后台复审 ---------- */

async function onAdminHide() {
  if (!post.value || hiding.value) return;
  const confirmed = await confirmAction({
    title: '强制隐藏并送复审',
    message: '该帖子将立即从前台隐藏，并进入后台复审队列。',
    confirmText: '隐藏并送审',
    danger: true,
  });
  if (!confirmed) return;

  hiding.value = true;
  try {
    const res = await api.adminPostStatus({
      postId: post.value.id,
      action: 'hide',
      reason: '管理员强制隐藏，等待复审',
    });
    if (post.value) {
      post.value.status = res.status ?? 'pending';
      post.value.isPinned = false;
    }
    site.notify('已隐藏并送入复审队列', 'success');
  } catch (err) {
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    hiding.value = false;
  }
}

const shareCopied = ref(false);
let shareTimer: number | null = null;

function goBack() {
  if (typeof window !== 'undefined' && window.history.length > 1) {
    router.back();
  } else {
    void router.push('/articles');
  }
}

function onCommentKeydown(e: KeyboardEvent) {
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    e.preventDefault();
    void submitComment();
  }
}

async function copyShareLink() {
  try {
    await navigator.clipboard.writeText(window.location.href);
    shareCopied.value = true;
    if (shareTimer !== null) window.clearTimeout(shareTimer);
    shareTimer = window.setTimeout(() => {
      shareCopied.value = false;
    }, 1800);
    site.notify('帖子链接已复制到剪贴板', 'success', 2000);
  } catch {
    site.notify('请手动复制链接', 'info');
  }
}

function optionPct(votes: number): number {
  if (pollTotal.value <= 0) return 0;
  return Math.round((votes / pollTotal.value) * 100);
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
  postId,
  () => {
    resolvedMediaUrls.value = {};
    comments.value = [];
    commentsHasMore.value = false;
    commentsNextOffset.value = null;
    loadingMoreComments.value = false;
    commentInput.value = '';
    commentAnon.value = false;
    commentSubmitting.value = false;
    replyTarget.value = null;
    replyDrafts.value.clear();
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
    hasVoted.value = false;
    votedOptionIdx.value = null;
    votedOptionIndices.value = [];
    multiPollSelection.value = [];
    votingIdx.value = null;
    serverCanPin.value = false;
    void loadPostAndComments();
  },
  { immediate: true }
);

let wasAuthInitialized = auth.initialized;

watch(
  () => auth.isLoggedIn,
  () => {
    const initializedBefore = wasAuthInitialized;
    wasAuthInitialized = auth.initialized;
    if (!initializedBefore) return;
    resolvedMediaUrls.value = {};
    void loadPostAndComments();
  }
);

onMounted(() => window.addEventListener('scroll', onScroll, { passive: true }));
onUnmounted(() => {
  ++loadSeq;
  window.removeEventListener('scroll', onScroll);
  if (scrollRafId) {
    cancelAnimationFrame(scrollRafId);
    scrollRafId = 0;
  }
  rafPending = false;
  if (shareTimer !== null) window.clearTimeout(shareTimer);
});
</script>

<template>
  <div class="max-w-[800px] mx-auto">
    <!-- Reading Progress Bar -->
    <div
      ref="progressBarRef"
      class="fixed top-14 left-0 right-0 h-[2px] z-20 origin-left pointer-events-none"
      style="background: var(--ds-color-indicator); transform: scaleX(0)"
    />

    <div class="flex min-h-12 items-center justify-between md:mb-2 max-md:sticky max-md:top-0 max-md:z-10 max-md:min-h-14 max-md:-mx-3 max-md:px-3 max-md:bg-[var(--ds-color-surface)] max-md:border-b max-md:border-[var(--ds-color-border)]">
      <button type="button" class="post-action" @click="goBack">
        <IconSvg name="back" :size="18" /> 返回
      </button>
      <div v-if="post && !loading && !errorMsg" class="flex items-center gap-2">
        <button type="button" class="post-action" @click="copyShareLink">
          <IconSvg :name="shareCopied ? 'check' : 'share'" :size="17" />
          {{ shareCopied ? '已复制' : '分享' }}
        </button>
        <PostOverflow direction="down" @report="openReport('post', post.id)">
          <RouterLink v-if="isOwner" :to="`/compose?edit=${encodeURIComponent(post.id)}`">
            <IconSvg name="pen" :size="17" /> 编辑
          </RouterLink>
          <RouterLink
            v-if="auth.isLoggedIn && !post.isAnonymous && post.authorId && post.authorId !== auth.user?.id"
            :to="`/messages?peer=${encodeURIComponent(post.authorId)}`"
          >
            <IconSvg name="mail" :size="17" /> 私信作者
          </RouterLink>
          <button v-if="canPin" type="button" @click="onPin">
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
      <div v-if="loading" key="loading" class="ds-card ds-mobile-flat p-4 md:p-8 animate-pulse flex flex-col gap-4">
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

      <div v-else-if="errorMsg || !post" key="error" class="ds-card ds-mobile-flat p-8 text-center flex flex-col items-center gap-3">
        <p class="text-[0.9375rem] text-[var(--ds-color-danger)]">{{ errorMsg || '帖子不存在或无权查看' }}</p>
        <button type="button" class="ds-btn ds-btn--sm" @click="router.push('/')">返回首页</button>
      </div>

      <div v-else key="content" class="ds-card ds-mobile-flat px-4 md:px-8">
        <article class="flex min-w-0 flex-col gap-4 pt-2 md:pt-7 pb-3">
          <!-- Visibility Editor (author only) -->
          <div
            v-if="visPanelOpen && isOwner"
            class="p-3.5 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col gap-2.5"
            style="background: var(--ds-color-surface-soft)"
          >
            <div class="flex flex-wrap items-center gap-2">
              <label
                v-for="opt in [
                  { val: 'public', label: '全校公开' },
                  { val: 'private', label: '仅自己可见' },
                  { val: 'selected', label: '指定同学可见' },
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
              placeholder="手机号 / 昵称 / 用户 ID"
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

          <div class="flex items-center justify-between gap-3 flex-wrap">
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
                :name="post.isAnonymous ? '匿名同学' : post.authorName"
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
                  <time class="tabular-nums">{{ formatShanghaiFull(post.createdAt) }}</time>
                  <span v-if="post.viewCount != null" class="min-[420px]:hidden tabular-nums">{{ post.viewCount }} 次浏览</span>
                  <span v-if="post.blockName" class="[overflow-wrap:anywhere]">{{ post.blockName }}</span>
                </div>
              </div>
            </div>

            <div v-if="post.isPinned || post.visibility === 'private' || post.visibility === 'selected'" class="flex items-center gap-2 flex-wrap">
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

          <h1 class="text-[1.25rem] sm:text-[1.5rem] font-semibold leading-[1.45] text-[var(--ds-color-text)] break-words pt-1">
            {{ post.title || '无标题' }}
          </h1>

          <!-- Sanitized Markdown Body (Editorial Reading Experience) -->
          <div class="md-prose !text-base !leading-[1.8]" v-html="sanitizedBody" />

          <!-- Post Images -->
          <div
            v-if="post.media && post.media.length"
            class="grid grid-cols-1 gap-2"
            :class="{ 'sm:grid-cols-2': post.media.length > 1 }"
          >
            <div
              v-for="img in post.media"
              :key="img.id"
              class="rounded-[var(--ds-radius-md)] overflow-hidden border border-[var(--ds-color-border)] bg-[var(--ds-color-surface-soft)]"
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
                  :class="post.media.length === 1 ? 'max-h-[66vh] object-contain' : 'aspect-[16/10] max-h-[420px] object-cover'"
                />
              </button>
              <div v-else class="min-h-[160px] flex items-center justify-center p-6 text-center text-[0.8125rem] text-[var(--ds-color-text-3)]">
                {{ img.status === 'review' ? '审核中' : '无查看权限' }}
              </div>
            </div>
          </div>

          <!-- Embedded Poll -->
          <div
            v-if="post.poll && post.poll.options?.length"
            class="flex flex-col gap-2.5"
          >
            <div class="flex items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums flex-wrap gap-2">
              <span class="text-base font-semibold text-[var(--ds-color-text)] inline-flex items-center gap-1.5 [overflow-wrap:anywhere]">
                <IconSvg name="poll" :size="15" /> {{ post.poll.question || post.poll.title || '帖子投票' }}
                <span v-if="post.poll.multiple" class="ds-badge !h-[18px] !text-[0.6875rem]">多选</span>
              </span>
              <span class="inline-flex items-center gap-2">
                <span v-if="isPollExpired" class="text-[var(--ds-color-danger)]">已截止</span>
                <span v-else-if="post.poll.expiresAt">截止 {{ formatShanghaiFull(post.poll.expiresAt) }}</span>
                <span>{{ pollTotal }} 票</span>
              </span>
            </div>
            <button
              v-for="(opt, idx) in post.poll.options"
              :key="idx"
              type="button"
              class="relative w-full min-h-[44px] px-3.5 py-2 rounded-[var(--ds-radius-sm)] border text-left flex items-center justify-between gap-2 overflow-hidden cursor-pointer disabled:cursor-default transition-colors duration-200"
              :style="{
                background: 'var(--ds-color-surface)',
                borderColor: isOptionSelected(idx) ? 'var(--ds-color-brand)' : 'var(--ds-color-border)',
              }"
              :disabled="votingIdx !== null || pollShowResults"
              @click="onVote(idx)"
            >
              <span
                class="absolute inset-0 origin-left pointer-events-none transition-transform duration-300 ease-[var(--ds-ease)]"
                :style="{
                  transform: `scaleX(${pollShowResults ? optionPct(Number(opt.votes ?? opt.count ?? 0)) / 100 : 0})`,
                  background: isOptionSelected(idx) ? 'var(--ds-color-brand-soft)' : 'var(--ds-color-surface-sink)',
                }"
              />
              <span class="relative z-10 text-[0.875rem] min-w-0 break-words text-left flex items-center gap-2">
                <IconSvg v-if="post.poll.multiple && !pollShowResults && isOptionSelected(idx)" name="check" :size="14" class="text-[var(--ds-color-brand)]" />
                {{ opt.text || opt.label }}
              </span>
              <Transition name="ds-fade">
                <span
                  v-if="pollShowResults"
                  class="relative z-10 text-[0.75rem] font-semibold tabular-nums shrink-0"
                >
                  {{ Number(opt.votes ?? opt.count ?? 0) }} 票 ({{ optionPct(Number(opt.votes ?? opt.count ?? 0)) }}%)
                </span>
              </Transition>
            </button>
            <div v-if="post.poll.multiple && !pollShowResults" class="flex justify-end pt-1">
              <button
                type="button"
                class="ds-btn ds-btn--primary ds-btn--sm"
                :disabled="votingIdx !== null || !multiPollSelection.length"
                @click="submitMultiVote"
              >
                {{ votingIdx !== null ? '提交中…' : '投票' }}
              </button>
            </div>
          </div>

          <div class="flex items-center flex-wrap gap-x-3 max-[420px]:justify-between text-[var(--ds-color-text-3)]">
            <span v-if="post.viewCount != null" class="mr-auto text-[0.8125rem] tabular-nums max-[420px]:hidden">{{ post.viewCount }} 次浏览</span>
            <button type="button" class="post-action" @click="commentEditor?.focus()">
              <IconSvg name="comment" /> 评论
            </button>
            <button
              type="button" class="post-action tabular-nums"
              :class="{ '!text-[var(--ds-color-danger)]': post.liked }"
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

        <section id="comments" ref="commentsEl" class="scroll-mt-[72px] border-t border-[var(--ds-color-border)] py-5 flex flex-col gap-4">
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
              maxlength="1000"
              class="ds-textarea !text-base !leading-relaxed"
              aria-label="评论内容"
              :placeholder="auth.isLoggedIn ? '写评论…' : '登录后评论'"
              @keydown="onCommentKeydown"
            />
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div class="flex items-center gap-3">
                <label
                  v-if="site.config.allowAnonymous"
                  class="inline-flex items-center gap-1.5 min-h-11 text-sm text-[var(--ds-color-text-3)] cursor-pointer select-none"
                >
                  <input v-model="commentAnon" type="checkbox" class="size-4 accent-[var(--ds-color-brand)]" />
                  匿名评论
                </label>
                <Transition name="ds-fade">
                  <span v-if="commentInput.length > 0" class="text-[0.75rem] text-[var(--ds-color-muted)] tabular-nums">
                    {{ commentInput.length }}/1000
                  </span>
                </Transition>
              </div>
              <button
                type="submit"
                class="ds-btn ds-btn--primary ds-btn--sm"
                :disabled="commentsLoading || commentSubmitting || !commentInput.trim()"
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
              class="flex flex-col divide-y divide-[var(--ds-color-border)]"
            >
              <div
                v-for="c in comments"
                :key="c.id"
                v-memo="[
                  c.id,
                  c.content,
                  c.replies?.length ?? 0,
                  c.nextReplyOffset,
                  loadingReplies.has(c.id),
                  activeReplyRootId === c.id,
                  activeReplyRootId === c.id ? replyTarget?.id : '',
                  activeReplyRootId === c.id ? replyDraft?.text : '',
                  activeReplyRootId === c.id ? replyDraft?.anonymous : false,
                  activeReplyRootId === c.id ? replySubmitting : false,
                ]"
                class="ds-cv-comment py-4 first:pt-1 last:pb-1 flex flex-col gap-3"
              >
                <div class="flex gap-3">
                  <AvatarBadge
                    :name="c.isAnonymous ? '匿名同学' : c.authorName"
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
                        {{ commentDisplayName(c) }}
                      </button>
                      <span v-else class="[overflow-wrap:anywhere]">{{ commentDisplayName(c) }}</span>
                      <VerifiedBadges v-if="!c.isAnonymous" :role="c.authorRole" :is-verified="c.authorIsVerified" size="xs" />
                    </div>
                    <div class="md-prose !text-base" v-html="renderedCommentHtml[c.id] || ''" />
                    <div class="comment-actions">
                      <time>{{ formatRelativeTime(c.createdAt) }}</time>
                      <button type="button" class="post-action" @click="openReply(c)">回复</button>
                      <PostOverflow @report="openReport('comment', c.id)" />
                    </div>
                  </div>
                </div>

                <!-- Replies -->
                <div
                  v-if="c.replies && c.replies.length"
                  class="ml-11 flex flex-col gap-3"
                >
                  <div v-for="r in c.replies" :key="r.id" class="flex gap-2.5">
                    <AvatarBadge
                      :name="r.isAnonymous ? '匿名同学' : r.authorName"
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
                          {{ commentDisplayName(r) }}
                        </button>
                        <span v-else class="font-semibold">{{ commentDisplayName(r) }}</span>
                        <VerifiedBadges v-if="!r.isAnonymous" :role="r.authorRole" :is-verified="r.authorIsVerified" size="xs" />
                        <span v-if="r.replyToName" class="text-[var(--ds-color-text-3)]">回复 @{{ r.replyToName }}</span>
                      </div>
                      <div class="md-prose !text-[0.9375rem]" v-html="renderedCommentHtml[r.id] || ''" />
                      <div class="comment-actions">
                        <time>{{ formatRelativeTime(r.createdAt) }}</time>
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
                  v-if="isReplyingTo(c) && replyDraft"
                  class="sm:ml-11 flex flex-col gap-2"
                  @submit.prevent="submitReply"
                >
                  <textarea
                    v-model="replyDraft.text" data-reply
                    rows="2"
                    maxlength="1000"
                    class="ds-textarea !text-base !leading-relaxed"
                    :aria-label="`回复 ${replyTarget?.name || ''}`"
                    :placeholder="`回复 @${replyTarget?.name || ''}…`"
                    @keydown="onReplyKeydown"
                  />
                  <div class="flex items-center justify-between gap-2 flex-wrap">
                    <label
                      v-if="site.config.allowAnonymous"
                      class="inline-flex items-center gap-1.5 min-h-11 text-sm text-[var(--ds-color-text-3)] cursor-pointer select-none"
                    >
                      <input v-model="replyDraft.anonymous" type="checkbox" class="size-4 accent-[var(--ds-color-brand)]" />
                      匿名回复
                    </label>
                    <div class="flex items-center gap-2 ml-auto">
                      <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="cancelReply">取消</button>
                      <button
                        type="submit"
                        class="ds-btn ds-btn--primary ds-btn--sm"
                        :disabled="replySubmitting || !replyDraft.text.trim()"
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
                class="ds-btn ds-btn--sm"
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
  </div>
</template>

<style scoped>
.post-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 44px;
  min-width: 44px;
  padding: 0 4px;
  font-size: 0.875rem;
  color: var(--ds-color-text-2);
  cursor: pointer;
}
.post-action:hover { color: var(--ds-color-brand-text); }
.comment-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-block: -4px;
  font-size: 0.8125rem;
  color: var(--ds-color-text-3);
}
.comment-actions time { margin-right: auto; }
@media (min-width: 768px) {
  .post-action { min-height: 34px; }
}
</style>
