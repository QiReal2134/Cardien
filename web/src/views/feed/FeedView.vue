<script setup lang="ts">
import { usePageEnd } from '@web/composables/usePageEnd';
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import PostListRow from '@web/components/PostListRow.vue';
import FeedTabs from '@web/components/FeedTabs.vue';
import BlogArticleIndex from '@web/components/BlogArticleIndex.vue';
import { PlayLinks } from '@web/installed';

import IconSvg from '@web/components/IconSvg.vue';

const ReportModal = defineAsyncComponent(() => import('@web/components/ReportModal.vue'));
const ImageLightbox = defineAsyncComponent(() => import('@web/components/ImageLightbox.vue'));
const UserProfileModal = defineAsyncComponent(() => import('@web/components/UserProfileModal.vue'));

const props = withDefaults(
  defineProps<{
    mode?: 'feed' | 'boards' | 'saved';
  }>(),
  { mode: 'feed' }
);

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const site = useSiteStore();
const blog = computed(() => props.mode === 'feed' && site.config.siteMode === 'blog');
const recommendEnabled = computed(() => !blog.value && site.bootstrapped && site.isPluginEnabled('recommend'));
const pollsEnabled = computed(() => site.isPluginEnabled('polls'));

const items = ref<PostItem[]>([]);
const nextCursor = ref<string | null>(null);
const nextOffset = ref<number | null>(null);
const hasMore = ref(false);
const loading = ref(false);
const loadingMore = ref(false);
const errorMsg = ref('');
const boardsLoading = ref(false);
const boardsError = ref('');

const reportTargetId = ref('');
const reportOpen = ref(false);
const reportMounted = ref(false);
const lightboxSrc = ref<string | null>(null);
const lightboxMounted = ref(false);
const profileUserId = ref<string | null>(null);
const profileMounted = ref(false);

function openUserProfile(uid: string | null | undefined, isAnonymous?: boolean) {
  if (!uid || isAnonymous) return;
  profileMounted.value = true;
  profileUserId.value = uid;
}
function openLightbox(url: string | null | undefined) {
  if (!url) return;
  lightboxMounted.value = true;
  lightboxSrc.value = url;
}

const activeBlock = computed(() =>
  typeof route.query.block === 'string' ? route.query.block.trim() : ''
);
const searchQuery = computed(() =>
  typeof route.query.q === 'string' ? route.query.q.trim() : ''
);
const homeSort = computed(() => recommendEnabled.value && route.query.sort !== 'latest' ? 'hot' : 'latest');
function clearSearch() {
  const query = { ...route.query };
  delete query.q;
  void router.replace({ path: route.path, query });
}

const visibleItems = computed(() => items.value);

const { loadSentinel, moreError } = usePageEnd(() => void loadFeed(false));
let loadSeq = 0;
const likeInFlight = new Set<string>();
const bookmarkInFlight = new Set<string>();

function appendUniquePosts(existing: PostItem[], incoming: PostItem[]): PostItem[] {
  const seen = new Set(existing.map((p) => p.id));
  const unique = incoming.filter((p) => !seen.has(p.id));
  return [...existing, ...unique];
}

function selectBlock(slug: string) {
  router.push({
    path: '/articles',
    query: {
      ...(props.mode === 'feed' && homeSort.value === 'hot' ? { sort: 'hot' } : {}),
      ...(slug ? { block: slug } : {}),
      ...(searchQuery.value ? { q: searchQuery.value } : {}),
    },
  });
}

const blockSlugByName = computed(() => {
  const map = new Map<string, string>();
  for (const b of site.blocks) {
    map.set(b.name, b.slug);
  }
  return map;
});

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
    site.notify(res.bookmarked ? '已收藏' : '已取消收藏', 'success', 1800);
  } catch (err) {
    post.bookmarked = prev;
    site.notify(err instanceof ApiError ? err.message : '操作失败', 'error');
  } finally {
    bookmarkInFlight.delete(post.id);
  }
}

async function loadBoards(force = false) {
  if (!force && site.blocks.length > 0 && Date.now() - site.lastBlocksFetchAt < 30_000) {
    return;
  }
  boardsLoading.value = true;
  boardsError.value = '';
  try {
    const res = await api.listBlocks();
    site.blocks = res.blocks || [];
    site.lastBlocksFetchAt = Date.now();
  } catch (err) {
    boardsError.value = err instanceof ApiError ? err.message : '加载板块失败';
  } finally {
    boardsLoading.value = false;
  }
}

async function loadFeed(reset = true) {
  if (props.mode === 'boards') {
    await loadBoards();
    return;
  }
  if (props.mode === 'saved' && !auth.isLoggedIn) {
    loadSeq += 1;
    items.value = [];
    hasMore.value = false;
    nextCursor.value = null;
    nextOffset.value = null;
    errorMsg.value = '';
    loading.value = false;
    loadingMore.value = false;
    return;
  }

  if (!reset && (loading.value || loadingMore.value || !hasMore.value)) return;
  moreError.value = '';
  const seq = ++loadSeq;

  if (reset) {
    loading.value = true;
    loadingMore.value = false;
    errorMsg.value = '';
    nextCursor.value = null;
    nextOffset.value = null;
  } else {
    loadingMore.value = true;
  }

  try {
    if (props.mode === 'feed' && searchQuery.value && !blog.value) {
      const res = await api.search({
        q: searchQuery.value,
        block: activeBlock.value || undefined,
        offset: reset ? 0 : (nextOffset.value ?? 0),
        limit: 30,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      items.value = reset ? fetched : appendUniquePosts(items.value, fetched);
      hasMore.value = res.hasMore && res.nextOffset !== null;
      nextCursor.value = null;
      nextOffset.value = res.nextOffset;
    } else if (props.mode === 'saved') {
      const res = await api.listPosts({
        saved: 1,
        limit: 30,
        offset: reset ? 0 : (nextOffset.value ?? items.value.length),
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextOffset.value = res.nextOffset ?? null;
      hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
    } else if (props.mode === 'feed' && homeSort.value === 'latest') {
      const res = await api.listPosts({
        ...(blog.value ? { ownerOnly: 1 as const, sort: 'latest' as const, q: searchQuery.value || undefined }
          : { block: activeBlock.value || undefined }),
        offset: reset ? 0 : (nextOffset.value ?? items.value.length),
        limit: site.config.perPage || 20,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || res.posts || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextCursor.value = null;
      nextOffset.value = res.nextOffset ?? null;
      hasMore.value = Boolean(res.hasMore && res.nextOffset !== null && fetched.length > 0 && added > 0);
    } else {
      const res = await api.getRecommend({
        block: activeBlock.value || undefined,
        cursor: reset ? undefined : nextCursor.value || undefined,
        limit: site.config.perPage || 20,
        includePinned: 0,
      });
      if (seq !== loadSeq) return;
      const fetched = res.items || [];
      const nextItems = reset ? fetched : appendUniquePosts(items.value, fetched);
      const added = reset ? nextItems.length : nextItems.length - items.value.length;
      items.value = nextItems;
      nextCursor.value = res.nextCursor ?? null;
      nextOffset.value = null;
      hasMore.value = Boolean(res.hasMore && res.nextCursor && added > 0);
    }
  } catch (err) {
    if (seq !== loadSeq) return;
    const message = err instanceof ApiError ? err.message : '加载失败';
    if (reset) errorMsg.value = message;
    else moreError.value = message;
  } finally {
    if (seq === loadSeq) {
      loading.value = false;
      loadingMore.value = false;
    }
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

watch(pollsEnabled, enabled => { if (enabled && props.mode !== 'boards') void loadFeed(true); });

let wasAuthInitialized = auth.initialized;

watch(
  () => [props.mode, activeBlock.value, searchQuery.value, homeSort.value, auth.isLoggedIn, blog.value] as const,
  (next, prev) => {
    const initializedBefore = wasAuthInitialized;
    wasAuthInitialized = auth.initialized;
    if (prev) {
      const onlyAuthChanged =
        next[0] === prev[0] &&
        next[1] === prev[1] &&
        next[2] === prev[2] &&
        next[3] === prev[3] &&
        next[4] !== prev[4] && next[5] === prev[5];
      if (onlyAuthChanged && !initializedBefore && next[0] !== 'saved') {
        return;
      }
    }
    loadFeed(true);
  },
  { immediate: true }
);

</script>

<template>
  <BlogArticleIndex v-if="blog" :site-name="site.config.siteName" :intro="site.config.siteIntro"
    :items="visibleItems" :can-write="auth.isLoggedIn && auth.user?.role === 'super_admin'"
    :loading="loading" :error="errorMsg" :more-error="moreError" :searching="Boolean(searchQuery)" :has-more="hasMore"
    :loading-more="loadingMore" @retry="loadFeed(true)" @more="loadFeed(false)" />
  <div v-else class="min-w-0">
    <!-- 板块与未登录的收藏页 -->
    <Transition name="ds-fade" mode="out-in">
      <div v-if="mode === 'boards'" key="mode-boards" class="ds-mobile-flat px-4 md:px-0">
        <div class="min-h-14 flex items-center justify-between gap-2 border-b border-[var(--ds-color-border)]">
          <h1 class="text-[1.125rem] font-semibold">板块</h1>
          <PlayLinks />
        </div>

        <Transition name="ds-fade" mode="out-in">
          <div v-if="boardsError" key="boards-error" class="p-8 text-center flex flex-col items-center gap-3">
            <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ boardsError }}</p>
            <button type="button" class="ds-btn ds-btn--sm" @click="loadBoards(true)">
              <IconSvg name="refresh" :size="14" /> 重试
            </button>
          </div>

          <div v-else-if="boardsLoading && !site.blocks.length" key="boards-loading" class="py-8 text-center text-sm text-[var(--ds-color-text-3)]">
            加载中…
          </div>

          <div v-else-if="!site.blocks.length" key="boards-empty" class="p-8 text-center text-[0.875rem] text-[var(--ds-color-text-3)]">
            暂无板块
          </div>

          <div v-else key="boards-list" class="grid md:grid-cols-2 gap-x-8">
            <RouterLink to="/articles" class="flex items-center justify-between py-4 md:col-span-2 border-b border-[var(--ds-color-border)] font-medium hover:text-[var(--ds-color-brand-text)]">
              全部帖子 <IconSvg name="chevron-right" :size="16" class="text-[var(--ds-color-muted)]" />
            </RouterLink>
            <button
              v-for="b in site.blocks"
              :key="b.id"
              type="button"
              class="group flex w-full items-center justify-between gap-4 py-4 text-left cursor-pointer border-b border-[var(--ds-color-border)] wrap-anywhere"
              @click="selectBlock(b.slug)"
            >
              <span class="min-w-0">
                <span class="flex items-center gap-2 flex-wrap">
                  <span class="font-semibold group-hover:text-[var(--ds-color-brand-text)]">{{ b.name }}</span>
                  <span v-if="b.isPrivate" class="ds-badge"><IconSvg name="lock" :size="12" /> 私密</span>
                  <span v-if="b.isAnonymous" class="ds-badge">匿名</span>
                </span>
                <span v-if="b.description" class="block mt-1 text-sm text-[var(--ds-color-text-3)] break-words">
                  {{ b.description }}
                </span>
              </span>
              <span class="shrink-0 text-sm text-[var(--ds-color-text-3)] tabular-nums">{{ b.postCount == null ? '' : b.postCount + ' 帖' }}</span>
            </button>
          </div>
        </Transition>
      </div>

      <!-- Mode: Saved (/saved) -->
      <div v-else-if="mode === 'saved' && !auth.isLoggedIn" key="mode-saved-guest" class="ds-mobile-flat p-8 text-center flex flex-col items-center gap-3">
        <p class="text-[0.875rem] text-[var(--ds-color-text-3)]">请先登录</p>
        <button type="button" class="ds-btn ds-btn--primary" @click="auth.openAuthModal('login')">登录</button>
      </div>
    </Transition>

    <Transition name="ds-fade">
      <div v-if="mode !== 'boards' && (mode === 'feed' || auth.isLoggedIn)" class="min-w-0">
        <h1 v-if="mode === 'feed'" class="sr-only">{{ site.config.siteName }}</h1>
        <section class="ds-mobile-flat min-w-0">
          <div class="feed-heading mx-4 md:mx-0 flex items-center justify-between gap-3">
            <FeedTabs v-if="mode === 'feed' && !searchQuery && recommendEnabled" :hot="homeSort === 'hot'" />
            <h2 v-else-if="mode === 'feed' && !searchQuery" class="font-semibold">最新</h2>
            <h2 v-else class="shrink-0 text-[1.125rem] font-semibold">
              {{ mode === 'saved' ? '收藏' : '搜索结果' }}
            </h2>
            <button v-if="searchQuery" type="button" class="flex min-w-0 items-center gap-2 min-h-11 text-sm" aria-label="清除搜索" @click="clearSearch">
              <span class="truncate">“{{ searchQuery }}”</span><IconSvg name="x" :size="16" />
            </button>
          </div>

          <!-- Error / Loading / Empty / List -->
          <Transition name="ds-fade" mode="out-in">
            <div v-if="errorMsg" key="error" class="p-8 text-center flex flex-col items-center gap-3">
              <p class="text-[0.875rem] text-[var(--ds-color-danger)]">{{ errorMsg }}</p>
              <button type="button" class="ds-btn ds-btn--sm" @click="loadFeed(true)">
                <IconSvg name="refresh" :size="14" /> 重试
              </button>
            </div>

            <div v-else-if="loading" key="loading" class="px-4 md:px-0 py-2">
              <div v-for="i in 4" :key="i" class="py-5 animate-pulse flex flex-col gap-2.5 border-b border-[var(--ds-color-border)] last:border-b-0">
                <div class="h-4.5 w-2/5 rounded" style="background: var(--ds-color-surface-sink)" />
                <div class="h-3.5 w-4/5 rounded" style="background: var(--ds-color-surface-soft)" />
                <div class="h-3 w-1/4 rounded" style="background: var(--ds-color-surface-soft)" />
              </div>
            </div>

            <div v-else-if="!visibleItems.length" key="empty" class="p-10 text-center flex flex-col items-center gap-3">
              <p class="text-[0.9375rem] text-[var(--ds-color-text-3)]">
                {{ searchQuery ? '未找到帖子' : mode === 'saved' ? '暂无收藏' : '暂无帖子' }}
              </p>
              <RouterLink v-if="!searchQuery" :to="mode === 'saved' ? '/articles' : '/compose'" class="ds-btn ds-btn--primary ds-btn--sm no-underline">
                {{ mode === 'saved' ? '浏览帖子' : '发帖' }}
              </RouterLink>
            </div>

            <div v-else key="list">
              <TransitionGroup name="ds-list" tag="div" class="relative">
                <PostListRow
                  v-for="post in visibleItems"
                  :key="post.id"
                  :post="post"
                  :show-poll="pollsEnabled"
                  :query="searchQuery"
                  @author="openUserProfile"
                  @preview="openLightbox"
                  @block="selectBlock(post.blockSlug || blockSlugByName.get(post.blockName || '') || '')"
                  @like="onLike(post)"
                  @bookmark="onBookmark(post)"
                  @report="openReport(post.id)"
                />
              </TransitionGroup>

              <!-- Footer -->
              <Transition name="ds-fade">
                <div
                  v-if="visibleItems.length"
                  ref="loadSentinel"
                  class="mx-4 md:mx-0 py-5 border-t border-[var(--ds-color-border)] flex justify-center"
                >
                  <span v-if="moreError" role="alert" class="self-center text-sm text-[var(--ds-color-danger)] mr-3">{{ moreError }}</span>
                  <Transition name="ds-fade" mode="out-in">
                    <button
                      v-if="hasMore"
                      key="footer-more"
                      type="button"
                      class="ds-btn ds-btn--sm"
                      :disabled="loadingMore"
                      @click="loadFeed(false)"
                    >
                      {{ loadingMore ? '加载中…' : moreError ? '重试' : '加载更多' }}
                    </button>
                    <span v-else key="footer-end" class="text-[0.8125rem] text-[var(--ds-color-muted)]">已显示全部</span>
                  </Transition>
                </div>
              </Transition>
            </div>
          </Transition>
        </section>
      </div>
    </Transition>

    <ReportModal
      v-if="reportMounted"
      :open="reportOpen"
      target-type="post"
      :target-id="reportTargetId"
      @close="reportOpen = false"
      @submitted="loadFeed(true)"
    />
    <ImageLightbox v-if="lightboxMounted" :src="lightboxSrc" @close="lightboxSrc = null" />
    <UserProfileModal
      v-if="profileMounted"
      :open="Boolean(profileUserId)"
      :user-id="profileUserId"
      @close="profileUserId = null"
    />
  </div>
</template>

<style scoped>
.feed-heading {
  min-height: 46px;
  border-bottom: 1px solid var(--ds-color-border);
}
.feed-heading [role="tab"] {
  min-height: 46px;
  font-size: var(--ds-text-md);
}
@media (min-width: 768px) {
  .feed-heading, .feed-heading [role="tab"] { min-height: 58px; }
  .feed-heading [role="tab"] { font-size: var(--ds-text-lg); }
}
[role="tab"][aria-selected="true"]::after {
  content: '';
  position: absolute;
  inset: auto 50% -1px;
  width: 1.35em;
  transform: translateX(-50%);
  height: 2px;
  border-radius: 2px 2px 0 0;
  background: currentColor;
}
</style>
