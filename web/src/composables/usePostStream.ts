import { computed, onScopeDispose, ref, watch } from 'vue';
import type { PostKind } from '@shared/post-kind';
import { api, ApiError, type PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { usePageEnd } from './usePageEnd';

export interface StreamFilter {
  mode: 'feed' | 'articles' | 'saved';
  postKind?: PostKind;
  sort: 'latest' | 'hot';
  block: string;
  query: string;
}

interface Page {
  items: PostItem[];
  cursor?: string | null;
  offset?: number | null;
  total?: number;
}

async function fetchPage(filter: StreamFilter, limit: number, cursor: string | null, offset: number): Promise<Page> {
  const { mode, query, sort, postKind } = filter;
  const block = filter.block || undefined;
  if (mode !== 'saved' && query) {
    const res = await api.search({ q: query, sort, block, postKind, offset, limit: 30 });
    return { items: res.items || res.posts || [], total: res.total, offset: res.hasMore ? res.nextOffset : null };
  }
  const hot = mode !== 'saved' && sort === 'hot';
  if (hot && !offset) {
    const res = await api.getRecommend({ block, postKind, cursor: cursor || undefined, limit, includePinned: 0 });
    // Older recommendation plugins omit the type. Fall back to the core ranked list
    // for mixed and filtered pages, including subsequent pages (identified by their offset).
    if (!res.items?.some(item => !item.postKind)) {
      return { items: res.items || [], cursor: res.hasMore ? res.nextCursor : null };
    }
  }
  const res = await api.listPosts(mode === 'saved'
    ? { saved: 1, postKind, offset, limit: 30 }
    : { block, postKind, sort: hot ? 'likes' : 'latest', offset, limit });
  return { items: res.items || res.posts || [], offset: res.hasMore ? res.nextOffset : null };
}

export function usePostStream(filter: Readonly<StreamFilter>) {
  const site = useSiteStore();
  const auth = useAuthStore();
  const items = ref<PostItem[]>([]);
  const seen = new Set<string>();
  const total = ref<number>();
  const loading = ref(false);
  const loadingMore = ref(false);
  const hasMore = ref(false);
  const error = ref('');
  const { loadSentinel, moreError } = usePageEnd(loadMore);
  const waiting = computed(() => !site.bootstrapped && site.loading);
  const busy = computed(() => waiting.value || loading.value || loadingMore.value);
  let cursor: string | null = null;
  let offset = 0;
  let generation = 0;

  function loadMore() {
    if (busy.value || !hasMore.value) return;
    void load(false);
  }

  async function load(reset = true) {
    const seq = ++generation;
    moreError.value = '';
    if (reset) {
      loading.value = true;
      loadingMore.value = false;
      hasMore.value = false;
      error.value = '';
      total.value = undefined;
      cursor = null;
      offset = 0;
    } else {
      loadingMore.value = true;
    }
    try {
      const page = await fetchPage(filter, site.config.perPage || 20, cursor, offset);
      if (seq !== generation) return;
      if (reset) seen.clear();
      const added = page.items.filter(post => {
        if (seen.has(post.id)) return false;
        seen.add(post.id);
        return true;
      });
      if (reset) items.value = added;
      else items.value.push(...added);
      if (page.total != null) total.value = page.total;
      hasMore.value = added.length > 0 && Boolean(
        (page.cursor && page.cursor !== cursor) || (page.offset != null && page.offset > offset)
      );
      cursor = page.cursor ?? null;
      offset = page.offset ?? 0;
    } catch (err) {
      if (seq !== generation) return;
      const message = err instanceof ApiError ? err.message : '加载失败';
      if (reset) error.value = message;
      else moreError.value = message;
    } finally {
      if (seq === generation) {
        loading.value = false;
        loadingMore.value = false;
      }
    }
  }

  function removeSaved(post: PostItem) {
    if (filter.mode !== 'saved' || !items.value.includes(post)) return;
    seen.delete(post.id);
    items.value = items.value.filter(item => item.id !== post.id);
    // Bookmark order is offset-based. Removing a row shifts every later page.
    offset = Math.max(0, offset - 1);
    if (loadingMore.value) {
      ++generation;
      loadingMore.value = false;
      loadMore();
    } else if (!items.value.length && hasMore.value) {
      void load();
    }
  }

  watch([
    () => filter.mode, () => filter.postKind, () => filter.block, () => filter.query, () => filter.sort,
    () => auth.isLoggedIn ? auth.currentUid : null, () => site.isPluginEnabled('polls'), waiting,
  ], () => {
    if (waiting.value || (filter.mode === 'saved' && !auth.isLoggedIn)) {
      ++generation;
      seen.clear();
      items.value = [];
      loading.value = false;
      loadingMore.value = false;
      hasMore.value = false;
      error.value = '';
      moreError.value = '';
      total.value = undefined;
      return;
    }
    void load();
  }, { immediate: true });
  onScopeDispose(() => { ++generation; });

  return { items, total, loading, loadingMore, waiting, busy, hasMore, error, moreError,
    loadSentinel, load, loadMore, removeSaved };
}
