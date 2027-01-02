import { computed, inject, type InjectionKey, type Ref } from 'vue';
import { useRoute, useRouter, type LocationQuery } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { useSiteStore } from '@web/stores/site';

export const searchFocusKey: InjectionKey<{
  pending: Ref<string>;
  focusControl: () => void;
}> = Symbol('searchFocus');

function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

// Remounting the editor and checking for unsaved work must use the same key.
export function composeRouteKey(query: LocationQuery) {
  const edit = text(query.edit);
  return edit ? 'edit:' + edit : 'compose:' + JSON.stringify([query.topic, text(query.block), text(query.postKind)]);
}

// The rail, mobile filters, post bylines and search field share the same URL rules.
export function usePostNavigation() {
  const route = useRoute();
  const router = useRouter();
  const site = useSiteStore();
  const searchFocus = inject(searchFocusKey, null);
  const isList = computed(() => route.path === '/' || route.path === '/articles');
  const postKind = computed(() => {
    const kind = route.query.postKind;
    if ((isList.value || route.path === '/saved') && (kind === 'moment' || kind === 'article')) return kind;
    return undefined;
  });
  const activeBlock = computed(() => isList.value ? text(route.query.block) : '');
  const searchQuery = computed(() => isList.value ? text(route.query.q) : '');
  const recommendEnabled = computed(() => isPluginEnabled(site.config, 'recommend'));
  const sortBy = computed(() =>
    isList.value && recommendEnabled.value && route.query.sort === 'hot' ? 'hot' : 'latest'
  );

  function articles(block = '', q = searchQuery.value) {
    return {
      path: '/articles',
      query: {
        ...(sortBy.value === 'hot' ? { sort: 'hot' } : {}),
        ...(postKind.value ? { postKind: postKind.value } : {}),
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

  return { activeBlock, postKind, searchQuery, recommendEnabled, sortBy, articles, selectBlock, clearSearch };
}
