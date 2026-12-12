// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createApp, h, type App } from 'vue';
import LegalReader from '@web/components/LegalReader.vue';
import LegalDocModal from '@web/components/LegalDocModal.vue';
import { renderSafeMarkdown } from '@web/utils/markdown';
import privacy from '../docs/privacy-policy.md?raw';
import guidelines from '../docs/community-guidelines.md?raw';

let app: App | undefined;
afterEach(() => {
  app?.unmount();
  document.body.replaceChildren();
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
      expect(select.options.length).toBe(original.querySelectorAll('h2').length + 1);
      const target = headings[headings.length - 1]!;
      target.scrollIntoView = vi.fn();
      select.selectedIndex = headings.length;
      select.dispatchEvent(new Event('change'));
      expect(document.activeElement).toBe(target);
      expect(target.scrollIntoView).toHaveBeenCalledOnce();
      if (compact) {
        document.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click();
        expect(close).toHaveBeenCalledOnce();
      }
    });
  }
}
