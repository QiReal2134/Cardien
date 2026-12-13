<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { renderSafeMarkdown } from '@web/utils/markdown';

const props = defineProps<{ source: string }>();
const html = computed(() => renderSafeMarkdown(props.source));
const root = ref<HTMLElement>();

// Only overflowing code and tables need an extra keyboard stop. Re-measure when
// the editor splits, a sidebar changes width, or the published article reflows.
watch([root, html], ([el], _, cleanup) => {
  if (!el) return;
  for (const input of el.querySelectorAll('input[type="checkbox"]')) {
    input.setAttribute('aria-label', input.parentElement?.textContent?.trim().slice(0, 100) || '任务');
  }
  const regions = Array.from(el.querySelectorAll<HTMLElement>('pre, table'), node => {
    if (node.tagName === 'PRE') return node;
    const scroll = document.createElement('div');
    scroll.className = 'table-scroll';
    node.replaceWith(scroll);
    scroll.appendChild(node);
    return scroll;
  });
  if (!regions.length) return;

  const measure = () => {
    for (const region of regions) {
      if (region.scrollWidth > region.clientWidth) region.tabIndex = 0;
      else region.removeAttribute('tabindex');
    }
  };
  measure();
  if (typeof ResizeObserver === 'undefined') {
    window.addEventListener('resize', measure);
    cleanup(() => window.removeEventListener('resize', measure));
  } else {
    const observer = new ResizeObserver(measure);
    regions.forEach(region => observer.observe(region));
    cleanup(() => observer.disconnect());
  }
}, { flush: 'post' });
</script>

<template>
  <div ref="root" class="md-prose !text-base !leading-[1.8]" v-html="html" />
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
