// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import LegalReader from '@web/components/LegalReader.vue';
import LegalDocModal from '@web/components/LegalDocModal.vue';
import { renderSafeMarkdown } from '@web/utils/markdown';
import privacy from '../docs/privacy-policy.md?raw';
import guidelines from '../docs/community-guidelines.md?raw';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it('keeps the chosen chapter highlighted when the last two chapters share a scroll position', async () => {
  vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockReturnValue(window.innerHeight);
  app = createApp(LegalReader, { doc: 'guidelines' });
  app.mount(document.body.appendChild(document.createElement('div')));
  const buttons = Array.from(document.querySelectorAll<HTMLButtonElement>('nav button'));
  const headings = Array.from(document.querySelectorAll<HTMLElement>('[data-chapter]'));
  for (const index of [buttons.length - 2, buttons.length - 1]) {
    headings[index]!.scrollIntoView = vi.fn();
    buttons[index]!.click();
    window.dispatchEvent(new Event('scroll'));
    await nextTick();
    expect(document.activeElement).toBe(headings[index]);
    expect(document.querySelector('nav [aria-current="location"]')).toBe(buttons[index]);
  }
});

it('makes only overflowing policy tables focusable and removes the stop after resize', async () => {
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    constructor(update: () => void) { resize = update; }
    observe() {}
    disconnect = disconnect;
  });
  try {
    app = createApp(LegalReader, { doc: 'privacy' });
    app.mount(document.body.appendChild(document.createElement('div')));
    await nextTick();
    const tables = document.querySelectorAll('article table');
    expect(tables.length).toBeGreaterThan(1);
    const first = tables[0]!;
    Object.defineProperty(first, 'scrollWidth', { value: 650 });
    Object.defineProperty(first, 'clientWidth', { configurable: true, value: 340 });
    resize();
    expect(first.getAttribute('tabindex')).toBe('0');
    expect(tables[1]?.hasAttribute('tabindex')).toBe(false);
    Object.defineProperty(first, 'clientWidth', { value: 650 });
    resize();
    expect(first.hasAttribute('tabindex')).toBe(false);
    app.unmount();
    app = undefined;
    expect(disconnect).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

for (const [doc, source] of Object.entries({ privacy, guidelines }) as Array<['privacy' | 'guidelines', string]>) {
  for (const compact of [false, true]) {
    it(`keeps all ${doc} content and navigates to a chapter in the ${compact ? 'dialog' : 'page'}`, () => {
      const close = vi.fn();
      app = createApp({ render: () => compact
        ? h(LegalDocModal, { doc, open: true, onClose: close })
        : h(LegalReader, { doc }) });
      app.mount(document.body.appendChild(document.createElement('div')));
      const original = document.createElement('div');
      original.innerHTML = renderSafeMarkdown(source);
      const text = (el: Element) => el.textContent?.replace(/\s+/g, '');
      const article = document.querySelector('article')!;
      const copy = article.cloneNode(true) as HTMLElement;
      copy.querySelector('label')?.remove();
      expect(text(copy)).toEqual(text(original));
      const headings = article.querySelectorAll<HTMLElement>('[data-chapter]');
      const select = article.querySelector('select')!;
      const titles = Array.from(original.querySelectorAll('h2'), text);
      expect(Array.from(headings, text)).toEqual(titles);
      expect(Array.from(select.options, text).slice(1)).toEqual(titles);
      expect(Array.from(article.querySelectorAll('tr'), text)).toEqual(Array.from(original.querySelectorAll('tr'), text));
      if (!compact) expect(Array.from(document.querySelectorAll('nav button'), text)).toEqual(titles);
      for (const index of [headings.length - 1, 0]) {
        const target = headings[index]!;
        target.scrollIntoView = vi.fn();
        select.selectedIndex = index + 1;
        select.dispatchEvent(new Event('change'));
        expect(document.activeElement).toBe(target);
        expect(target.scrollIntoView).toHaveBeenCalledOnce();
        expect(select.selectedIndex).toBe(0);
      }
      if (compact) {
        expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe(original.querySelector('h1')?.textContent);
        document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click();
        expect(close).toHaveBeenCalledOnce();
      }
    });
  }
}
