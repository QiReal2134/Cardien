<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { renderSafeMarkdown } from '@web/utils/markdown';
import {
  highlightCodeElement,
  renderMathInContainer,
  renderMermaidToSvgElement,
} from '@web/utils/rich-render';

const props = defineProps<{ source: string }>();
const html = computed(() => renderSafeMarkdown(props.source));
const root = ref<HTMLElement>();

const linkPreviewCache = new Map<string, { title: string; description: string; image: string; hostname: string }>();

async function copyCodeText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand when clipboard API is denied or unavailable
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

async function hydrateLinkCard(anchor: HTMLAnchorElement, url: string) {
  let info = linkPreviewCache.get(url);
  if (!info) {
    try {
      const res = await fetch(`/api/link-preview?url=${encodeURIComponent(url)}`);
      if (!res.ok) return;
      const json = (await res.json()) as { success?: boolean; data?: { title?: string; description?: string; image?: string; hostname?: string } };
      if (!json?.success || !json.data?.title) return;
      info = {
        title: json.data.title,
        description: json.data.description || '',
        image: json.data.image || '',
        hostname: json.data.hostname || new URL(url).hostname,
      };
      linkPreviewCache.set(url, info);
    } catch {
      return;
    }
  }
  if (!anchor.isConnected) return;
  const card = document.createElement('a');
  card.className = 'md-link-card';
  card.href = url;
  card.target = '_blank';
  card.rel = 'noopener noreferrer';

  const body = document.createElement('span');
  body.className = 'md-link-card-body';
  const titleEl = document.createElement('strong');
  titleEl.textContent = info.title;
  const descEl = document.createElement('span');
  descEl.className = 'md-link-card-desc';
  descEl.textContent = info.description || info.hostname;
  const hostEl = document.createElement('span');
  hostEl.className = 'md-link-card-host';
  hostEl.textContent = info.hostname;
  body.append(titleEl, descEl, hostEl);
  card.appendChild(body);

  if (info.image && /^https?:\/\//i.test(info.image)) {
    const img = document.createElement('img');
    img.src = info.image;
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.className = 'md-link-card-thumb';
    card.appendChild(img);
  }
  anchor.replaceWith(card);
}

watch([root, html], ([el], _, cleanup) => {
  if (!el) return;
  let cancelled = false;

  for (const input of el.querySelectorAll('input[type="checkbox"]')) {
    input.setAttribute('aria-label', input.parentElement?.textContent?.trim().slice(0, 100) || '任务');
  }

  // 1. Code blocks: Mermaid diagram or syntax highlighting + copy button
  const preList = Array.from(el.querySelectorAll<HTMLElement>('pre'));
  for (const pre of preList) {
    const code = pre.querySelector('code');
    if (!code) continue;
    const langMatch = /(?:^|\s)language-([a-z0-9_-]+)/i.exec(code.className || '');
    const lang = (langMatch?.[1] || '').toLowerCase();
    const rawCode = code.textContent || '';

    if (lang === 'mermaid') {
      const svg = renderMermaidToSvgElement(rawCode);
      if (svg) {
        const box = document.createElement('div');
        box.className = 'md-mermaid-box';
        const bar = document.createElement('div');
        bar.className = 'md-code-bar';
        const tag = document.createElement('span');
        tag.textContent = 'Mermaid';
        bar.appendChild(tag);
        box.append(bar, svg);
        pre.replaceWith(box);
        continue;
      }
    }

    highlightCodeElement(code, lang);
    const wrap = document.createElement('div');
    wrap.className = 'md-code-wrap';
    const bar = document.createElement('div');
    bar.className = 'md-code-bar';
    const langTag = document.createElement('span');
    langTag.textContent = lang || 'code';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'md-code-copy';
    copyBtn.textContent = '复制';
    let resetTimer = 0;
    copyBtn.addEventListener('click', () => {
      void copyCodeText(rawCode).then((ok) => {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = ok ? '已复制' : '复制失败';
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = '复制';
        }, 1600);
      });
    });
    bar.append(langTag, copyBtn);
    pre.replaceWith(wrap);
    wrap.append(bar, pre);
  }

  // 2. TeX Math ($...$ / $$...$$)
  renderMathInContainer(el);

  // 3. Standalone external link cards ([card](https://...) or standalone paragraph URL)
  const paragraphs = Array.from(el.querySelectorAll<HTMLElement>('p'));
  for (const p of paragraphs) {
    if (p.children.length === 1 && p.firstElementChild?.tagName === 'A' && p.textContent?.trim() === p.firstElementChild.textContent?.trim()) {
      const a = p.firstElementChild as HTMLAnchorElement;
      const href = a.getAttribute('href') || '';
      const label = (a.textContent || '').trim();
      if (/^https?:\/\//i.test(href) && (label === href || label.toLowerCase() === 'card')) {
        void Promise.resolve().then(() => {
          if (!cancelled) void hydrateLinkCard(a, href);
        });
      }
    }
  }

  // 4. Table & Pre horizontal keyboard focus regions
  const regions = Array.from(el.querySelectorAll<HTMLElement>('pre, table'), (node) => {
    if (node.tagName === 'PRE') return node;
    const scroll = document.createElement('div');
    scroll.className = 'table-scroll';
    node.replaceWith(scroll);
    scroll.appendChild(node);
    return scroll;
  });

  if (!regions.length) {
    cleanup(() => { cancelled = true; });
    return;
  }

  const measure = () => {
    for (const region of regions) {
      if (region.scrollWidth > region.clientWidth) region.tabIndex = 0;
      else region.removeAttribute('tabindex');
    }
  };
  measure();
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', measure);
    cleanup(() => {
      cancelled = true;
      window.removeEventListener('resize', measure);
    });
  } else {
    const observer = new ResizeObserver(measure);
    regions.forEach((region) => observer.observe(region));
    cleanup(() => {
      cancelled = true;
      observer.disconnect();
    });
  }
}, { flush: 'post' });
</script>

<template>
  <div ref="root" class="md-prose" v-html="html" />
</template>

<style scoped>
.md-prose :deep(.table-scroll) { overflow-x: auto; margin: .9em 0; }
.md-prose :deep(table) { margin: 0; }
.md-prose :deep(:is(th, td)) { min-width: 6em; vertical-align: top; }
.md-prose :deep(:is(.table-scroll, pre):focus-visible) { outline-offset: -2px; }
.md-prose :deep(li:has(> input[type="checkbox"]:first-child)),
.md-prose :deep(li:has(> p:first-child > input[type="checkbox"]:first-child)) { list-style: none; }
.md-prose :deep(li input[type="checkbox"]:first-child) {
  width: 1em;
  height: 1em;
  margin: 0 .25em 0 -1.45em;
  vertical-align: -.12em;
}

/* Code Highlighting & Copy Header */
.md-prose :deep(.md-code-wrap),
.md-prose :deep(.md-mermaid-box) {
  margin: 1em 0;
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-surface-soft);
  overflow: hidden;
}
.md-prose :deep(.md-code-wrap pre) {
  margin: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}
.md-prose :deep(.md-code-bar) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 6px 2px 12px;
  gap: 8px;
  overflow-wrap: anywhere;
  font: 600 .75rem/1 var(--ds-mono);
  color: var(--ds-color-text-3);
  border-bottom: 1px solid var(--ds-color-border);
  text-transform: uppercase;
}
.md-prose :deep(.md-code-copy) {
  font: var(--td-font-weight-medium) var(--ds-text-xs)/1.4 var(--ds-font);
  color: var(--ds-color-brand-strong);
  min-height: var(--ds-control-sm);
  flex: none;
  cursor: pointer;
  padding: 3px 8px;
  border-radius: var(--ds-radius-sm);
}
.md-prose :deep(.md-code-copy:hover) { background: var(--ds-color-brand-soft); }
@media (width < 48rem) {
  .md-prose :deep(.md-code-copy) { min-width: var(--ds-control-touch); min-height: var(--ds-control-touch); }
}
.md-prose :deep(.hl-kw) { color: var(--ds-code-keyword); font-weight: 600; }
.md-prose :deep(.hl-str) { color: var(--ds-code-string); }
.md-prose :deep(.hl-num) { color: var(--ds-code-number); }
.md-prose :deep(.hl-cmt) { color: var(--ds-color-muted); font-style: italic; }

/* TeX Math */
.md-prose :deep(.md-tex) { font-family: 'Cambria Math', 'Times New Roman', serif; }
.md-prose :deep(.md-tex-block) {
  margin: 1em 0;
  padding: 12px 16px;
  text-align: center;
  font-size: 1.125rem;
  background: var(--ds-color-surface-soft);
  border-radius: var(--ds-radius-md);
  overflow-x: auto;
}
.md-prose :deep(.md-tex-frac) {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  vertical-align: middle;
  margin-inline: 2px;
  font-size: .88em;
  line-height: 1.15;
}
.md-prose :deep(.md-tex-num) { border-bottom: 1px solid currentColor; padding: 0 3px 1px; }
.md-prose :deep(.md-tex-den) { padding: 1px 3px 0; }
.md-prose :deep(.md-tex-sqrt-body) { border-top: 1px solid currentColor; padding-inline: 2px; }

/* Mermaid SVG */
.md-prose :deep(.md-mermaid-svg) { display: block; max-height: 420px; padding: 12px; color: var(--ds-color-text); }
.md-prose :deep(.mm-node) { fill: var(--ds-color-surface); stroke: var(--ds-color-brand); stroke-width: 1.5; }
.md-prose :deep(.mm-text) { fill: var(--ds-color-text); font-size: 13px; font-family: var(--ds-font); }
.md-prose :deep(.mm-edge) { stroke: var(--ds-color-text-3); stroke-width: 1.5; }
.md-prose :deep(.mm-lifeline) { stroke: var(--ds-color-border-hover); stroke-dasharray: 4 4; }
.md-prose :deep(.mm-edge-label) { fill: var(--ds-color-text-2); font-size: 11px; }

/* Link Preview Card */
.md-prose :deep(.md-link-card) {
  display: flex;
  align-items: stretch;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--ds-color-border);
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-surface);
  text-decoration: none;
  color: inherit;
}
.md-prose :deep(.md-link-card:hover) { border-color: var(--ds-color-brand); }
.md-prose :deep(.md-link-card-body) { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
.md-prose :deep(.md-link-card-body strong) { font-size: .9375rem; color: var(--ds-color-text); }
.md-prose :deep(.md-link-card-desc) { font-size: .8125rem; color: var(--ds-color-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.md-prose :deep(.md-link-card-host) { font-size: .75rem; color: var(--ds-color-brand-text); }
.md-prose :deep(.md-link-card-thumb) { width: 88px; height: 64px; object-fit: cover; border-radius: var(--ds-radius-sm); flex: none; }

@media (forced-colors: none) {
  .md-prose :deep(input[type="checkbox"]) {
    appearance: none;
    border: 1.5px solid var(--ds-color-muted);
    border-radius: 3px;
  }
  .md-prose :deep(input[type="checkbox"]:checked) {
    background: var(--ds-color-brand);
    border-color: var(--ds-color-brand);
  }
  .md-prose :deep(input[type="checkbox"]:checked::before) {
    content: '';
    display: block;
    width: .32em;
    height: .58em;
    margin: .06em auto;
    transform: rotate(45deg);
    border: solid var(--ds-color-on-brand);
    border-width: 0 2px 2px 0;
  }
}
</style>
