// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, type App } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import CommunityLayout from '@web/components/CommunityLayout.vue';
import PlayLinks from '@web/components/PlayLinks.vue';
import FeedTabs from '@web/components/FeedTabs.vue';

vi.mock('@web/stores/site', () => ({
  useSiteStore: () => ({
    blocks: [{ id: '1', name: '校园', slug: 'school' }, { id: '2', name: '社团', slug: 'club' }],
    config: { posterEnabled: true, posterSlides: [{ url: '/poster-default.png', link: '' }] },
  }),
}));
vi.mock('@web/components/CheckinHeroWidget.vue', () => ({ default: { template: '<div>打卡</div>' } }));

let app: App | undefined;
async function mount(path: string, wide = true) {
  vi.stubGlobal('matchMedia', () => ({ matches: wide, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['feed', 'boards', 'articles', 'saved', 'game', 'toys', 'toys/quiz', 'toys/transfer', 'toys/ama']
      .map(name => ({ name, path: name === 'feed' ? '/' : '/' + name, component: { render: () => null } })),
  });
  await router.push(path);
  app = createApp({ render: () => h(CommunityLayout, null, () =>
    router.currentRoute.value.name === 'boards'
      ? h(PlayLinks)
      : h(FeedTabs, { hot: router.currentRoute.value.name === 'feed' || router.currentRoute.value.query.sort === 'hot' })) });
  app.use(router);
  app.mount(document.body.appendChild(document.createElement('div')));
  return router;
}

afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('keeps the current query and marks just the selected board in the rail', async () => {
  const router = await mount('/articles?sort=hot&q=music&block=school');
  const nav = document.querySelector('nav[aria-label="校园板块"]')!;
  const current = () => Array.from(nav.querySelectorAll('[aria-current="page"]'), el => el.textContent?.trim());
  expect(current()).toEqual(['校园']);
  const club = Array.from(nav.querySelectorAll('a')).find(a => a.textContent?.trim() === '社团')!;
  await router.push(club.getAttribute('href')!);
  expect(router.currentRoute.value.query).toEqual({ sort: 'hot', q: 'music', block: 'club' });
  expect(current()).toEqual(['社团']);
  await router.push(nav.querySelector('a')!.getAttribute('href')!);
  expect(router.currentRoute.value.query).toEqual({ sort: 'hot', q: 'music' });
  expect(current()).toEqual(['全部帖子']);
});

it('avoids a second directory and keeps direct access to each toy on desktop', async () => {
  await mount('/boards');
  expect(document.querySelector('nav[aria-label="校园板块"]')).toBeNull();
  expect(Array.from(document.querySelectorAll('aside a'), a => a.getAttribute('href')))
    .toEqual(['/toys', '/game', '/toys/transfer', '/toys/quiz', '/toys/ama']);
});

it('keeps the desktop feed focused on reading and the board rail', async () => {
  const router = await mount('/');
  expect(document.querySelector('aside > :first-child img')?.getAttribute('src')).toBe('/poster-default.png');
  const active = () => Array.from(document.querySelectorAll('nav[aria-label="帖子排序"] [aria-current="page"]'), a => a.textContent);
  expect(active()).toEqual(['热门']);
  expect(document.querySelector('aside a[href="/articles"]')).toBeNull();
  expect(document.querySelector('aside a[href="/boards"]')).not.toBeNull();
  expect(document.querySelector('aside a[href="/game"]')).toBeNull();
  await router.push('/articles');
  expect(document.querySelector('.home-poster')).toBeNull();
  expect(active()).toEqual(['最新']);
  await router.push('/articles?sort=hot');
  expect(active()).toEqual(['热门']);
  await router.push('/?q=music');
  expect(document.querySelector('.home-poster')).toBeNull();
});

it('retains check-in on the mobile feed and puts play shortcuts on the directory', async () => {
  const router = await mount('/', false);
  expect(document.querySelector('aside .home-poster')).toBeNull();
  expect(document.querySelector('aside')?.textContent).toContain('打卡');
  expect(document.querySelector('aside nav')).toBeNull();
  expect(document.querySelector('nav[aria-label="游戏与玩具"]')).toBeNull();
  await router.push('/boards');
  expect(Array.from(document.querySelectorAll('nav[aria-label="游戏与玩具"] a'), a => a.getAttribute('href')))
    .toEqual(['/game', '/toys']);
  await router.push('/?q=music');
  expect(document.querySelector('aside')).toBeNull();
});
