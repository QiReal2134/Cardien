<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { renderSafeMarkdown } from '@web/utils/markdown';
import privacy from '../../../docs/privacy-policy.md?raw';
import guidelines from '../../../docs/community-guidelines.md?raw';

const props = defineProps<{ doc: 'privacy' | 'guidelines'; compact?: boolean }>();
const root = ref<HTMLElement | null>(null);
const active = ref(0);
let headings: HTMLElement[] = [];

// Both entry points use the checked-in text, including dates and section numbers.
const documentText = computed(() => {
  const source = props.doc === 'privacy' ? privacy : guidelines;
  const [intro = '', ...sections] = source.replace(/\r\n/g, '\n').split(/^## /m);
  const [heading = '', meta = '', ...lead] = intro.trim().split(/\n\n+/);
  return {
    title: heading.replace(/^# /, ''),
    meta: meta.split('\n').map(renderSafeMarkdown),
    lead: renderSafeMarkdown(lead.join('\n\n')),
    sections: sections.map(section => {
      const [title, ...body] = section.split('\n');
      return { title, html: renderSafeMarkdown(body.join('\n')) };
    }),
  };
});

function jump(index: number) {
  const heading = root.value?.querySelectorAll<HTMLElement>('[data-chapter]')[index];
  if (!heading) return;
  active.value = index;
  heading.focus({ preventScroll: true });
  heading.scrollIntoView({ block: 'start' });
}

function chooseSection(event: Event) {
  const select = event.target as HTMLSelectElement;
  jump(select.selectedIndex - 1);
  select.selectedIndex = 0;
}

function syncChapter() {
  if (!headings.length) return;
  const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  if (atEnd) {
    // Several short chapters can share the same final scroll position.
    const selected = headings[active.value];
    if (selected && selected === document.activeElement && selected.getBoundingClientRect().top >= 0) return;
    active.value = headings.length - 1;
    return;
  }
  const threshold = (parseFloat(getComputedStyle(headings[0]!).scrollMarginTop) || 84) + 16;
  let current = 0;
  headings.forEach((heading, i) => {
    if (heading.getBoundingClientRect().top <= threshold) current = i;
  });
  active.value = current;
}
watch([root, () => props.doc, () => props.compact], ([el], _, cleanup) => {
  if (!el) return;
  // Only horizontally scrolling tables need a separate stop in the tab order.
  const tables = el.querySelectorAll<HTMLTableElement>('.legal-body table');
  const updateTables = () => {
    for (const table of tables) {
      if (table.scrollWidth > table.clientWidth) table.tabIndex = 0;
      else table.removeAttribute('tabindex');
    }
  };
  updateTables();
  const observer = typeof ResizeObserver !== 'undefined' && tables.length
    ? new ResizeObserver(updateTables) : null;
  if (observer) tables.forEach(table => observer.observe(table));
  else if (tables.length) window.addEventListener('resize', updateTables);

  if (!props.compact) {
    headings = Array.from(el.querySelectorAll<HTMLElement>('[data-chapter]'));
    syncChapter();
    window.addEventListener('scroll', syncChapter, { passive: true });
  }
  cleanup(() => {
    observer?.disconnect();
    window.removeEventListener('resize', updateTables);
    window.removeEventListener('scroll', syncChapter);
  });
}, { flush: 'post' });
</script>

<template>
  <div ref="root" class="legal" :class="{ compact, guidelines: doc === 'guidelines' }">
    <nav v-if="!compact" aria-label="章节目录" class="chapters">
      <p class="px-3 pb-2 font-semibold">{{ documentText.title }}</p>
      <button v-for="(section, i) in documentText.sections" :key="i" type="button"
        :aria-current="i === active ? 'location' : undefined" @click="jump(i)">
        {{ section.title }}
      </button>
    </nav>
    <article class="legal-paper" :class="{ 'ds-card ds-mobile-flat': !compact }">
      <header>
        <component :is="compact ? 'h2' : 'h1'" class="font-semibold">{{ documentText.title }}</component>
        <label class="chapter-select">
          目录
          <select aria-label="跳转章节" @change="chooseSection">
            <option disabled selected>目录</option>
            <option v-for="(section, i) in documentText.sections" :key="i">{{ section.title }}</option>
          </select>
        </label>
        <slot />
      </header>
      <div class="legal-body md-prose">
        <div class="metadata">
          <div v-for="(line, i) in documentText.meta" :key="i" v-html="line" />
        </div>
        <div v-html="documentText.lead" />
        <section v-for="(section, i) in documentText.sections" :key="i">
          <h2 tabindex="-1" data-chapter>{{ section.title }}</h2>
          <div v-html="section.html" />
        </section>
      </div>
    </article>
  </div>
</template>

<style scoped>
.legal { max-width: 860px; margin-inline: auto; }
.legal-paper { min-width: 0; --inset: clamp(20px, 3vw, 44px); }
header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 22px var(--inset) 0;
  font-size: 1.5rem;
}
.chapters { display: none; }
.chapter-select {
  position: relative;
  margin-left: auto;
  min-width: 44px;
  line-height: 44px;
  text-align: center;
  font-size: .9375rem;
  color: var(--ds-color-brand-text);
}
.chapter-select select {
  position: absolute;
  inset: 0;
  width: 100%;
  opacity: 0;
  cursor: pointer;
}
.chapter-select:has(select:focus-visible) { outline: 2px solid var(--ds-color-focus); }
.legal-body { padding: 8px var(--inset) 32px; font-size: var(--ds-text-md); line-height: var(--ds-leading-reading); }
.metadata {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 18px;
  margin-bottom: 20px;
  font-size: .8125rem;
  color: var(--ds-color-text-3);
}
.metadata :deep(p) { margin: 0; }
.metadata :deep(strong) { font-weight: 400; }
.legal-body :deep(blockquote) {
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--ds-color-text-2);
}
.legal-body :deep(hr) { margin: 1.5rem 0; }
.legal-body h2 { scroll-margin-top: 84px; }
.legal-body :deep(table) {
  display: block;
  overflow-x: auto;
  font-size: .90625rem;
  line-height: 1.65;
}
.legal-body :deep(table:focus-visible) { outline-offset: -2px; }
.legal-body :deep(:is(th, td)) { padding: 10px 12px; vertical-align: top; min-width: 7em; }
.legal-body :deep(:is(th, td):last-child) { width: 100%; min-width: 13em; }
.guidelines .legal-body :deep(blockquote) {
  border-inline-start: 3px solid var(--ds-color-indicator);
  padding-inline-start: 16px;
  color: var(--ds-color-text);
}
.guidelines section + section {
  border-top: 1px solid var(--ds-color-border);
  margin-top: 1.5em;
}
.guidelines section :deep(strong) { color: var(--ds-color-text); font-weight: 600; }
.guidelines section :deep(li + li) { margin-top: .55em; }
.guidelines section :deep(li::marker) { color: var(--ds-color-brand-text); }
.guidelines .legal-body :deep(:is(th, td):last-child) { min-width: 0; }
.compact .legal-paper { --inset: 24px; }
.compact header {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--ds-color-surface-elevated);
  border-bottom: 1px solid var(--ds-color-border);
  padding: 6px 12px 6px var(--inset);
  font-size: 1.0625rem;
}
.compact .legal-body { padding-top: 16px; font-size: .9375rem; }
.compact h2 { scroll-margin-top: 68px; }
@media (min-width: 1024px) {
  .legal:not(.compact) {
    display: grid;
    grid-template-columns: 264px minmax(0, 1fr);
    gap: 32px;
    max-width: 1180px;
    align-items: start;
  }
  .chapters {
    display: grid;
    position: sticky;
    top: 76px;
    max-height: calc(100dvh - 96px);
    overflow-y: auto;
    font-size: .9375rem;
    padding-top: 10px;
  }
  .chapters button {
    padding: 10px 12px;
    border-radius: var(--ds-radius-sm);
    text-align: left;
    cursor: pointer;
    color: var(--ds-color-text-2);
  }
  .chapters button:hover, .chapters [aria-current] {
    color: var(--ds-color-brand-strong);
    background: var(--ds-color-brand-soft);
  }
  .chapters [aria-current] { font-weight: 600; }
  .legal:not(.compact) .chapter-select { display: none; }
}
@media (max-width: 767px) {
  .legal .legal-paper { --inset: 16px; }
  .legal:not(.compact) header {
    position: sticky;
    top: 56px;
    z-index: 1;
    background: var(--ds-color-surface);
    border-bottom: 1px solid var(--ds-color-border);
  }
  .legal:not(.compact) h2 { scroll-margin-top: 124px; }
  header { font-size: 1.25rem; padding-top: 8px; }
  .legal-body { font-size: .9375rem; padding-bottom: calc(24px + env(safe-area-inset-bottom)); }
  .metadata { display: grid; grid-template-columns: auto 1fr; gap: 0 14px; }
  .metadata > :last-child { grid-column: 2; }
}
</style>
