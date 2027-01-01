import { shallowRef, watch, watchEffect } from 'vue';
import type { Router } from 'vue-router';
import type { SiteConfig } from '@shared/constants';
import { isPluginEnabled, type PluginFlags } from '@shared/plugins';
import { pageMetadata } from '@shared/seo';
import type { PostItem } from '@web/api/client';
import { useSiteStore } from '@web/stores/site';

// undefined: awaiting the detail request; null: unavailable or not public.
const detail = shallowRef<PostItem | null>();
const customPage = shallowRef<{ slug: string; title: string; summary?: string } | null>();

export function setPostMetadata(post: PostItem | null) {
  detail.value = post?.publiclyVisible ? post : null;
}

export function setCustomPageMetadata(
  page: { slug: string; title: string; summary?: string | null } | null
) {
  customPage.value = page
    ? { slug: page.slug, title: page.title, ...(page.summary ? { summary: page.summary } : {}) }
    : null;
}

export function installPageMetadata(router: Router) {
  const site = useSiteStore();
  const origin = document.querySelector<HTMLMetaElement>('meta[name="site-origin"]')?.content || location.origin;
  const initialPath = location.pathname;
  let initial = true;
  watch(() => router.currentRoute.value.path, path => {
    if (path !== initialPath) initial = false;
    detail.value = undefined;
    customPage.value = undefined;
  }, { flush: 'sync' });

  watchEffect(() => {
    const route = router.currentRoute.value;
    if (!route.matched.length) return;
    const post = detail.value;
    const page = customPage.value;
    // Preserve the server's original metadata while the SPA is starting up.
    if (
      initial &&
      (!site.bootstrapped ||
        (route.name === 'post-detail' && post === undefined) ||
        (route.name === 'custom-page' && page === undefined))
    ) {
      return;
    }
    const url = new URL(origin);
    url.pathname = route.path;
    if ('q' in route.query) url.searchParams.set('q', '');
    const slug = typeof route.query.block === 'string' ? route.query.block : '';
    if ('block' in route.query) url.searchParams.set('block', slug);
    const board = slug && site.blocks.find(b => b.slug === slug && b.isPrivate === false);
    const visible = post?.visibility === 'public' && post.status === 'published';
    const config: SiteConfig & { plugins?: Partial<PluginFlags> } = site.config;
    const path = route.path.replace(/\/+$/, '') || '/';
    const disabledPluginRoute =
      (path === '/game' && !isPluginEnabled(config, 'game')) ||
      ((path === '/toys' || path.startsWith('/toys/')) && !isPluginEnabled(config, 'toys')) ||
      (path === '/chat' && !isPluginEnabled(config, 'chat'));
    const tagSlug = typeof route.params.slug === 'string' && path.startsWith('/tags/') ? route.params.slug : '';
    const pageSlug = typeof route.params.slug === 'string' && path.startsWith('/page/') ? route.params.slug : '';
    const matchedCustomPage =
      pageSlug && page && page.slug.toLowerCase() === pageSlug.toLowerCase()
        ? { slug: pageSlug, title: page.title, ...(page.summary ? { summary: page.summary } : {}) }
        : null;
    const fallbackTitle = disabledPluginRoute ? '' : (matchedCustomPage?.title || route.meta.title);
    const meta = pageMetadata(
      config,
      url,
      visible ? post : undefined,
      fallbackTitle,
      board ? { ...board, isPrivate: false } : undefined,
      tagSlug
        ? { tag: { slug: tagSlug, name: tagSlug } }
        : matchedCustomPage
          ? { customPage: matchedCustomPage }
          : undefined,
    );
    document.title = meta.title;
    document.head.querySelectorAll('[data-seo]').forEach(tag => tag.remove());
    document.head.insertAdjacentHTML('beforeend', meta.tags);
  });
}
