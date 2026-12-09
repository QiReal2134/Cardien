<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import { api, ApiError, type PollData, type PostItem } from '@web/api/client';
import { resolveUserTitles } from '@shared/levels';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { extractPlainExcerpt, highlightSearchHtml } from '@web/utils/text';
import { formatRelativeTime, resolveAdaptiveNameColor, displayAuthorName } from '@web/utils/format';
import AvatarBadge from './AvatarBadge.vue';
import CustomTitleBadges from './CustomTitleBadges.vue';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  post: PostItem;
  searchQuery?: string;
}>();

const emit = defineEmits<{
  report: [postId: string];
  previewImage: [url: string];
  updated: [post: PostItem];
}>();

const auth = useAuthStore();
const site = useSiteStore();

const localLiked = ref(Boolean(props.post.liked));
const localLikeCount = ref(Number(props.post.likeCount ?? 0));
const localBookmarked = ref(Boolean(props.post.bookmarked));
const liking = ref(false);
const bookmarking = ref(false);
const likePop = ref(false);
const bookmarkPop = ref(false);
const localPoll = ref<PollData | null>(props.post.poll ? { ...props.post.poll } : null);
const localHasVoted = ref(
  Boolean(props.post.hasVoted ?? props.post.poll?.hasVoted) ||
    (props.post.votedIndex ?? props.post.poll?.votedIndex ?? props.post.poll?.userVote ?? props.post.poll?.myVote ?? null) !== null
);
const localVotedIndex = ref<number | null>(
  props.post.votedIndex ?? props.post.poll?.votedIndex ?? props.post.poll?.userVote ?? props.post.poll?.myVote ?? null
);
const votingIdx = ref<number | null>(null);
let likePopRaf = 0;
let bookmarkPopRaf = 0;

onUnmounted(() => {
  if (likePopRaf) cancelAnimationFrame(likePopRaf);
  if (bookmarkPopRaf) cancelAnimationFrame(bookmarkPopRaf);
});

watch(
  () => props.post,
  (next) => {
    localLiked.value = Boolean(next.liked);
    localLikeCount.value = Number(next.likeCount ?? 0);
    localBookmarked.value = Boolean(next.bookmarked);
    localPoll.value = next.poll ? { ...next.poll } : null;
    localVotedIndex.value =
      next.votedIndex ?? next.poll?.votedIndex ?? next.poll?.userVote ?? next.poll?.myVote ?? null;
    localHasVoted.value =
      Boolean(next.hasVoted ?? next.poll?.hasVoted) || localVotedIndex.value !== null;
  }
);

const displayName = computed(() => displayAuthorName(props.post));

const titles = computed(() =>
  props.post.isAnonymous
    ? null
    : resolveUserTitles({
        level: props.post.authorLevel ?? 1,
        role: props.post.authorRole ?? 'user',
        specialTitle: props.post.authorSpecialTitle ?? null,
      })
);

const titleHtml = computed(() =>
  highlightSearchHtml(props.post.title || '无标题动态', props.searchQuery || '')
);

const excerptHtml = computed(() =>
  highlightSearchHtml(extractPlainExcerpt(props.post.content || '', 200), props.searchQuery || '')
);

const pollTotalVotes = computed(() => {
  if (!localPoll.value) return 0;
  if (typeof localPoll.value.totalVotes === 'number') return localPoll.value.totalVotes;
  return (localPoll.value.options || []).reduce((acc, o) => acc + Number(o.votes ?? o.count ?? 0), 0);
});

const myPollVote = computed(
  () => localVotedIndex.value ?? localPoll.value?.votedIndex ?? localPoll.value?.userVote ?? localPoll.value?.myVote ?? null
);
const hasPollResult = computed(
  () => localHasVoted.value || myPollVote.value !== null || Boolean(localPoll.value?.expired)
);

async function onLike() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (liking.value) return;
  liking.value = true;
  const prevLiked = localLiked.value;
  const prevCount = localLikeCount.value;
  localLiked.value = !prevLiked;
  localLikeCount.value = Math.max(0, prevCount + (localLiked.value ? 1 : -1));
  if (localLiked.value) {
    likePop.value = false;
    if (likePopRaf) cancelAnimationFrame(likePopRaf);
    likePopRaf = requestAnimationFrame(() => {
      likePopRaf = 0;
      likePop.value = true;
    });
  }
  try {
    const res = await api.toggleLike(props.post.id);
    localLiked.value = res.liked;
    localLikeCount.value = res.likeCount;
    emit('updated', {
      ...props.post,
      liked: res.liked,
      likeCount: res.likeCount,
    });
  } catch (err) {
    localLiked.value = prevLiked;
    localLikeCount.value = prevCount;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    liking.value = false;
  }
}

async function onBookmark() {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (bookmarking.value) return;
  bookmarking.value = true;
  const prev = localBookmarked.value;
  localBookmarked.value = !prev;
  if (localBookmarked.value) {
    bookmarkPop.value = false;
    if (bookmarkPopRaf) cancelAnimationFrame(bookmarkPopRaf);
    bookmarkPopRaf = requestAnimationFrame(() => {
      bookmarkPopRaf = 0;
      bookmarkPop.value = true;
    });
  }
  try {
    const res = await api.toggleBookmark(props.post.id);
    localBookmarked.value = res.bookmarked;
    emit('updated', {
      ...props.post,
      bookmarked: res.bookmarked,
    });
    site.notify(res.bookmarked ? '已加入收藏' : '已取消收藏', 'success', 2000);
  } catch (err) {
    localBookmarked.value = prev;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    bookmarking.value = false;
  }
}

async function onVote(idx: number) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login', '请先登录');
    return;
  }
  if (votingIdx.value !== null || hasPollResult.value) return;
  votingIdx.value = idx;
  try {
    const res = await api.castVote({ postId: props.post.id, optionIndex: idx });
    if (res.poll) {
      const votedIndex = res.votedIndex ?? res.poll.votedIndex ?? idx;
      const nextPoll: PollData = {
        ...res.poll,
        userVote: res.poll.userVote ?? votedIndex,
        votedIndex,
        hasVoted: true,
      };
      localPoll.value = nextPoll;
      localVotedIndex.value = votedIndex;
      localHasVoted.value = true;
      emit('updated', {
        ...props.post,
        poll: nextPoll,
        hasVoted: true,
        votedIndex,
      });
    }
    site.notify('投票成功', 'success', 2000);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 409 || err.code === 'ALREADY_VOTED')) {
      // Fixes P2 #32: always resync poll from server on 409 conflict instead of freezing at 0 votes
      try {
        const fresh = await api.getPost(props.post.id);
        if (fresh.post?.poll) {
          localPoll.value = { ...fresh.post.poll };
        }
        localVotedIndex.value =
          fresh.votedIndex ?? fresh.post?.votedIndex ?? fresh.post?.poll?.votedIndex ?? null;
        localHasVoted.value = Boolean(fresh.hasVoted ?? fresh.post?.hasVoted ?? true);
        if (fresh.post) {
          emit('updated', {
            ...fresh.post,
            hasVoted: localHasVoted.value,
            votedIndex: localVotedIndex.value,
          });
        }
      } catch {
        localHasVoted.value = true;
      }
      site.notify('你已投过票，已同步最新票数', 'info');
    } else {
      site.notify(err instanceof ApiError ? err.message : '投票失败', 'error');
    }
  } finally {
    votingIdx.value = null;
  }
}

function optionPct(votes: number): number {
  const total = pollTotalVotes.value;
  if (total <= 0) return 0;
  return Math.round((votes / total) * 100);
}
</script>

<template>
  <article class="ds-card ds-card-interactive ds-cv-card p-4 sm:p-5 flex flex-col gap-3">
    <!-- Author header -->
    <div class="flex items-center justify-between gap-2 flex-wrap">
      <div class="flex items-center gap-2 min-w-0">
        <AvatarBadge
          :name="displayName"
          :avatar-url="post.isAnonymous ? null : post.authorAvatarUrl"
          :role="post.authorRole"
          :level="post.authorLevel"
          :name-color="post.authorNameColor"
          :anonymous="Boolean(post.isAnonymous)"
          size="md"
          :show-level="!post.isAnonymous"
        />
        <div class="min-w-0">
          <div class="flex items-center gap-1.5 flex-wrap">
            <span
              class="text-[0.875rem] font-semibold truncate"
              :style="!post.isAnonymous && post.authorNameColor ? { color: resolveAdaptiveNameColor(post.authorNameColor, post.authorRole, post.authorLevel) } : undefined"
            >
              {{ displayName }}
            </span>
            <span v-if="post.isAnonymous" class="ds-badge">匿名</span>
            <span v-if="titles?.specialTitle" class="ds-badge ds-badge--accent">
              {{ titles.specialTitle }}
            </span>
            <CustomTitleBadges v-if="!post.isAnonymous" :titles="post.authorCustomTitles" />
          </div>
          <div class="text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
            {{ formatRelativeTime(post.createdAt) }}
          </div>
        </div>
      </div>

      <div class="flex items-center gap-1.5 flex-wrap">
        <Transition name="ds-pop">
          <span v-if="post.isPinned" class="inline-flex items-center text-[var(--ds-color-accent-text)]" title="置顶" aria-label="置顶">
            <IconSvg name="pin" :size="14" />
          </span>
        </Transition>
        <span v-if="post.status === 'pending'" class="ds-badge ds-badge--brand">审核中</span>
        <span v-else-if="post.status === 'folded'" class="ds-badge ds-badge--danger">已折叠</span>
        <span v-if="post.blockName" class="ds-badge">{{ post.blockName }}</span>
      </div>
    </div>

    <!-- Title & excerpt -->
    <RouterLink
      :to="`/post/${post.id}`"
      class="group flex flex-col gap-1.5 no-underline hover:no-underline"
    >
      <h3
        class="text-[1rem] font-semibold leading-[1.45] text-[var(--ds-color-text)] group-hover:text-[var(--ds-color-brand-text)] transition-colors break-words"
        v-html="titleHtml"
      />
      <p
        v-if="excerptHtml"
        class="text-[0.875rem] leading-relaxed text-[var(--ds-color-text-2)] line-clamp-3 break-words"
        v-html="excerptHtml"
      />
    </RouterLink>

    <!-- Image thumbnails -->
    <div
      v-if="post.media && post.media.length"
      class="grid gap-2"
      :class="post.media.length === 1 ? 'grid-cols-1 max-w-[420px]' : post.media.length === 2 ? 'grid-cols-2' : 'grid-cols-3'"
    >
      <button
        v-for="img in post.media.slice(0, 6)"
        :key="img.id"
        type="button"
        :disabled="!img.url"
        :aria-label="img.url ? '预览图片' : undefined"
        class="group/thumb relative aspect-[16/10] overflow-hidden rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] bg-[var(--ds-color-surface-soft)] p-0 transition-[border-color,transform] duration-150"
        :class="img.url ? 'cursor-zoom-in hover:border-[var(--ds-color-border-hover)] active:scale-[0.985]' : 'cursor-default'"
        @click="img.url && emit('previewImage', img.url)"
      >
        <img
          v-if="img.url"
          :src="img.url"
          alt="帖子附图"
          width="420"
          height="262"
          loading="lazy"
          decoding="async"
          referrerpolicy="no-referrer"
          class="w-full h-full object-cover transition-transform duration-300 ease-out group-hover/thumb:scale-[1.03]"
        />
        <span v-else class="text-[0.75rem] text-[var(--ds-color-text-3)] flex items-center justify-center h-full">
          {{ img.status === 'review' ? '审核中' : '详情查看' }}
        </span>
      </button>
    </div>

    <!-- Embedded Poll -->
    <div
      v-if="localPoll && localPoll.options?.length"
      class="p-3.5 rounded-[var(--ds-radius-md)] border border-[var(--ds-color-border)] flex flex-col gap-2"
      style="background: var(--ds-color-surface-soft)"
    >
      <div class="flex items-center justify-between text-[0.75rem] text-[var(--ds-color-text-3)] tabular-nums">
        <span class="inline-flex items-center gap-1 font-semibold text-[var(--ds-color-text-2)]">
          <IconSvg name="poll" :size="14" />
          {{ localPoll.question || localPoll.title || '投票' }}
        </span>
        <span>{{ pollTotalVotes }} 票</span>
      </div>
      <div class="flex flex-col gap-1.5">
        <button
          v-for="(opt, idx) in localPoll.options"
          :key="idx"
          type="button"
          class="relative w-full min-h-[36px] px-3 py-1.5 rounded-[var(--ds-radius-sm)] border text-left flex items-center justify-between gap-2 overflow-hidden cursor-pointer disabled:cursor-default transition-[border-color,transform] duration-150 enabled:hover:border-[var(--ds-color-border-hover)] enabled:active:scale-[0.99]"
          :style="{
            background: 'var(--ds-color-surface)',
            borderColor: myPollVote === idx ? 'var(--ds-color-brand)' : 'var(--ds-color-border)',
          }"
          :disabled="votingIdx !== null || hasPollResult"
          @click="onVote(idx)"
        >
          <span
            class="absolute inset-0 origin-left pointer-events-none transition-transform duration-300 ease-[var(--ds-ease)]"
            :style="{
              transform: `scaleX(${hasPollResult ? optionPct(Number(opt.votes ?? opt.count ?? 0)) / 100 : 0})`,
              background: myPollVote === idx ? 'var(--ds-color-brand-soft)' : 'var(--ds-color-surface-sink)',
            }"
          />
          <span class="relative z-10 text-[0.8125rem] text-[var(--ds-color-text)] break-words">
            {{ opt.text || opt.label }}
          </span>
          <Transition name="ds-fade">
            <span
              v-if="hasPollResult"
              class="relative z-10 text-[0.75rem] font-semibold tabular-nums shrink-0"
              :style="{ color: myPollVote === idx ? 'var(--ds-color-brand-text)' : 'var(--ds-color-text-3)' }"
            >
              {{ optionPct(Number(opt.votes ?? opt.count ?? 0)) }}%
            </span>
          </Transition>
        </button>
      </div>
    </div>

    <!-- Action Bar -->
    <div class="flex items-center justify-between pt-2 border-t border-[var(--ds-color-border)] gap-1">
      <div class="flex items-center gap-1">
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm tabular-nums"
          :aria-busy="liking"
          :aria-pressed="localLiked"
          :aria-label="localLiked ? '取消点赞' : '点赞'"
          :style="localLiked ? { color: 'var(--ds-color-danger)' } : undefined"
          @click="onLike"
        >
          <span
            class="inline-flex"
            :class="{ 'ds-anim-pop': likePop }"
            @animationend="likePop = false"
          >
            <Transition name="ds-icon-swap" mode="out-in">
              <IconSvg :key="localLiked ? 'liked' : 'unliked'" :name="localLiked ? 'heart-filled' : 'heart'" :size="16" />
            </Transition>
          </span>
          <span>{{ localLikeCount }}</span>
        </button>
        <RouterLink
          :to="`/post/${post.id}#comments`"
          aria-label="评论"
          class="ds-btn ds-btn--ghost ds-btn--sm tabular-nums no-underline hover:no-underline"
        >
          <IconSvg name="comment" :size="16" />
          <span>{{ post.commentCount ?? 0 }}</span>
        </RouterLink>
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          :aria-busy="bookmarking"
          :aria-pressed="localBookmarked"
          :style="localBookmarked ? { color: 'var(--ds-color-brand-text)' } : undefined"
          :aria-label="localBookmarked ? '取消收藏' : '收藏'"
          @click="onBookmark"
        >
          <span
            class="inline-flex"
            :class="{ 'ds-anim-pop': bookmarkPop }"
            @animationend="bookmarkPop = false"
          >
            <Transition name="ds-icon-swap" mode="out-in">
              <IconSvg :key="localBookmarked ? 'saved' : 'unsaved'" :name="localBookmarked ? 'bookmark-filled' : 'bookmark'" :size="16" />
            </Transition>
          </span>
          <span class="hidden sm:inline">{{ localBookmarked ? '已收藏' : '收藏' }}</span>
        </button>
      </div>

      <button
        type="button"
        class="ds-btn ds-btn--ghost ds-btn--sm"
        aria-label="举报"
        title="举报不当内容"
        @click="emit('report', post.id)"
      >
        <IconSvg name="flag" :size="15" />
        <span class="hidden sm:inline">举报</span>
      </button>
    </div>
  </article>
</template>
