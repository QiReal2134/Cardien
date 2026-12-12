import { ref, watch } from 'vue';

// The footer mounts with the rows, never while the previous skeleton is leaving.
export function usePageEnd(load: () => void) {
  const loadSentinel = ref<HTMLElement | null>(null);
  const moreError = ref('');
  watch(loadSentinel, (el, _, cleanup) => {
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (el === loadSentinel.value && !moreError.value && entries.some(e => e.isIntersecting)) load();
    }, { rootMargin: '240px' });
    observer.observe(el);
    cleanup(() => observer.disconnect());
  }, { flush: 'post' });
  return { loadSentinel, moreError };
}
