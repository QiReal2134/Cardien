<script setup lang="ts">
import { computed, defineAsyncComponent, inject, ref, watchPostEffect } from 'vue';
import { RouterLink } from 'vue-router';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { useHomePosters } from '@web/composables/useHomePosters';
import { useReadingPosition } from '@web/composables/useReadingPosition';
import { searchFocusKey } from '@web/composables/usePostNavigation';
import { usePostStream, type StreamFilter } from '@web/composables/usePostStream';
import PostListRow from './PostListRow.vue';
import CampusTopics from './CampusTopics.vue';
import PosterCarousel from './PosterCarousel.vue';
import BlogArticleIndex from './BlogArticleIndex.vue';
import IconSvg from './IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const props = defineProps<StreamFilter>();
const emit = defineEmits<{ block: [slug: string]; clear: [] }>();
const auth = useAuthStore();
const site = useSiteStore();
const { items, total, loading, loadingMore, waiting, busy, hasMore, error, moreError,
  loadSentinel, load, loadMore, removeSaved } = usePostStream(props);
const listEl = useReadingPosition({
  count: computed(() => items.value.length), busy, hasMore, moreError, loadMore,
});
const stream = ref<HTMLElement | null>(null);
const searchFocus = inject(searchFocusKey, null);

function focusResults() {
  const root = props.mode === 'blog' ? listEl.value : stream.value;
  const heading = root?.querySelector<HTMLElement>('[data-search-heading]');
  if (!heading) return;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView?.({ block: 'nearest' });
}

// Consume explicit submissions only. Back navigation restores the original post link.
watchPostEffect(() => {
  if (props.query && searchFocus?.pending.value === props.query) {
    searchFocus.pending.value = '';
    focusResults();
  }
});

function retry() {
  void load();
  if (props.query) focusResults();
}

const searchStatus = computed(() => {
  if (!props.query || error.value) return '';
  if (waiting.value || loading.value) return '搜索中…';
  return total.value == null ? '' : `搜索结果 ${total.value} 条`;
});
const likeInFlight = new Set<string>();
const bookmarkInFlight = new Set<string>();
const pollsEnabled = computed(() => site.isPluginEnabled('polls'));
const blockSlugs = computed(() => new Map(site.blocks.map(b => [b.name, b.slug])));

const { desktop, posters } = useHomePosters();
const inlinePoster = computed(() =>
  props.mode === 'feed' && !props.query && !desktop.value && posters.value.length > 0
);
// Keep pagination, saved reading positions and post actions based only on actual posts.
const rows = computed(() => {
  const posts = items.value;
  return inlinePoster.value ? [...posts.slice(0, 2), 'poster' as const, ...posts.slice(2)] : posts;
});

const reportTargetId = ref('');
const reportOpen = ref(false);
const reportMounted = ref(false);
const lightboxSrc = ref<string | null>(null);
const lightboxImages = ref<string[]>([]);
const lightboxMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined, isAnonymous?: boolean) {
  if (!uid || isAnonymous) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}
function openLightbox(url: string, images: string[] = []) {
  lightboxMounted.value = true;
  lightboxImages.value = images;
  lightboxSrc.value = url;
}

async function onLike(post: PostItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (likeInFlight.has(post.id)) return;
  likeInFlight.add(post.id);
  const prevLiked = Boolean(post.liked);
  const prevCount = Number(post.likeCount ?? 0);
  post.liked = !prevLiked;
  post.likeCount = Math.max(0, prevCount + (post.liked ? 1 : -1));
  try {
    const res = await api.toggleLike(post.id);
    post.liked = res.liked;
    post.likeCount = res.likeCount;
  } catch (err) {
    post.liked = prevLiked;
    post.likeCount = prevCount;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    likeInFlight.delete(post.id);
  }
}

async function onBookmark(post: PostItem) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  if (bookmarkInFlight.has(post.id)) return;
  bookmarkInFlight.add(post.id);
  const prev = Boolean(post.bookmarked);
  post.bookmarked = !prev;
  try {
    const res = await api.toggleBookmark(post.id);
    post.bookmarked = res.bookmarked;
    if (!res.bookmarked) removeSaved(post);
    site.notify(res.bookmarked ? '已收藏' : '已取消收藏', 'success', 1800);
  } catch (err) {
    post.bookmarked = prev;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    bookmarkInFlight.delete(post.id);
  }
}

function openReport(postId: string) {
  if (!auth.isLoggedIn) {
    auth.openAuthModal('login');
    return;
  }
  reportTargetId.value = postId;
  reportMounted.value = true;
  reportOpen.value = true;
}
</script>

<template>
  <div v-if="mode === 'blog'" ref="listEl">
    <BlogArticleIndex :site-name="site.config.siteName" :intro="site.config.siteIntro"
      :items="items" :can-write="auth.isLoggedIn && auth.user?.role === 'super_admin'"
      :loading="waiting || loading" :error="error" :more-error="moreError" :searching="Boolean(query)"
      :query="query" :has-more="hasMore" :loading-more="loadingMore"
      @retry="retry" @more="loadMore" @clear="emit('clear')" />
  </div>
  <section v-else ref="stream" class="ds-mobile-flat post-stream min-w-0">
    <slot :total="total" />
    <CampusTopics v-if="mode === 'feed' && !query && !block" :posts="waiting || loading || error ? [] : items" />
    <p role="status" aria-atomic="true" class="sr-only">{{ searchStatus }}</p>
    <Transition name="ds-fade" mode="out-in">
      <div v-if="error" key="error" class="stream-state" role="alert">
        <IconSvg name="alert" :size="24" class="text-[var(--ds-color-danger)]" />
        <p>{{ error }}</p>
        <button type="button" class="ds-btn ds-btn--sm" @click="retry">
          <IconSvg name="refresh" :size="14" /> 重试
        </button>
      </div>
      <div v-else-if="waiting || loading" key="loading" :role="query ? undefined : 'status'" class="px-4 md:px-6">
        <span v-if="!query" class="sr-only">加载中…</span>
        <div v-for="i in 4" :key="i" aria-hidden="true" class="stream-skeleton animate-pulse">
          <span class="w-2/5" /><span class="w-4/5" /><span class="w-1/4" />
        </div>
      </div>
      <div v-else-if="!items.length" key="empty" class="stream-state" :role="query ? undefined : 'status'">
        <PosterCarousel v-if="inlinePoster" :slides="posters" />
        <IconSvg :name="query ? 'search' : mode === 'saved' ? 'bookmark' : 'article'" :size="26" />
        <p>{{ query ? '未找到帖子' : mode === 'saved' ? '暂无收藏' : '暂无帖子' }}</p>
        <RouterLink v-if="mode === 'saved'" :to="site.config.siteMode === 'blog' ? '/' : '/articles'" class="ds-btn ds-btn--primary ds-btn--sm">
          浏览帖子
        </RouterLink>
        <RouterLink v-else-if="!query && (!block || site.blocks.some(b => b.slug === block && b.canPost !== false))"
          :to="block ? { path: '/compose', query: { block } } : '/compose'" class="ds-btn ds-btn--primary ds-btn--sm">
          发帖
        </RouterLink>
      </div>
      <div v-else ref="listEl" key="list">
        <TransitionGroup name="ds-list" tag="div" class="relative">
          <template v-for="post in rows" :key="post === 'poster' ? 'home-poster' : post.id">
            <PosterCarousel v-if="post === 'poster'" :slides="posters" class="px-4 py-3 md:px-6" />
            <PostListRow
              v-else :post="post" :show-poll="pollsEnabled" :query="query"
              @author="openUserProfile" @preview="openLightbox"
              @block="emit('block', post.blockSlug || blockSlugs.get(post.blockName || '') || '')"
              @like="onLike(post)" @bookmark="onBookmark(post)" @report="openReport(post.id)"
            />
          </template>
        </TransitionGroup>
        <div ref="loadSentinel" class="stream-footer">
          <span v-if="moreError" role="alert" class="text-[var(--ds-color-danger)]">{{ moreError }}</span>
          <button v-if="hasMore" type="button" class="ds-btn ds-btn--soft ds-btn--sm" :disabled="loadingMore" @click="loadMore">
            {{ loadingMore ? '加载中…' : moreError ? '重试' : '加载更多' }}
          </button>
          <span v-else>已显示全部</span>
        </div>
      </div>
    </Transition>
    <ReportModal v-if="reportMounted" :open="reportOpen" target-type="post" :target-id="reportTargetId"
      @close="reportOpen = false" @submitted="load()" />
    <ImageLightbox v-if="lightboxMounted" :src="lightboxSrc" :images="lightboxImages" @close="lightboxSrc = null" />
    <UserProfileModal v-if="profileMounted" :open="Boolean(profileUserId)" :user-id="profileUserId"
      @close="profileUserId = null" />
  </section>
</template>

<style scoped>
.stream-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: clamp(48px, 8vw, 88px) 16px;
  text-align: center;
  color: var(--ds-color-text-3);
  overflow-wrap: anywhere;
}
.stream-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
  min-height: 64px;
  padding-block: 12px;
  margin-inline: var(--stream-gutter);
  border-top: 1px solid var(--ds-color-border);
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.stream-skeleton {
  padding-block: 24px;
  display: grid;
  gap: 16px;
  border-bottom: 1px solid var(--ds-color-border);
}
.stream-skeleton span { height: 14px; border-radius: 4px; background: var(--ds-color-surface-soft); }
.stream-skeleton span:first-child { height: 20px; background: var(--ds-color-surface-sink); }
</style>
