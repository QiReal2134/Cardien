import { onUnmounted, ref, type Ref } from 'vue';

// Match Tailwind’s md variant, including browser default font overrides.
export const DESKTOP_QUERY = '(min-width: 48rem)';

/**
 * Reactive `window.matchMedia` wrapper.
 * Returns a ref that tracks whether the given media query currently matches.
 */
export function useMediaQuery(query: string): Ref<boolean> {
  const matches = ref(false);

  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return matches;
  }

  const mql = window.matchMedia(query);
  matches.value = mql.matches;

  const onChange = (e: MediaQueryListEvent) => {
    matches.value = e.matches;
  };

  mql.addEventListener('change', onChange);
  onUnmounted(() => mql.removeEventListener('change', onChange));

  return matches;
}
