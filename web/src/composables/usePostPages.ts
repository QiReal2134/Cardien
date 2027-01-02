import { shallowRef } from 'vue';
import type { PostItem } from '@web/api/client';

// Profile and tag rows are read-only. Keep the first page intact, including duplicates.
export function usePostPages() {
  const items = shallowRef<PostItem[]>([]);
  let ids: Set<string> | undefined;

  function setPage(page: PostItem[], reset = true) {
    if (reset) {
      ids = undefined;
      items.value = page;
      return page.length;
    }
    const seen = ids ??= new Set(items.value.map(post => post.id));
    const added = page.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (added.length) items.value = items.value.concat(added);
    return added.length;
  }
  return { items, setPage };
}
