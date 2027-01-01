import { expect, it, vi } from 'vitest';
import { apiRequest, clearApiCache } from '@web/api/client';

it('isolates each consumer of a shared GET, short cache hit and 304', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ items: [{ liked: false }] }, { headers: { ETag: '"v1"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal('fetch', fetch);
  const get = (cacheTtlMs = 60_000) => apiRequest<{ items: { liked: boolean }[] }>('/api/post', { cacheTtlMs });
  try {
    const [first, joined] = await Promise.all([get(), get()]);
    first.items[0].liked = true;
    expect(joined.items[0].liked).toBe(false);
    joined.items[0].liked = true;
    const cached = await get();
    expect(cached.items[0].liked).toBe(false);
    cached.items[0].liked = true;
    expect((await get(0)).items[0].liked).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
  } finally {
    vi.unstubAllGlobals();
    clearApiCache();
  }
});
