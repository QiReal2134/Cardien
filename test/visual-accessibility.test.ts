// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, type App } from 'vue';
import { compileStyle, parse } from 'vue/compiler-sfc';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import Cardien from '@web/App.vue';
import VerifiedBadges from '@web/components/VerifiedBadges.vue';
import { usePrefsStore } from '@web/stores/prefs';
import { useSiteStore } from '@web/stores/site';

vi.mock('@web/layouts/AppShell.vue', () => ({ default: { template: '<main><slot/></main>' } }));

let app: App | undefined;
const style = (selector: string) => getComputedStyle(document.querySelector(selector)!);
const rgb = (color: string) => color.match(/[\d.]+/g)!.map(Number);

function luminance(channels: number[]) {
  return channels.map(channel => channel / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
}

function contrast(fg: string, bg: string, under = 'rgb(255, 255, 255)') {
  const background = rgb(bg);
  const alpha = background[3] ?? 1;
  const base = rgb(under);
  const canvas = background.slice(0, 3).map((v, i) => v * alpha + base[i]! * (1 - alpha));
  const foreground = rgb(fg);
  const opacity = foreground[3] ?? 1;
  const a = luminance(foreground.slice(0, 3).map((v, i) => v * opacity + canvas[i]! * (1 - opacity))) + 0.05;
  const b = luminance(canvas) + 0.05;
  return Math.max(a, b) / Math.min(a, b);
}

beforeAll(() => {
  const read = (path: string) => readFileSync(`web/src/${path}`, 'utf8');
  const sheets = ['components/CommunityLayout', 'components/FeedTabs', 'components/PostStream', 'components/PostListRow',
    'views/admin/AdminLayout', 'views/admin/AdminSwitch']
    .flatMap(file => parse(read(`${file}.vue`)).descriptor.styles.map(s => s.content));
  // Compile scoped selectors so a misplaced :global() can't silently target the theme root.
  for (const filename of ['components/MarkdownBody.vue', 'views/me/MeView.vue']) {
    for (const block of parse(read(filename)).descriptor.styles) {
      sheets.push(compileStyle({ filename, source: block.content, scoped: block.scoped, id: 'data-v-audit' }).code);
    }
  }
  const css = document.head.appendChild(document.createElement('style'));
  // jsdom has no pointer states or pseudo-element rendering. Expose them on the fixture.
  css.textContent = [read('styles/tokens.css'), read('styles/base.css'), ...sheets].join('\n')
    .replace(/^@import.+/gm, '').replaceAll(':hover', '.hover').replaceAll(':active', '.active')
    .replaceAll('::before', ' > i');
});

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreset;
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each(['default', 'editorial', 'midnight', 'forest', 'sunset'])('keeps controls legible in both %s palettes', preset => {
  document.body.innerHTML = `
    <div class="md-prose" data-v-audit>
      <div class="md-code-wrap"><span class="hl-kw"></span><span class="hl-str"></span><span class="hl-num"></span></div>
    </div>
    <div class="me-hero-scrim" data-v-audit></div>
    <a class="entry" aria-current="page"></a>
    <nav class="wall-kinds"><a></a><a aria-current="page"></a></nav>
    <div class="ds-form-error"></div>
    <div class="ds-state"></div>
    <section class="post-stream">
      <div class="stream-list">
        <article class="post-row">
          <span class="post-stamp"></span><span class="pin-mark"></span>
          <button class="post-action" aria-pressed="true"></button>
        </article>
        <article class="post-row" style="background:var(--ds-color-post-hover)"></article>
      </div>
    </section>
    <section class="post-stream post-stream--feed">
      <div class="stream-list">
        <article class="post-row post-row--feed">
          <span class="post-stamp"></span><p class="post-summary"></p>
          <button class="post-board"></button><button class="post-action" aria-pressed="true"></button>
        </article>
      </div>
    </section>
    <div class="admin-shell" style="background:var(--ds-color-surface)">
      <a class="admin-link" aria-current="page"></a>
      <button class="t-button--variant-base t-button--theme-primary"></button>
      <button class="admin-switch" aria-checked="true"><span><i></i></span></button>
    </div>
    <div class="ds-card">
      <input class="ds-input">
      <input class="ds-input hover">
      <textarea class="ds-textarea"></textarea>
      <select class="ds-select"></select>
      <span class="ds-badge"></span>
      <button class="ds-btn"></button>
      <div class="ds-popover"></div>
      <button class="ds-btn ds-btn--primary"></button>
      <button class="ds-btn ds-btn--primary hover"></button>
      <button class="ds-btn ds-btn--soft"></button>
      <button class="ds-btn ds-btn--soft hover"></button>
      <div class="ds-segment">
        <button aria-selected="false"></button>
        <button aria-selected="true"></button>
      </div>
    </div>
    <button class="ds-btn ds-btn--danger"></button>
    <button class="ds-btn ds-btn--danger hover"></button>
    <button class="ds-btn ds-btn--danger hover active"></button>`;
  const scrims = new Set<string>();
  for (const theme of ['light', 'dark']) {
    Object.assign(document.documentElement.dataset, { theme, themePreset: preset });
    document.documentElement.classList.toggle('dark', theme === 'dark');
    expect(style('html').backgroundImage).toBe('none');
    const paper = style('.ds-card').backgroundColor;
    const page = style('body').backgroundColor;
    const post = style('.post-row').backgroundColor;
    const activeKind = style('.wall-kinds [aria-current]');
    const idleKind = style('.wall-kinds a');
    expect(activeKind.fontSize).toBe(idleKind.fontSize);
    expect(activeKind.color).toBe(style('.entry').color);
    for (const control of [activeKind, idleKind, style('.ds-form-error'), style('.ds-state')]) {
      expect(contrast(control.color, control.backgroundColor, paper)).toBeGreaterThanOrEqual(4.5);
    }
    expect(style('.stream-list').backgroundColor).toBe(page);
    expect(style('.post-stream--feed .stream-list').backgroundColor).toBe(paper);
    expect(style('.post-row--feed').backgroundColor).toBe(paper);
    for (const selector of ['.post-stamp', '.post-summary', '.post-board', '.post-action']) {
      expect(contrast(style('.post-row--feed ' + selector).color, paper), `${theme} feed ${selector}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(post).not.toBe(page);
    if (theme === 'light') {
      expect(page).toBe('rgb(255, 255, 255)');
      expect(new Set(rgb(post)).size).toBe(1);
      expect(luminance(rgb(post))).toBeGreaterThan(0.85);
      expect(luminance(rgb(post))).toBeLessThan(0.9);
      expect(contrast(style('body').color, post)).toBeGreaterThanOrEqual(12);
    }
    for (const bg of [post, style('.post-row:last-child').backgroundColor]) {
      for (const selector of ['.post-stamp', '.pin-mark', '.post-action']) {
        expect(contrast(style(selector).color, bg), `${theme} ${selector} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(style('.ds-popover').backgroundColor).not.toBe(paper);
    expect(style('.ds-input.hover').backgroundColor).not.toBe(style('.ds-input').backgroundColor);
    for (const el of document.querySelectorAll('.post-row, .ds-card, .ds-card > *, .ds-segment > button, .ds-btn--danger')) {
      const css = getComputedStyle(el);
      // jsdom may include the implicit shadow color when serializing "none".
      expect(css.boxShadow, el.className).toMatch(/^(?:currentcolor )?none$/);
      for (const side of ['top', 'right', 'bottom', 'left']) {
        expect(parseFloat(css.getPropertyValue(`border-${side}-width`)) || 0, el.className).toBe(0);
      }
      if (el.matches('input, textarea, select, .ds-badge')) {
        expect(css.backgroundColor).not.toBe(paper);
        expect(contrast(css.color, css.backgroundColor, paper), `${theme} ${el.className}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    scrims.add(style('.me-hero-scrim').backgroundImage);
    for (const el of document.querySelectorAll('.md-code-wrap span')) {
      expect(contrast(getComputedStyle(el).color, style('.md-code-wrap').backgroundColor),
        `${theme} ${el.className}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const el of document.querySelectorAll('.t-button--theme-primary, .ds-btn, .ds-segment > button, .entry, .admin-link')) {
      const { color, backgroundColor } = getComputedStyle(el);
      const surface = getComputedStyle(el.parentElement!).backgroundColor;
      expect(contrast(color, backgroundColor, surface), `${theme} ${el.className}`).toBeGreaterThanOrEqual(4.5);
    }
    const selected = style('.ds-segment [aria-selected="true"]');
    const idle = style('.ds-segment [aria-selected="false"]');
    expect(selected.backgroundColor).toBe(getComputedStyle(document.querySelector('.ds-segment')!.parentElement!).backgroundColor);
    expect(Number(selected.fontWeight)).toBeGreaterThan(Number(idle.fontWeight));
    expect(contrast(style('.admin-switch i').backgroundColor, style('.admin-switch span').backgroundColor))
      .toBeGreaterThanOrEqual(3);
    if (preset !== 'default') {
      expect(style('.entry').color).toBe(style('.admin-link').color);
      expect(style('html').getPropertyValue('--ds-color-brand-strong'))
        .toBe(style('html').getPropertyValue('--ds-color-brand-hover'));
    }
  }
  expect(scrims.size).toBe(2);
});

it('keeps the gold check legible in each badge size', () => {
  app = createApp({ render: () => h('div', (['xs', 'sm', 'md'] as const)
    .map(size => h(VerifiedBadges, { size, isVerified: true }))) });
  app.mount(document.body.appendChild(document.createElement('div')));
  const badges = [...document.querySelectorAll('svg')];
  expect(badges.map(svg => svg.getAttribute('width'))).toEqual(['14', '16', '18']);
  for (const svg of badges) {
    const [bg, fg] = [...svg.querySelectorAll('path')].map(path => {
      const color = document.createElement('span').style;
      color.color = path.getAttribute('fill')!;
      return color.color;
    });
    expect(contrast(fg!, bg!)).toBeGreaterThanOrEqual(3);
  }
});

it('renders the latest route without waiting for animation frames in reduced motion', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const pinia = createPinia();
  useSiteStore(pinia).bootstrapped = true;
  const prefs = usePrefsStore(pinia);
  prefs.setPerfMode('high');
  prefs.setReduceMotion(true);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: ['/', '/next', '/last'].map(path => ({ path, component: { render: () => h('p', path) } })),
  });
  await router.push('/');
  app = createApp(Cardien);
  app.use(pinia).use(router).mount(document.body.appendChild(document.createElement('div')));
  try {
    for (const path of ['/next', '/last']) {
      await router.push(path);
      await nextTick();
      expect(document.querySelector('main')?.textContent).toBe(path);
      expect(document.querySelector('[class*="ds-page-"]')).toBeNull();
    }
  } finally {
    prefs.cleanupThemeListener();
  }
});
