import { computed } from 'vue';
import { useSiteStore } from '@web/stores/site';
import { sanitizeUrl } from '@web/utils/text';
import { useMediaQuery } from './useMediaQuery';

export function useHomePosters() {
  const site = useSiteStore();
  const desktop = useMediaQuery('(min-width: 1024px)');
  const posters = computed(() => {
    const { posterEnabled, posterSlides } = site.config;
    if (posterEnabled === false || !Array.isArray(posterSlides)) return [];
    return posterSlides.filter(slide => typeof slide?.url === 'string' && sanitizeUrl(slide.url, true));
  });
  return { desktop, posters };
}
