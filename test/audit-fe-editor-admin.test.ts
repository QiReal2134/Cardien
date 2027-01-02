// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, ref, type App, type Component } from 'vue';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { createPinia, setActivePinia } from 'pinia';
import { DEFAULT_SITE_CONFIG, MAX_POST_CONTENT_LENGTH } from '@shared/constants';
import {
  api,
  ApiError,
  clearApiCache,
  type UpdateCheckResult,
  type UpdateComponent,
  type UpdateStatusPayload,
} from '@web/api/client';
import { confirmState, resolveConfirm } from '@web/composables/useConfirm';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { auditActionLabel } from '@web/utils/audit-action';
import * as imageCompress from '@web/utils/image-compress';
import Compose from '@web/views/compose/ComposeView.vue';
import EditorToolbar from '@web/views/compose/EditorToolbar.vue';
import WysiwygEditor, { nodeToMarkdown } from '@web/views/compose/WysiwygEditor.vue';
import BlocksView from '@web/views/admin/BlocksView.vue';
import ConfigView from '@web/views/admin/ConfigView.vue';
import OverviewView from '@web/views/admin/OverviewView.vue';
import PagesExtensionsView from '@web/views/admin/PagesExtensionsView.vue';
import ReviewQueueView from '@web/views/admin/ReviewQueueView.vue';

let app: App | undefined;

function stubTDesign(instance: App) {
  instance.component('t-card', {
    props: ['title', 'loading', 'bordered'],
    template: '<section class="stub-card"><h3>{{ title }}</h3><slot name="actions" /><slot /></section>',
  });
  instance.component('t-button', {
    props: ['disabled', 'loading', 'theme', 'variant', 'size'],
    emits: ['click'],
    template: '<button type="button" :disabled="disabled || loading" @click="$emit(\'click\', $event)"><slot /></button>',
  });
  instance.component('t-tag', {
    props: ['theme', 'variant', 'size'],
    template: '<span><slot /></span>',
  });
  instance.component('t-alert', {
    props: ['message', 'theme'],
    template: '<div role="alert">{{ message }}<slot name="operation" /></div>',
  });
  instance.component('t-input', {
    props: ['modelValue', 'type', 'placeholder', 'maxlength', 'ariaLabel'],
    emits: ['update:modelValue'],
    template: '<input :type="type || \'text\'" :value="modelValue" :placeholder="placeholder" :maxlength="maxlength" :aria-label="ariaLabel" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  });
  instance.component('t-textarea', {
    props: ['modelValue', 'placeholder', 'maxlength', 'ariaLabel'],
    emits: ['update:modelValue'],
    template: '<textarea :value="modelValue" :placeholder="placeholder" :maxlength="maxlength" :aria-label="ariaLabel" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  });
  instance.component('t-input-number', {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template: '<input type="number" :value="modelValue" @input="$emit(\'update:modelValue\', Number($event.target.value))" />',
  });
  instance.component('t-radio-group', {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template: '<div><slot /></div>',
  });
  instance.component('t-radio-button', {
    props: ['value'],
    template: '<button type="button"><slot /></button>',
  });
  instance.component('t-radio', { template: '<span><slot /></span>' });
  instance.component('t-table', {
    props: ['data', 'columns', 'loading', 'empty'],
    template:
      '<div class="stub-table"><div v-for="row in (data || [])" :key="row.id" class="stub-row">{{ row.name }} {{ row.slug }}</div></div>',
  });
  instance.component('t-dialog', {
    props: ['visible', 'header', 'confirmBtn', 'confirmLoading'],
    emits: ['update:visible', 'confirm', 'close'],
    template:
      '<div v-if="visible" class="stub-dialog"><slot /><button type="button" class="stub-dialog-confirm" @click="$emit(\'confirm\')">{{ confirmBtn || \'确定\' }}</button></div>',
  });
}

async function mountRoute(view: Component, path: string, withTDesign = false) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:any(.*)*', component: view }],
  });
  await router.push(path);
  app = createApp(RouterView);
  if (withTDesign) stubTDesign(app);
  app.use(router).mount(document.body.appendChild(document.createElement('div')));
  await nextTick();
  return router;
}

function getButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

function fillInput(selector: string, value: string) {
  const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return el;
}

beforeEach(() => {
  setActivePinia(createPinia());
  clearApiCache();
  const auth = useAuthStore();
  auth.applySessionUser({
    id: 'author',
    name: '作者',
    permissions: '31',
    role: 'user',
    exp: 0,
    level: 1,
  });
  const site = useSiteStore();
  site.bootstrapped = true;
  site.blocks = [{ id: 'general', slug: 'home', name: '综合' }];
  vi.spyOn(site, 'refreshBlocks').mockResolvedValue(undefined);
});

afterEach(() => {
  resolveConfirm(false);
  app?.unmount();
  app = undefined;
  clearApiCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

describe('admin config field validation', () => {
  it('keeps incomplete rows, focuses each invalid control and submits only corrected changes', async () => {
    vi.spyOn(api, 'getConfig').mockResolvedValue({});
    const save = vi.spyOn(api, 'adminUpdateConfig').mockResolvedValue({ config: DEFAULT_SITE_CONFIG });
    await mountRoute(ConfigView, '/admin/config', true);
    // An empty first row should neither be submitted nor receive the second row's error.
    getButton('添加海报')!.click();
    getButton('添加海报')!.click();
    getButton('添加鸣谢')!.click();
    getButton('添加导航')!.click();
    await nextTick();
    fillInput('#poster-link-1', ' /page/events ');
    fillInput('.credit-row textarea', '海报设计');
    fillInput('#nav-label-0', ' 活动 ');
    for (const [id, value] of [
      ['poster-url-1', ' /event.png '],
      ['credit-name-0', '小林'],
      ['nav-url-0', '/page/events'],
    ] as const) {
      await nextTick();
      getButton('保存')!.click();
      await nextTick();
      const field = document.getElementById(id)!;
      expect(document.activeElement).toBe(field);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      expect(field.getAttribute('aria-describedby')).toBe('config-error');
      expect(document.getElementById('config-error')?.textContent).toContain('请填写');
      expect(save).not.toHaveBeenCalled();
      fillInput('#' + id, value);
      await nextTick();
      expect(field.hasAttribute('aria-invalid')).toBe(false);
    }
    getButton('保存')!.click();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({
      posterSlides: [{ url: '/event.png', link: '/page/events' }],
      credits: [{ name: '小林', description: '海报设计', avatarUrl: '' }],
      customNavLinks: [{ id: expect.any(String), label: '活动', url: '/page/events', newTab: false }],
    });
  });

  it('does not silently delete an existing navigation link when its label is cleared', async () => {
    vi.spyOn(api, 'getConfig').mockResolvedValue({
      customNavLinks: [{ id: 'about', label: '关于', url: '/page/about', newTab: false }],
    });
    const save = vi.spyOn(api, 'adminUpdateConfig').mockResolvedValue({ config: DEFAULT_SITE_CONFIG });
    await mountRoute(ConfigView, '/admin/config', true);
    fillInput('#nav-label-0', ' ');
    await nextTick();
    getButton('保存')!.click();
    await nextTick();
    expect(document.activeElement?.id).toBe('nav-label-0');
    expect(save).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLInputElement>('#nav-url-0')!.value).toBe('/page/about');
  });
});

describe('FEA-1: WYSIWYG history recording and title Undo guard', () => {
  it('records WYSIWYG edits into undo/redo history across mode switches', async () => {
    await mountRoute(Compose, '/compose?postKind=article');
    const body = document.querySelector<HTMLTextAreaElement>('#compose-body')!;
    body.value = 'A';
    body.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    getButton('可视化')!.click();
    await nextTick();
    const surface = document.querySelector<HTMLElement>('.wysiwyg-surface')!;
    surface.querySelector('p')!.textContent = 'A edited in wysiwyg';
    surface.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    getButton('源码')!.click();
    await nextTick();
    expect(body.value).toBe('A edited in wysiwyg');

    // Ctrl+Z undoes the WYSIWYG edit back to "A" (not "")
    body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(body.value).toBe('A');

    // Ctrl+Shift+Z redoes back to the WYSIWYG content
    body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await nextTick();
    expect(body.value).toBe('A edited in wysiwyg');
  });

  it('guards title Ctrl+Z while in WYSIWYG mode so WYSIWYG body is never clobbered', async () => {
    await mountRoute(Compose, '/compose?postKind=article');
    fillInput('#compose-body', 'A');
    await nextTick();

    getButton('可视化')!.click();
    await nextTick();
    const surface = document.querySelector<HTMLElement>('.wysiwyg-surface')!;
    surface.querySelector('p')!.textContent = 'Important WYSIWYG paragraph';
    surface.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();

    const titleEl = document.querySelector<HTMLInputElement>('#compose-title')!;
    titleEl.focus();
    const ev = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    titleEl.dispatchEvent(ev);
    await nextTick();

    // Must not intercept to run source-history restore, and WYSIWYG text stays intact
    expect(ev.defaultPrevented).toBe(false);
    expect(surface.textContent).toContain('Important WYSIWYG paragraph');
    getButton('源码')!.click();
    await nextTick();
    expect(document.querySelector<HTMLTextAreaElement>('#compose-body')!.value).toBe('Important WYSIWYG paragraph');
  });
});

describe('FEA-2: WysiwygEditor paste interception and lossless nodeToMarkdown', () => {
  function mountWysiwyg(initial = '') {
    const model = ref(initial);
    const onImages = vi.fn();
    const onInvalid = vi.fn();
    app = createApp({
      render: () =>
        h(WysiwygEditor, {
          modelValue: model.value,
          'onUpdate:modelValue': (v: string) => {
            model.value = v;
          },
          onImages,
          onInvalid,
        }),
    });
    app.mount(document.body.appendChild(document.createElement('div')));
    return { model, onImages, onInvalid };
  }

  function dispatchPaste(target: Element, data: { files?: File[]; text?: string; html?: string }) {
    const ev = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(ev, 'clipboardData', {
      value: {
        files: data.files ?? [],
        items: [],
        getData: (type: string) => {
          if (type === 'text/html') return data.html ?? '';
          if (type === 'text/plain') return data.text ?? '';
          return '';
        },
      },
    });
    target.dispatchEvent(ev);
    return ev;
  }

  it('forwards clipboard image files to emit("images") and prevents raw insertion', async () => {
    const { model, onImages } = mountWysiwyg('Intro');
    await nextTick();
    const surface = document.querySelector<HTMLElement>('.wysiwyg-surface')!;
    const imgFile = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    const ev = dispatchPaste(surface, { files: [imgFile] });
    expect(ev.defaultPrevented).toBe(true);
    expect(onImages).toHaveBeenCalledWith([imgFile]);
    expect(model.value).toBe('Intro');
  });

  it('blocks raw data:image base64 HTML pastes and enforces MAX_POST_CONTENT_LENGTH', async () => {
    const { model, onInvalid } = mountWysiwyg('Intro');
    await nextTick();
    const surface = document.querySelector<HTMLElement>('.wysiwyg-surface')!;

    dispatchPaste(surface, { html: '<img src="data:image/png;base64,iVBORw0KGgo=" />', text: '' });
    await nextTick();
    expect(model.value).not.toContain('data:image');
    expect(model.value).toBe('Intro');

    const tooLong = '字'.repeat(MAX_POST_CONTENT_LENGTH + 1);
    dispatchPaste(surface, { text: tooLong });
    await nextTick();
    expect(onInvalid).toHaveBeenCalledWith(expect.stringContaining(String(MAX_POST_CONTENT_LENGTH)));
    expect(model.value).toBe('Intro');
  });

  it('converts pasted HTML tables to GFM tables instead of collapsing cells', async () => {
    const { model } = mountWysiwyg('');
    await nextTick();
    const surface = document.querySelector<HTMLElement>('.wysiwyg-surface')!;
    dispatchPaste(surface, {
      html: '<table><thead><tr><th>名称</th><th>数量</th></tr></thead><tbody><tr><td>苹果</td><td>3</td></tr></tbody></table>',
      text: '名称\t数量\n苹果\t3',
    });
    await nextTick();
    expect(model.value).toContain('| 名称 | 数量 |');
    expect(model.value).toContain('| --- | --- |');
    expect(model.value).toContain('| 苹果 | 3 |');
  });

  it('computes dynamic inline code backticks, preserves A/IMG titles, and indents nested lists', () => {
    const wrap = document.createElement('div');
    wrap.innerHTML =
      '<p>Inline <code>a `b` c</code> and <code>`edge`</code> <a href="https://example.com" title="Site Title">Link</a> <img src="https://example.com/a.png" alt="Logo" title="Img Title" /><img src="data:image/png;base64,AAAA" alt="bad" /></p>';
    const md = nodeToMarkdown(wrap.firstElementChild!);
    expect(md).toContain('``a `b` c``');
    expect(md).toContain('`` `edge` ``');
    expect(md).toContain('[Link](https://example.com "Site Title")');
    expect(md).toContain('![Logo](https://example.com/a.png "Img Title")');
    expect(md).not.toContain('data:image');

    const listWrap = document.createElement('div');
    listWrap.innerHTML =
      '<ul><li>Parent<ul><li>Child 1</li><li>Child 2</li></ul></li><li>Sibling</li></ul>';
    const listMd = nodeToMarkdown(listWrap.firstElementChild!).trim();
    expect(listMd).toBe('- Parent\n  - Child 1\n  - Child 2\n- Sibling');

    const olWrap = document.createElement('div');
    olWrap.innerHTML = '<ol><li>First<ol><li>Sub A</li><li>Sub B</li></ol></li><li>Second</li></ol>';
    expect(nodeToMarkdown(olWrap.firstElementChild!).trim()).toBe('1. First\n  1. Sub A\n  2. Sub B\n2. Second');
  });
});

describe('FEA-3 & FEA-6: ComposeView attachment MIME normalization, pre-hash checks & upload abort/visibility', () => {
  function chooseAttachment(...files: File[]) {
    const input = document.querySelector<HTMLInputElement>('input[type=file][accept*="application/pdf"]')!;
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change'));
  }

  it('normalizes .md empty MIME and Windows alias MIMEs before presignUpload', async () => {
    await mountRoute(Compose, '/compose');
    const presign = vi.spyOn(api, 'presignUpload').mockResolvedValue({
      deduplicated: true,
      status: 'approved',
      mediaId: 'm1',
    });

    const mdFile = new File(['# hello'], 'notes.md', { type: '' });
    const zipFile = new File(['PK\x03\x04'], 'bundle.zip', { type: 'application/x-zip-compressed' });
    const m4aFile = new File(['audio'], 'voice.m4a', { type: 'audio/x-m4a' });
    const wavFile = new File(['RIFF'], 'sound.wav', { type: 'audio/x-wav' });
    const mp3File = new File(['ID3'], 'track.mp3', { type: 'audio/mp3' });

    chooseAttachment(mdFile, zipFile, m4aFile, wavFile, mp3File);
    await vi.waitFor(() => expect(presign).toHaveBeenCalledTimes(5));

    expect(presign.mock.calls.map(([p]) => p.mimeType)).toEqual([
      'text/markdown',
      'application/zip',
      'audio/mp4',
      'audio/wav',
      'audio/mpeg',
    ]);
  });

  it('rejects 0-byte and unsupported files upfront before hashing', async () => {
    await mountRoute(Compose, '/compose');
    const site = useSiteStore();
    const presign = vi.spyOn(api, 'presignUpload');

    const empty = new File([], 'empty.txt', { type: 'text/plain' });
    const mkv = new File(['x'], 'movie.mkv', { type: 'video/x-matroska' });
    Object.defineProperty(mkv, 'size', { value: 40 * 1024 * 1024 });
    const emptySlice = vi.spyOn(empty, 'slice');
    const mkvSlice = vi.spyOn(mkv, 'slice');

    chooseAttachment(empty, mkv);
    await nextTick();
    expect(emptySlice).not.toHaveBeenCalled();
    expect(mkvSlice).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
    expect(site.toasts.map((t) => t.message)).toEqual(
      expect.arrayContaining(['文件不能为空', '不支持的媒体或附件格式'])
    );
  });

  it('refreshes media visibility after attachment hashing and passes AbortSignal to presignUpload', async () => {
    await mountRoute(Compose, '/compose');
    const file = new File([new Uint8Array(1024)], 'doc.pdf', { type: 'application/pdf' });
    const chunk = file.slice(0, 1024);
    let resolveChunk!: (buf: ArrayBuffer) => void;
    vi.spyOn(chunk, 'arrayBuffer').mockReturnValueOnce(
      new Promise<ArrayBuffer>((resolve) => {
        resolveChunk = resolve;
      })
    );
    vi.spyOn(file, 'slice').mockReturnValueOnce(chunk);

    const presign = vi.spyOn(api, 'presignUpload').mockResolvedValue({
      deduplicated: true,
      status: 'approved',
      mediaId: 'priv-doc',
    });

    chooseAttachment(file);
    await nextTick();

    // Switch visibility from public -> private while SHA-256 hashing is still running
    const privateRadio = document.querySelector<HTMLInputElement>('input[name="visibility"][value="private"]')!;
    privateRadio.click();
    await nextTick();

    resolveChunk(new ArrayBuffer(1024));
    await vi.waitFor(() => expect(presign).toHaveBeenCalledTimes(1));

    expect(presign.mock.calls[0]![0]).toMatchObject({ visibility: 'private', mimeType: 'application/pdf' });
    expect(presign.mock.calls[0]![1]).toEqual({ signal: expect.any(AbortSignal) });
  });

  it('aborts in-flight image presignUpload when the image is removed', async () => {
    const origRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), writable: true, configurable: true });
    try {
      await mountRoute(Compose, '/compose');
      vi.spyOn(imageCompress, 'compressImageForUpload').mockResolvedValue({
        blob: new Blob(['img'], { type: 'image/webp' }),
        mimeType: 'image/webp',
        extension: 'webp',
        sizeBytes: 3,
        originalSizeBytes: 3,
        sha256: 'a'.repeat(64),
        width: 10,
        height: 10,
        previewUrl: 'blob:test-img',
      });

      let capturedSignal: AbortSignal | undefined;
      const presign = vi.spyOn(api, 'presignUpload').mockImplementation((_payload, opts) => {
        capturedSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      });

      const imgInput = document.querySelector<HTMLInputElement>('input[type=file][accept*="image/jpeg"]')!;
      const imgFile = new File(['abc'], 'pic.png', { type: 'image/png' });
      Object.defineProperty(imgInput, 'files', { value: [imgFile], configurable: true });
      imgInput.dispatchEvent(new Event('change'));

      await vi.waitFor(() => expect(presign).toHaveBeenCalledTimes(1));
      expect(capturedSignal?.aborted).toBe(false);

      document.querySelector<HTMLButtonElement>('[aria-label="移除图片"]')!.click();
      await nextTick();
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevoke, writable: true, configurable: true });
    }
  });
});

describe('FEA-5 & FEA-8: ReviewQueueView non-image attachments and pending approve handling', () => {
  it('renders only images in <img> grid and non-image attachments as preload="none" / download rows', async () => {
    vi.spyOn(api, 'adminReviewQueue').mockResolvedValue({
      items: [
        {
          id: 'p1',
          title: '含多类型附件',
          content: '测试正文',
          status: 'pending',
          createdAt: '2026-10-01T00:00:00Z',
          media: [
            { id: 'm-img', url: 'https://cdn.example/photo.webp', mediaKind: 'image', mimeType: 'image/webp', originalName: 'photo.webp', sizeBytes: 12000 },
            { id: 'm-aud', url: 'https://cdn.example/track.mp3', mediaKind: 'audio', mimeType: 'audio/mpeg', originalName: 'track.mp3', sizeBytes: 2048 },
            { id: 'm-vid', url: 'https://cdn.example/clip.mp4', mediaKind: 'video', mimeType: 'video/mp4', originalName: 'clip.mp4', sizeBytes: 1048576 },
            { id: 'm-pdf', url: 'https://cdn.example/manual.pdf', mediaKind: 'file', mimeType: 'application/pdf', originalName: 'manual.pdf', sizeBytes: 4096 },
            { id: 'm-zip', url: 'https://cdn.example/archive.zip', mimeType: 'application/zip', originalName: 'archive.zip', sizeBytes: 8192 },
          ],
        },
      ],
    });

    await mountRoute(ReviewQueueView, '/admin/review', true);
    await vi.waitFor(() => expect(document.querySelectorAll('img')).toHaveLength(1));

    const imgs = [...document.querySelectorAll('img')];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]!.getAttribute('src')).toBe('https://cdn.example/photo.webp');

    const audio = document.querySelector('audio');
    expect(audio?.getAttribute('preload')).toBe('none');
    expect(audio?.getAttribute('src')).toBe('https://cdn.example/track.mp3');

    const video = document.querySelector('video');
    expect(video?.getAttribute('preload')).toBe('none');
    expect(video?.getAttribute('src')).toBe('https://cdn.example/clip.mp4');

    const links = [...document.querySelectorAll('a')].map((a) => a.getAttribute('href'));
    expect(links).toEqual(
      expect.arrayContaining([
        'https://cdn.example/manual.pdf',
        'https://cdn.example/archive.zip',
      ])
    );
    expect(document.body.textContent).toContain('manual.pdf');
    expect(document.body.textContent).toContain('archive.zip');
  });

  it('keeps item in queue with warning toast when approve returns status="pending" / pendingMediaCount > 0', async () => {
    const queueItems = [
      { id: 'p-hold', title: '附件待审帖', content: '正文', status: 'pending' as const, createdAt: '2026-10-01T00:00:00Z' },
    ];
    const listSpy = vi.spyOn(api, 'adminReviewQueue').mockResolvedValue({ items: queueItems });
    vi.spyOn(api, 'adminPostStatus').mockResolvedValue({
      updated: true,
      status: 'pending',
      pendingMediaCount: 1,
    });

    await mountRoute(ReviewQueueView, '/admin/review', true);
    await vi.waitFor(() => expect(document.body.textContent).toContain('附件待审帖'));

    const approveBtn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('通过'))!;
    approveBtn.click();
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledTimes(2));

    const site = useSiteStore();
    expect(site.toasts.at(-1)).toMatchObject({ type: 'warning', message: '附件待审核，内容保留在队列' });
    expect(document.body.textContent).toContain('附件待审帖');
  });
});

describe('FEA-7: OverviewView clears updateInProgress when polling aborts', () => {
  const baseStatus: UpdateStatusPayload = {
    component: 'core',
    state: 'idle',
    step: null,
    message: null,
    requestId: 'old',
    startedAt: null,
    finishedAt: null,
    updatedAt: null,
    fromVersion: '2.25.0',
    toVersion: null,
    logTail: null,
    stale: false,
  };

  function mockUpdateResult(component: UpdateComponent = 'core'): UpdateCheckResult {
    return {
      component,
      repo: '',
      currentVersion: '2.25.0',
      latestVersion: '2.26.0',
      hasUpdate: true,
      reachable: true,
      error: null,
      checkedAt: '',
      releaseUrl: null,
      releaseName: null,
      publishedAt: null,
      notes: null,
      assetUrl: 'https://github.com/example/core.tar.gz',
    };
  }

  async function mountOverviewAndStartUpdate() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const auth = useAuthStore();
    vi.spyOn(auth, 'canAdmin').mockImplementation((cap) => cap === 'manageConfig');
    vi.spyOn(api, 'adminOverview').mockResolvedValue({});
    const statusSpy = vi.spyOn(api, 'adminUpdateStatus').mockResolvedValue({ configured: true, status: baseStatus });
    vi.spyOn(api, 'adminCheckUpdate').mockResolvedValue(mockUpdateResult('core'));
    vi.spyOn(api, 'adminApplyUpdate').mockResolvedValue({
      triggered: true,
      request: { component: 'core', id: 'req-new', requestedAt: '', requestedBy: '', targetTag: 'v2.26.0' },
    });

    await mountRoute(OverviewView, '/admin', true);
    await vi.advanceTimersByTimeAsync(0);

    getButton('检查 Cardien 更新')!.click();
    await vi.advanceTimersByTimeAsync(0);
    getButton('更新 Cardien')!.click();
    await vi.advanceTimersByTimeAsync(0);
    resolveConfirm(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(getButton('更新 Cardien')!.disabled).toBe(true);
    return { statusSpy };
  }

  it('marks updateStatus stale on 401/403 so buttons re-enable', async () => {
    const { statusSpy } = await mountOverviewAndStartUpdate();
    statusSpy.mockRejectedValueOnce(new ApiError('登录已失效', { status: 401 }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(getButton('更新 Cardien')!.disabled).toBe(false);
    expect(document.body.textContent).toContain('登录已失效');
  });

  it('marks updateStatus stale after 30 consecutive poll errors', async () => {
    const { statusSpy } = await mountOverviewAndStartUpdate();
    statusSpy.mockRejectedValue(new ApiError('Bad Gateway', { status: 502 }));
    await vi.advanceTimersByTimeAsync(2000 * 30);
    expect(getButton('更新 Cardien')!.disabled).toBe(false);
    expect(document.body.textContent).toContain('更新状态轮询超时');
  });

  it('marks updateStatus stale after 30 requestId mismatches', async () => {
    const { statusSpy } = await mountOverviewAndStartUpdate();
    statusSpy.mockResolvedValue({ configured: true, status: { ...baseStatus, requestId: 'other-req' } });
    await vi.advanceTimersByTimeAsync(2000 * 30);
    expect(getButton('更新 Cardien')!.disabled).toBe(false);
    expect(document.body.textContent).toContain('更新任务已变更');
  });
});

describe('FEA-9: EditorToolbar list buttons in WYSIWYG and WYSIWYG outline jump', () => {
  it('disables bullet and ordered toolbar actions in wysiwyg mode', async () => {
    app = createApp({
      render: () =>
        h(EditorToolbar, {
          mode: 'wysiwyg',
          canSplit: true,
          canUndo: true,
          canRedo: true,
          canUpload: true,
        }),
    });
    app.mount(document.body.appendChild(document.createElement('div')));
    await nextTick();
    expect(document.querySelector<HTMLButtonElement>('[data-tool="bullet"]')!.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-tool="ordered"]')!.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[data-tool="bold"]')!.disabled).toBe(false);
  });

  it('scrolls the matching heading inside WysiwygEditor on outline jump', async () => {
    await mountRoute(Compose, '/compose?postKind=article');
    fillInput('#compose-body', '## 第一章\n\n段落一\n\n## 第二章\n\n段落二');
    await nextTick();
    getButton('可视化')!.click();
    await nextTick();

    const wrap = document.querySelector<HTMLElement>('.wysiwyg-wrap')!;
    const headings = [...document.querySelectorAll<HTMLElement>('.wysiwyg-surface h2')];
    expect(headings).toHaveLength(2);
    vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 600, 300));
    vi.spyOn(headings[1]!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 420, 600, 30));

    document.querySelector<HTMLButtonElement>('.outline-tool')!.click();
    await nextTick();
    const outlineButtons = [...document.querySelectorAll<HTMLButtonElement>('.outline-list button')];
    outlineButtons[1]!.click();
    await nextTick();
    await nextTick();
    expect(wrap.scrollTop).toBe(308);
  });
});

describe('FEA-10: Cache invalidation for /api/pages & /api/extensions/widgets and BlocksView guards', () => {
  it('invalidates cached /api/pages and /api/extensions/widgets on /api/admin/ mutations', async () => {
    let pageVersion = 1;
    let widgetVersion = 1;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method || 'GET').toUpperCase();
      if (url === '/api/pages' && method === 'GET') {
        return new Response(JSON.stringify({ success: true, data: { pages: [{ id: `p${pageVersion}`, slug: 'about', title: `About v${pageVersion}` }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/extensions/widgets' && method === 'GET') {
        return new Response(JSON.stringify({ success: true, data: { widgets: [{ id: `w${widgetVersion}`, name: 'W', slot: 'sidebar', title: `W${widgetVersion}`, content: '' }] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/admin/pages' && method === 'POST') {
        pageVersion += 1;
        return new Response(JSON.stringify({ success: true, data: { page: { id: 'p2', slug: 'about', title: 'About v2' } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === '/api/admin/extensions' && method === 'POST') {
        widgetVersion += 1;
        return new Response(JSON.stringify({ success: true, data: { extension: { id: 'w2', name: 'W', kind: 'widget', enabled: true, configJson: {} } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const p1 = await api.listPages();
    const w1 = await api.listWidgets();
    expect(p1.pages[0]!.title).toBe('About v1');
    expect(w1.widgets[0]!.title).toBe('W1');

    await api.adminSavePage({ slug: 'about', title: 'About v2', content: 'hi' });
    const p2 = await api.listPages();
    expect(p2.pages[0]!.title).toBe('About v2');

    await api.adminSaveExtension({ name: 'W', kind: 'widget', enabled: true, config: { title: 'W2' } });
    const w2 = await api.listWidgets();
    expect(w2.widgets[0]!.title).toBe('W2');
  });

  it('passes { fresh: true } on manual refresh and ignores stale out-of-order responses in BlocksView', async () => {
    let resolveSlowRefresh!: (v: { blocks: Array<{ id: string; slug: string; name: string }> }) => void;
    const listSpy = vi
      .spyOn(api, 'listBlocks')
      .mockResolvedValueOnce({ blocks: [{ id: 'b0', slug: 'init', name: '初始板块' }] })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSlowRefresh = resolve;
        })
      )
      .mockResolvedValueOnce({ blocks: [{ id: 'b2', slug: 'fresh', name: '最新板块' }] });
    vi.spyOn(api, 'adminCreateBlock').mockResolvedValue({ id: 'b2', slug: 'fresh', name: '最新板块' });

    await mountRoute(BlocksView, '/admin/blocks', true);
    await vi.waitFor(() => expect(document.body.textContent).toContain('初始板块'));
    expect(listSpy).toHaveBeenCalledWith(undefined);

    // Manual refresh must bypass 15s shortCache via { fresh: true }
    getButton('刷新')!.click();
    await vi.waitFor(() => expect(listSpy).toHaveBeenCalledWith({ fresh: true }));

    // While the manual refresh is still in flight, create a block which triggers a newer loadBlocks(true)
    getButton('新建板块')!.click();
    await nextTick();
    const dialogInputs = [...document.querySelectorAll<HTMLInputElement>('.stub-dialog input')];
    dialogInputs[0]!.value = 'fresh';
    dialogInputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    dialogInputs[1]!.value = '最新板块';
    dialogInputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    document.querySelector<HTMLButtonElement>('.stub-dialog-confirm')!.click();
    await vi.waitFor(() => expect(document.body.textContent).toContain('最新板块'));

    // Now resolve the older slow refresh — loadSeq must ignore it
    resolveSlowRefresh({ blocks: [{ id: 'b1', slug: 'stale', name: '过期板块' }] });
    await nextTick();
    await nextTick();
    expect(document.body.textContent).toContain('最新板块');
    expect(document.body.textContent).not.toContain('过期板块');
  });
});

describe('FEA-11 & FEA-12: PagesExtensionsView guards, copy hygiene, lastError & auditActionLabel', () => {
  it('guards webhook test double-click, displays lastError, secures secret input, and strips parenthetical hints', async () => {
    vi.spyOn(api, 'adminListPages').mockResolvedValue({ pages: [] });
    vi.spyOn(api, 'adminListExtensions').mockResolvedValue({
      extensions: [
        {
          id: 'ext-1',
          name: '通知钩子',
          kind: 'webhook',
          enabled: true,
          configJson: { url: 'https://example.com/hook', secret: 's3cr3t', events: ['post.published'] },
          lastStatus: 'error',
          lastError: 'HTTP 500 Internal Error',
        },
      ],
    });
    vi.spyOn(api, 'adminNewsletterStats').mockResolvedValue({ smtpConfigured: false, active: 2, unsubscribed: 1, pending: 0 });

    let finishTest!: () => void;
    const testSpy = vi.spyOn(api, 'adminTestExtension').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishTest = () =>
            resolve({
              extension: {
                id: 'ext-1',
                name: '通知钩子',
                kind: 'webhook',
                enabled: true,
                configJson: {},
                lastStatus: 'ok',
              },
            });
        })
    );

    await mountRoute(PagesExtensionsView, '/admin/extensions', true);
    await vi.waitFor(() => expect(document.body.textContent).toContain('通知钩子'));

    // Displays lastError and concise copy without parenthetical tips
    expect(document.body.textContent).toContain('HTTP 500 Internal Error');
    expect(document.body.textContent).not.toContain('（/page/:slug）');
    expect(document.body.textContent).not.toContain('（需设置 SMTP_HOST');

    // Double-click guard on webhook test
    const testBtn = getButton('测试')!;
    testBtn.click();
    await nextTick();
    expect(testBtn.disabled).toBe(true);
    testBtn.click();
    expect(testSpy).toHaveBeenCalledTimes(1);
    finishTest();
    await vi.waitFor(() => expect(testBtn.disabled).toBe(false));

    // Secret input uses type="password" and has aria-label + maxlength
    getButton('编辑')!.click();
    await nextTick();
    const secretInput = document.querySelector<HTMLInputElement>('input[aria-label="HMAC-SHA256 密钥"]')!;
    expect(secretInput).not.toBeNull();
    expect(secretInput.type).toBe('password');
    expect(secretInput.getAttribute('maxlength')).toBe('256');
    expect(secretInput.placeholder).toBe('HMAC-SHA256 密钥');

    // Dirty extension edit prompts confirmAction before discarding on cancel
    secretInput.value = 'changed-secret';
    secretInput.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
    getButton('取消')!.click();
    await nextTick();
    expect(confirmState.open).toBe(true);
    resolveConfirm(false);
    await nextTick();
    expect(document.querySelector('input[aria-label="HMAC-SHA256 密钥"]')).not.toBeNull();
  });

  it('translates create_custom_page and update_custom_page audit actions', () => {
    expect(auditActionLabel('create_custom_page')).toBe('新建自定义页面');
    expect(auditActionLabel('update_custom_page')).toBe('编辑自定义页面');
  });
});

describe('VFE-1 & VFE-3: ComposeView allow-list copy and edit-mode private media fetch', () => {
  it('omits 手机号 and includes 用户名 for non-super_admin, and includes 手机号 for super_admin', async () => {
    await mountRoute(Compose, '/compose');
    document.querySelector<HTMLInputElement>('input[name="visibility"][value="selected"]')!.click();
    await nextTick();

    const allowInput = document.querySelector<HTMLInputElement>('#compose-allow')!;
    expect(allowInput.placeholder).toContain('用户名');
    expect(allowInput.placeholder).not.toContain('手机号');

    expect(document.querySelector('#compose-title')).toBeNull();
    fillInput('#compose-body', '测试正文');
    getButton('发布')!.click();
    await nextTick();
    const errText = document.querySelector('#compose-error')?.textContent || '';
    expect(errText).toContain('用户名');
    expect(errText).not.toContain('手机号');

    // Switch to super_admin
    const auth = useAuthStore();
    auth.applySessionUser({ ...auth.user!, role: 'super_admin' });
    await nextTick();
    document.querySelector<HTMLInputElement>('input[name="visibility"][value="selected"]')!.click();
    await nextTick();
    const ownerAllowInput = document.querySelector<HTMLInputElement>('#compose-allow')!;
    expect(ownerAllowInput.placeholder).toContain('用户名');
    expect(ownerAllowInput.placeholder).toContain('手机号');
  });

  it('skips getPrivateMediaUrl for private non-image attachments in loadEditPost', async () => {
    vi.spyOn(api, 'getPost').mockResolvedValue({
      isOwner: true,
      post: {
        id: '123',
        title: '私密帖',
        content: '正文',
        visibility: 'private',
        status: 'published',
        createdAt: '2026-10-01T00:00:00Z',
        mediaIds: ['priv-img', 'priv-vid', 'priv-pdf'],
        media: [
          { id: 'priv-img', visibility: 'private', mediaKind: 'image', mimeType: 'image/webp', url: null },
          { id: 'priv-vid', visibility: 'private', mediaKind: 'video', mimeType: 'video/mp4', originalName: 'clip.mp4', url: null },
          { id: 'priv-pdf', visibility: 'private', mediaKind: 'file', mimeType: 'application/pdf', originalName: 'doc.pdf', url: null },
        ],
      },
    });
    const privSpy = vi.spyOn(api, 'getPrivateMediaUrl').mockResolvedValue({ url: 'https://cdn.example/signed-img' });

    await mountRoute(Compose, '/compose?edit=123');
    await vi.waitFor(() => expect(privSpy).toHaveBeenCalledTimes(1));
    expect(privSpy).toHaveBeenCalledWith('priv-img');
    expect(privSpy).not.toHaveBeenCalledWith('priv-vid');
    expect(privSpy).not.toHaveBeenCalledWith('priv-pdf');
  });
});
