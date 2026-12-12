import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@web/api/client';

describe('admin backup download', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports cumulative bytes and preserves the server filename and content', async () => {
    const bytes = new TextEncoder().encode('{"name":"站长"}');
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 10));
        controller.enqueue(bytes.slice(10));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', async () => new Response(body, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': 'attachment; filename="snapshot.json"',
      },
    }));
    const progress: number[] = [];
    const result = await api.adminDownloadBackup({ onProgress: (size) => progress.push(size) });
    expect(progress).toEqual([10, bytes.byteLength]);
    expect(result.filename).toBe('snapshot.json');
    expect(result.blob.type).toBe('application/json');
    expect(await result.blob.text()).toBe('{"name":"站长"}');
  });

  it('cancels an in-progress response instead of saving a partial file', async () => {
    const request = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([123])); },
      cancel,
    });
    vi.stubGlobal('fetch', async () => new Response(body));
    const result = api.adminDownloadBackup({
      signal: request.signal,
      onProgress: () => request.abort(),
    });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
