// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, nextTick, type App } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { api, uploadFileToPresignedUrl, uploadMultipartFile } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { computeAttachmentSha256 } from '@web/utils/attachment-hash';
import Compose from '@web/views/compose/ComposeView.vue';

const MB = 1024 ** 2;
let app: App | undefined;

async function mount() {
  setActivePinia(createPinia());
  const auth = useAuthStore();
  auth.applySessionUser({ id: 'author', name: '作者', permissions: '31', role: 'user', exp: 0, level: 1 });
  const site = useSiteStore();
  site.bootstrapped = true;
  site.blocks = [{ id: 'general', name: '综合', slug: 'general' }];
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/compose', component: Compose }],
  });
  await router.push('/compose');
  app = createApp(RouterView);
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return { auth, site };
}

function choose(...files: File[]) {
  const input = document.querySelector<HTMLInputElement>('input[type=file][accept*="application/pdf"]')!;
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change'));
}

afterEach(() => {
  app?.unmount();
  app = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

it('updates the attachment limit when the user changes level or becomes site owner', async () => {
  const { auth } = await mount();
  const limit = document.querySelector('#compose-attachment-limit')!;
  expect(limit.textContent).toContain('50 MB');
  auth.applySessionUser({ ...auth.user!, level: 6 });
  await nextTick();
  expect(limit.textContent).toContain('400 MB');
  auth.applySessionUser({ ...auth.user!, role: 'super_admin', level: 1 });
  await nextTick();
  expect(limit.textContent).toContain('1 GB');
});

it.each([
  ['user', 6, 400, '400 MB'],
  ['super_admin', 1, 1024, '1 GB'],
] as const)('rejects one byte over the %s limit before hashing', async (role, level, limit, label) => {
  const { auth, site } = await mount();
  auth.applySessionUser({ ...auth.user!, role, level });
  const file = new File(['x'], 'large.mp4', { type: 'video/mp4' });
  Object.defineProperty(file, 'size', { value: limit * MB + 1 });
  const slice = vi.spyOn(file, 'slice');
  choose(file);
  expect(site.toasts.at(-1)?.message).toBe(`单文件不能超过 ${label}`);
  expect(slice).not.toHaveBeenCalled();
});

it('skips oversize files before reading and keeps valid files from the same selection', async () => {
  const { site } = await mount();
  const presign = vi.spyOn(api, 'presignUpload').mockResolvedValue({
    deduplicated: true, status: 'approved', mediaId: 'accepted',
  });
  const oversized = new File(['x'], 'large.pdf', { type: 'application/pdf' });
  Object.defineProperty(oversized, 'size', { value: 50 * MB + 1 });
  const slice = vi.spyOn(oversized, 'slice');
  const read = vi.spyOn(oversized, 'arrayBuffer');
  choose(oversized, new File(['data'], 'small.txt', { type: 'text/plain' }));
  await vi.waitFor(() => expect(presign).toHaveBeenCalledTimes(1));
  expect(site.toasts.at(-1)?.message).toBe('单文件不能超过 50 MB');
  expect(slice).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(presign.mock.calls[0][0]).toMatchObject({ filename: 'small.txt', sizeBytes: 4 });
  expect(document.body.textContent).not.toContain('large.pdf');
});

it('keeps the image limit for uncompressed files selected through the attachment picker', async () => {
  const { auth, site } = await mount();
  auth.applySessionUser({ ...auth.user!, role: 'super_admin' });
  const image = new File(['x'], 'photo.png', { type: 'image/png' });
  Object.defineProperty(image, 'size', { value: 5 * MB + 1 });
  const slice = vi.spyOn(image, 'slice');
  choose(image);
  expect(site.toasts.at(-1)?.message).toBe('单张图片不能超过 5 MB');
  expect(slice).not.toHaveBeenCalled();
});

it('uploads an accepted video and completes verification after the PUT succeeds', async () => {
  await mount();
  const xhr = new XMLHttpRequest();
  const send = vi.spyOn(xhr, 'send').mockImplementation(() => {});
  vi.stubGlobal('XMLHttpRequest', class { constructor() { return xhr; } });
  const presign = vi.spyOn(api, 'presignUpload').mockResolvedValue({
    mediaId: 'video', status: 'quarantine', uploadUrl: '/upload',
  });
  let finish!: () => void;
  const checking = new Promise<void>(resolve => { finish = resolve; });
  const complete = vi.spyOn(api, 'completeUpload').mockImplementation(async () => {
    await checking;
    return { mediaId: 'video', status: 'approved' };
  });
  const file = new File(['test'], 'clip.mp4', { type: 'video/mp4' });
  choose(file);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(file));
  expect(presign.mock.calls[0][0]).toMatchObject({
    mimeType: 'video/mp4', sizeBytes: 4, purpose: 'attachment',
    sha256: createHash('sha256').update('test').digest('hex'),
  });
  expect(complete).not.toHaveBeenCalled();
  Object.defineProperty(xhr, 'status', { value: 200 });
  xhr.dispatchEvent(new Event('load'));
  await vi.waitFor(() => expect(complete).toHaveBeenCalledWith(
    { mediaId: 'video' }, { timeoutMs: 300_000, signal: expect.any(AbortSignal) },
  ));
  expect(document.body.textContent).toContain('校验中…');
  finish();
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('校验中…'));
  expect(document.body.textContent).toContain('clip.mp4');
});

it('hashes slices incrementally and preserves the SHA-256 digest across chunk boundaries', async () => {
  const data = Buffer.alloc(2 * MB + 7, 37);
  data[MB] = 55;
  const file = new File([data], 'file.zip');
  const read = vi.spyOn(file, 'arrayBuffer');
  const progress = vi.fn();
  const digest = await computeAttachmentSha256(file, new AbortController().signal, progress);
  expect(digest).toBe(createHash('sha256').update(data).digest('hex'));
  expect(read).not.toHaveBeenCalled();
  expect(progress).toHaveBeenCalledTimes(3);
  expect(progress).toHaveBeenLastCalledWith(1);
});

it('stops reading when a large attachment is removed', async () => {
  await mount();
  const file = new File([Buffer.alloc(2 * MB)], 'file.zip', { type: 'application/zip' });
  const presign = vi.spyOn(api, 'presignUpload');
  const chunk = file.slice(0, MB);
  let finish!: (bytes: ArrayBuffer) => void;
  const reading = new Promise<ArrayBuffer>(resolve => { finish = resolve; });
  vi.spyOn(chunk, 'arrayBuffer').mockReturnValueOnce(reading);
  const slice = vi.spyOn(file, 'slice').mockReturnValueOnce(chunk);
  choose(file);
  await nextTick();
  document.querySelector<HTMLButtonElement>('[aria-label="移除附件 file.zip"]')!.click();
  finish(new ArrayBuffer(MB));
  await reading;
  await nextTick();
  expect(slice).toHaveBeenCalledTimes(1);
  expect(presign).not.toHaveBeenCalled();
});

it('lets a progressing attachment PUT continue past 30 seconds and aborts a stalled one', async () => {
  vi.useFakeTimers();
  const xhr = new XMLHttpRequest();
  vi.spyOn(xhr, 'send').mockImplementation(() => {});
  const abort = vi.spyOn(xhr, 'abort').mockImplementation(() => xhr.dispatchEvent(new Event('abort')));
  vi.stubGlobal('XMLHttpRequest', class { constructor() { return xhr; } });
  const put = uploadFileToPresignedUrl('/upload', new Blob(['test']), 'application/zip');
  expect(xhr.timeout).toBe(0);
  vi.advanceTimersByTime(45_000);
  xhr.upload.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: 2, total: 4 }));
  vi.advanceTimersByTime(45_000);
  expect(abort).not.toHaveBeenCalled();
  vi.advanceTimersByTime(15_000);
  await expect(put).rejects.toThrow('附件直传超时');
  expect(abort).toHaveBeenCalledOnce();
});

it('uploads large attachments via multipart chunks, retries transient part errors with fresh URLs, and submits ETags', async () => {
  await mount();
  const partRequests: number[][] = [];
  const uploadedUrls: string[] = [];
  let part2Failures = 1;

  vi.spyOn(api, 'presignUpload').mockResolvedValue({
    mediaId: 'med_big',
    status: 'quarantine',
    multipart: { partSize: 4, partCount: 3 },
  });
  vi.spyOn(api, 'presignMultipartParts').mockImplementation(async ({ partNumbers }) => {
    partRequests.push([...partNumbers]);
    return {
      mediaId: 'med_big',
      parts: partNumbers.map((n) => ({
        partNumber: n,
        uploadUrl: `https://img.example.test/part-${n}-attempt-${partRequests.length}`,
        expiresIn: 300,
      })),
    };
  });
  const complete = vi.spyOn(api, 'completeUpload').mockResolvedValue({
    mediaId: 'med_big',
    status: 'approved',
  });

  vi.stubGlobal('XMLHttpRequest', class MockMultipartXhr {
    status = 200;
    responseText = '';
    upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    private url = '';
    private etag = '';
    open(_method: string, url: string) { this.url = url; }
    setRequestHeader() {}
    getResponseHeader(name: string) { return name.toLowerCase() === 'etag' ? this.etag : null; }
    abort() { this.onabort?.(); }
    send(body: Blob) {
      uploadedUrls.push(this.url);
      const match = /part-(\d+)-/.exec(this.url);
      const partNo = Number(match?.[1] ?? 0);
      queueMicrotask(() => {
        if (partNo === 2 && part2Failures > 0) {
          part2Failures -= 1;
          this.onerror?.();
          return;
        }
        this.upload.onprogress?.(new ProgressEvent('progress', { lengthComputable: true, loaded: body.size, total: body.size }));
        this.etag = `"etag-p${partNo}"`;
        this.status = 200;
        this.onload?.();
      });
    }
  });

  const file = new File(['0123456789'], 'big.mp4', { type: 'video/mp4' });
  choose(file);

  await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1), { timeout: 5000 });
  expect(complete).toHaveBeenCalledWith(
    {
      mediaId: 'med_big',
      parts: [
        { partNumber: 1, etag: '"etag-p1"' },
        { partNumber: 2, etag: '"etag-p2"' },
        { partNumber: 3, etag: '"etag-p3"' },
      ],
    },
    { timeoutMs: 300_000, signal: expect.any(AbortSignal) },
  );
  // First batch fetched [1, 2, 3], retry of part 2 fetched fresh URL for [2].
  expect(partRequests[0]).toEqual([1, 2, 3]);
  expect(partRequests.some((batch) => batch.length === 1 && batch[0] === 2)).toBe(true);
  expect(uploadedUrls.length).toBe(4);
});

it('aborts an active multipart upload on the server when the user removes the attachment mid-transfer', async () => {
  await mount();
  vi.spyOn(api, 'presignUpload').mockResolvedValue({
    mediaId: 'med_cancel',
    status: 'quarantine',
    multipart: { partSize: 4, partCount: 2 },
  });
  vi.spyOn(api, 'presignMultipartParts').mockResolvedValue({
    mediaId: 'med_cancel',
    parts: [
      { partNumber: 1, uploadUrl: 'https://img.example.test/p1', expiresIn: 300 },
      { partNumber: 2, uploadUrl: 'https://img.example.test/p2', expiresIn: 300 },
    ],
  });
  const abortApi = vi.spyOn(api, 'abortMultipartUpload').mockResolvedValue({ aborted: true });

  let startedParts = 0;
  vi.stubGlobal('XMLHttpRequest', class StalledXhr {
    status = 0;
    upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    abort() { this.onabort?.(); }
    send() { startedParts += 1; }
  });

  choose(new File(['abcdefgh'], 'cancel.mp4', { type: 'video/mp4' }));
  await vi.waitFor(() => expect(startedParts).toBeGreaterThanOrEqual(1));
  document.querySelector<HTMLButtonElement>('[aria-label="移除附件 cancel.mp4"]')!.click();
  await vi.waitFor(() => expect(abortApi).toHaveBeenCalledWith({ mediaId: 'med_cancel' }));
});

it('reports a clear error if a multipart PUT response does not expose ETag', async () => {
  vi.stubGlobal('XMLHttpRequest', class MissingEtagXhr {
    status = 200;
    responseText = '';
    upload: { onprogress: ((e: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    ontimeout: (() => void) | null = null;
    open() {}
    setRequestHeader() {}
    getResponseHeader() { return null; }
    abort() { this.onabort?.(); }
    send() { queueMicrotask(() => this.onload?.()); }
  });

  await expect(
    uploadMultipartFile({
      mediaId: 'med_no_etag',
      blob: new Blob(['12345678']),
      partSize: 4,
      partCount: 2,
      requestPartUrls: async (_id, nums) => ({
        mediaId: 'med_no_etag',
        parts: nums.map((n) => ({ partNumber: n, uploadUrl: `https://img.example.test/p${n}`, expiresIn: 300 })),
      }),
    }),
  ).rejects.toThrow('缺少 ETag');
});
