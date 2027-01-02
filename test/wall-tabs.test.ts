// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import FeedTabs from '@web/components/FeedTabs.vue';
import { useSiteStore } from '@web/stores/site';

let app: App;
afterEach(() => { app?.unmount(); document.body.replaceChildren(); });

async function mountTabs(path: string) {
  const pinia = createPinia();
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/:pathMatch(.*)*', component: { render: () => null } },
  ] });
  await router.push(path);
  app = createApp(() => h(FeedTabs, { saved: path.startsWith('/saved'), showSort: true }));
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

it('keeps saved items separate from the public wall', async () => {
  await mountTabs('/saved?postKind=moment');
  expect(document.querySelector('.wall-kinds [aria-current="page"]')?.textContent).toBe('说说');
  expect(document.querySelector('.wall-kinds a')?.getAttribute('href')).toBe('/saved');
  expect(document.querySelector('.write-link, .board-strip')).toBeNull();
});
