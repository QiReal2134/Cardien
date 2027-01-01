import { onMounted, onScopeDispose, ref, shallowRef, triggerRef } from 'vue';
import { ApiError } from '@web/api/client';

export function useBlogGroups<
  Page extends { nextCursor?: string | null; totalPosts?: number },
  Group extends { items: { id: string }[]; count?: number },
>(fetchPage: (cursor?: string) => Promise<Page>, readGroups: (page: Page) => Group[], keyOf: (group: Group) => string) {
  const groups = shallowRef<Group[]>([]);
  const index = new Map<string, { group: Group; ids?: Set<string> }>();
  const cursor = ref<string | null>(null);
  const totalPosts = ref(0);
  const loading = ref(true);
  const error = ref('');
  let disposed = false;

  async function load() {
    loading.value = true;
    error.value = '';
    try {
      const page = await fetchPage(cursor.value ?? undefined);
      if (disposed) return;
      totalPosts.value = page.totalPosts || 0;
      for (const group of readGroups(page)) {
        const key = keyOf(group);
        const prior = index.get(key);
        if (!prior) {
          index.set(key, { group });
          groups.value.push(group);
          continue;
        }
        // Only groups spanning multiple pages need an ID index. Match against
        // earlier batches only, preserving the order and duplicates in this batch.
        const ids = prior.ids ??= new Set(prior.group.items.map(item => item.id));
        const added = group.items.filter(item => !ids.has(item.id));
        prior.group.items.push(...added);
        for (const item of added) ids.add(item.id);
        if ('count' in group) prior.group.count = group.count;
      }
      triggerRef(groups);
      cursor.value = page.nextCursor ?? null;
    } catch (err) {
      if (!disposed) error.value = err instanceof ApiError ? err.message : '加载失败';
    } finally {
      loading.value = false;
    }
  }
  onMounted(load);
  onScopeDispose(() => { disposed = true; });
  return { groups, totalPosts, loading, error, cursor, load };
}
