// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import FeedTabs from '@web/components/FeedTabs.vue';
import { useSiteStore } from '@web/stores/site';

let app: App;
afterEach(() => { app?.unmount(); document.body.replaceChildren(); vi.unstubAllGlobals(); });

async function mountTabs(path: string, feed = false) {
  const pinia = createPinia();
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:pathMatch(.*)*', component: { render: () => null } },
  ] });
  await router.push(path);
  app = createApp(() => h(FeedTabs, { saved: path.startsWith('/saved'), showSort: true, feed }));
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return { router, site: useSiteStore(pinia) };
}

it('keeps the board, sort and keyword while switching types and clearing only the type', async () => {
  const { router } = await mountTabs('/articles?block=study&sort=hot&q=晚霞');
  const tabs = [...document.querySelectorAll<HTMLAnchorElement>('.wall-kinds a')];
  expect(tabs.map(tab => tab.textContent)).toEqual(['全部', '说说', '长文']);
  for (const [index, postKind] of [[1, 'moment'], [2, 'article'], [0, undefined]] as const) {
    await router.push(tabs[index].getAttribute('href')!);
    expect(router.currentRoute.value.query).toEqual({ block: 'study', sort: 'hot', q: '晚霞', ...(postKind ? { postKind } : {}) });
    expect(tabs[index].ariaCurrent).toBe('page');
    expect(document.querySelectorAll('.wall-kinds [aria-current="page"]')).toHaveLength(1);
  }
});

it('collapses mobile feed boards on Escape and keeps the post type when choosing a board', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const { router, site } = await mountTabs('/?postKind=moment', true);
  site.blocks = [{ id: '1', slug: 'study', name: '学习' }];
  await nextTick();
  const toggle = document.querySelector<HTMLButtonElement>('.board-toggle')!;
  const boards = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect(toggle.ariaExpanded).toBe('false');
  expect(getComputedStyle(boards).display).toBe('none');
  toggle.click();
  await nextTick();
  expect(toggle.ariaExpanded).toBe('true');
  expect(getComputedStyle(boards).display).not.toBe('none');
  const study = boards.querySelector<HTMLButtonElement>('button[title="学习"]')!;
  study.focus();
  study.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await nextTick();
  expect(toggle.ariaExpanded).toBe('false');
  expect(getComputedStyle(boards).display).toBe('none');
  expect(document.activeElement).toBe(toggle);
  toggle.click();
  await nextTick();
  study.click();
  await vi.waitFor(() => expect(router.currentRoute.value.path).toBe('/articles'));
  expect(router.currentRoute.value.query).toEqual({ postKind: 'moment', block: 'study' });
});

it('keeps saved items separate from the public wall', async () => {
  await mountTabs('/saved?postKind=moment');
  expect(document.querySelector('.wall-kinds [aria-current="page"]')?.textContent).toBe('说说');
  expect(document.querySelector('.wall-kinds a')?.getAttribute('href')).toBe('/saved');
  expect(document.querySelector('.write-link, .board-strip')).toBeNull();
});
