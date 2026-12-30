import { computed, inject, type InjectionKey, type Ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { useSiteStore } from '@web/stores/site';

export const searchFocusKey: InjectionKey<{
  pending: Ref<string>;
  focusControl: () => void;
}> = Symbol('searchFocus');

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

// The rail, mobile filters, post bylines and search field share the same URL rules.
export function usePostNavigation() {
  const route = useRoute();
  const router = useRouter();
  const site = useSiteStore();
  const searchFocus = inject(searchFocusKey, null);
  const isList = computed(() => route.path === '/' || route.path === '/articles');
  const blog = computed(() => site.config.siteMode === 'blog');
  const activeBlock = computed(() => !blog.value && isList.value ? text(route.query.block) : '');
  const searchQuery = computed(() => isList.value ? text(route.query.q) : '');
  const recommendEnabled = computed(() => !blog.value && isPluginEnabled(site.config, 'recommend'));
  const sortBy = computed(() => {
    const hot = route.query.sort === 'hot' || (route.path === '/' && route.query.sort !== 'latest');
    return isList.value && recommendEnabled.value && hot ? 'hot' : 'latest';
  });

  function articles(block = '', q = searchQuery.value) {
    if (blog.value) return { path: '/', query: q ? { q } : {} };
    return {
      path: '/articles',
      query: {
        ...(sortBy.value === 'hot' ? { sort: 'hot' } : {}),
        ...(block ? { block } : {}),
        ...(q ? { q } : {}),
      },
    };
  }

  function selectBlock(slug: string) {
    void router.push(articles(slug));
  }

  async function clearSearch() {
    if (!searchQuery.value) return;
    const query = { ...route.query };
    delete query.q;
    const failure = await router.replace({ path: route.path, query, hash: route.hash });
    if (!failure) searchFocus?.focusControl();
  }

  return { activeBlock, searchQuery, recommendEnabled, sortBy, articles, selectBlock, clearSearch };
}
