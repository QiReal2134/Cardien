// @vitest-environment jsdom
import { createApp, h, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { expect, it } from 'vitest';
import BlogArticleIndex from '@web/components/BlogArticleIndex.vue';

it('shows article links, excerpts and dates; only the author sees the write link, even on an empty blog', async () => {
  const canWrite = ref(false);
  const items = ref([{ id: '123', title: '山中来信', content: '**林间清晨**', createdAt: '2026-12-01T01:00:00Z' }]);
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:path(.*)', component: {} }] });
  await router.push('/');
  const root = document.createElement('div');
  const app = createApp(() => h(BlogArticleIndex, { canWrite: canWrite.value, items: items.value,
    siteName: '河岸手记', intro: '山水之间', loading: false, error: '', searching: false, hasMore: false, loadingMore: false }));
  app.use(router).mount(root);
  try {
    expect(root.querySelector('h1')?.textContent).toBe('河岸手记');
    expect(root.querySelector('article a')?.getAttribute('href')).toBe('/post/123');
    expect(root.querySelector('article p')?.textContent).toBe('林间清晨');
    expect(root.querySelector('time')?.getAttribute('datetime')).toBe(items.value[0].createdAt);
    expect(root.querySelector('a[href="/compose"]')).toBeNull();
    canWrite.value = true; items.value = []; await nextTick();
    expect(root.textContent).toContain('暂无文章');
    expect(root.querySelector('a[href="/compose"]')?.textContent).toBe('写文章');
  } finally { app.unmount(); }
});

it('keeps previously loaded articles when the next page fails and retries only that page', async () => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/:path(.*)', component: {} }] });
  await router.push('/');
  const root = document.createElement('div');
  let more = 0;
  const app = createApp(() => h(BlogArticleIndex, {
    siteName: '河岸手记', intro: '', canWrite: false, searching: false,
    items: [{ id: '123', title: '第一篇', content: '正文', createdAt: '2026-12-01T01:00:00Z' }],
    loading: false, error: '', moreError: '下一页加载失败', hasMore: true, loadingMore: false, onMore: () => more++,
  }));
  app.use(router).mount(root);
  try {
    expect(root.querySelector('article')?.textContent).toContain('第一篇');
    expect(root.querySelector('[role=alert]')?.textContent).toContain('下一页加载失败');
    root.querySelector<HTMLButtonElement>('[role=alert] button')!.click();
    expect(more).toBe(1);
  } finally { app.unmount(); }
});
