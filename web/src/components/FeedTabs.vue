<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { POST_KIND_LABELS, type PostKind } from '@shared/post-kind';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { DESKTOP_QUERY, useMediaQuery } from '@web/composables/useMediaQuery';
import { useSiteStore } from '@web/stores/site';
import IconSvg from './IconSvg.vue';

const props = defineProps<{ showSort: boolean; saved: boolean; feed?: boolean }>();
const emit = defineEmits<{ height: [pixels: number] }>();
const site = useSiteStore();
const { postKind, activeBlock, recommendEnabled, sortBy, selectBlock } = usePostNavigation();
const filters = ref<HTMLElement | null>(null);
const blockListRef = ref<HTMLElement | null>(null);
const route = useRoute();
const desktop = useMediaQuery(DESKTOP_QUERY);
const compact = computed(() => props.feed && !props.saved && !desktop.value && site.blocks.length > 0);
const boardName = computed(() => site.blocks.find(b => b.slug === activeBlock.value)?.name);
const boardToggle = ref<HTMLButtonElement>();
const boardsOpen = ref(false);

function closeBoards() {
  if (!boardsOpen.value) return;
  boardsOpen.value = false;
  boardToggle.value?.focus({ preventScroll: true });
}
function chooseBoard(slug: string) {
  closeBoards();
  selectBlock(slug);
}
watch([compact, () => route.fullPath], () => { boardsOpen.value = false; });

function tab(hot: boolean) {
  const query = { ...route.query };
  if (hot) query.sort = 'hot';
  else delete query.sort;
  return { path: route.path, query };
}
function byKind(kind?: PostKind) {
  const query = { ...route.query };
  if (kind) query.postKind = kind;
  else delete query.postKind;
  return { path: route.path, query };
}

// Only move the horizontal strip. scrollIntoView would also move the document.
function revealBlock() {
  const strip = blockListRef.value;
  const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!strip || !active || !strip.clientWidth) return;
  const left = active.offsetLeft - 8;
  const right = left + active.offsetWidth + 16;
  if (left < strip.scrollLeft) strip.scrollLeft = left;
  else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
}
watch([blockListRef, activeBlock, () => site.blocks, boardsOpen], revealBlock, { flush: 'post' });
watch([filters, blockListRef], ([el, strip], _, cleanup) => {
  if (!el || typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver(() => {
    emit('height', el.offsetHeight);
    revealBlock();
  });
  observer.observe(el);
  if (strip) observer.observe(strip);
  cleanup(() => observer.disconnect());
}, { flush: 'post' });
</script>

<template>
  <div ref="filters" class="wall-filters" :class="{ 'wall-filters--feed': feed }" @keydown.esc="closeBoards">
    <div class="wall-bar">
      <nav class="wall-kinds" aria-label="动态类型">
        <RouterLink :to="byKind()" :aria-current="!postKind ? 'page' : 'false'">全部</RouterLink>
        <RouterLink v-for="(label, kind) in POST_KIND_LABELS" :key="kind" :to="byKind(kind)"
          :aria-current="postKind === kind ? 'page' : 'false'">{{ label }}</RouterLink>
      </nav>
      <nav v-if="showSort && recommendEnabled" class="feed-tabs ds-segment" aria-label="帖子排序">
        <RouterLink :to="tab(false)" :aria-current="sortBy !== 'hot' ? 'page' : 'false'">最新</RouterLink>
        <RouterLink :to="tab(true)" :aria-current="sortBy === 'hot' ? 'page' : 'false'">热门</RouterLink>
      </nav>
      <RouterLink v-else-if="!saved && showSort" class="write-link"
        :to="{ path: '/compose', query: { block: activeBlock || undefined, postKind: postKind || 'article' } }">
        <IconSvg :name="postKind === 'moment' ? 'comment' : 'pen'" :size="16" />
        {{ postKind === 'moment' ? '发说说' : '写长文' }}
      </RouterLink>
      <button v-if="compact" ref="boardToggle" class="board-toggle" type="button"
        aria-controls="feed-boards" :aria-expanded="boardsOpen" :aria-label="'板块筛选，' + (boardName || '全部板块')"
        @click="boardsOpen = !boardsOpen">
        <span class="truncate">{{ boardName || '板块' }}</span><IconSvg name="chevron-right" :size="14" />
      </button>
    </div>
    <div v-if="!saved && site.blocks.length" v-show="!compact || boardsOpen" id="feed-boards" class="xl:hidden">
      <div ref="blockListRef" role="group" aria-label="板块筛选" class="board-strip no-scrollbar">
        <button type="button" :aria-pressed="!activeBlock" @click="chooseBoard('')">全部板块</button>
        <button v-for="b in site.blocks" :key="b.id" type="button" :aria-pressed="activeBlock === b.slug"
          :title="b.name" @click="chooseBoard(b.slug)">
          <IconSvg v-if="b.isPrivate" name="lock" :size="13" />
          <span class="truncate">{{ b.name }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.wall-filters {
  position: sticky;
  top: var(--ds-topbar);
  z-index: 12;
  background: var(--ds-color-surface);
}
.wall-bar, .wall-kinds, .wall-kinds a, .write-link { display: flex; align-items: center; }
.wall-bar {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0 var(--ds-space-2);
  padding: var(--ds-space-2) var(--stream-gutter);
}
.wall-kinds { gap: var(--ds-space-3); margin-inline-start: -6px; }
.wall-kinds a, .write-link {
  justify-content: center;
  min-height: var(--ds-control-touch);
  min-width: var(--ds-control-touch);
  color: var(--ds-color-text-3);
  text-decoration: none;
  white-space: nowrap;
  transition: color var(--dur-fast) var(--ds-ease);
}
.wall-kinds a { position: relative; font-size: var(--ds-text-md); }
.wall-kinds a:hover { color: var(--ds-color-brand-text); }
.wall-kinds a[aria-current="page"] {
  color: var(--ds-color-brand-strong);
  font-weight: var(--td-font-weight-semibold);
}
.wall-kinds a[aria-current="page"]::after {
  content: '';
  position: absolute;
  inset-block-end: var(--ds-space-1);
  width: 1.25em;
  height: 3px;
  border-radius: var(--ds-radius-pill);
  background: var(--ds-color-indicator);
}
.write-link { gap: 6px; color: var(--ds-color-brand-text); font-weight: var(--td-font-weight-medium); font-size: var(--ds-text-sm); }
.write-link:hover { color: var(--ds-color-brand-strong); }
.feed-tabs { flex: none; }
@media (width < 48rem) {
  .wall-bar { padding: var(--ds-space-1) calc(var(--ds-space-3) + var(--stream-gutter)) 0; }
  .wall-kinds { gap: var(--ds-space-2); }
}
@media (max-width: 374px) {
  .wall-kinds { gap: 2px; }
  .feed-tabs a { padding-inline: 6px; }
}
.board-strip {
  display: flex;
  align-items: center;
  position: relative;
  gap: 4px;
  padding-inline: calc(var(--stream-gutter) - 10px);
  padding-bottom: var(--ds-space-1);
  overflow-x: auto;
  overscroll-behavior-inline: contain;
  background: var(--ds-color-surface);
}
@media (width < 48rem) {
  .board-strip { padding-inline: calc(var(--ds-space-3) + var(--stream-gutter) - 10px); }
}
.board-strip button {
  position: relative;
  isolation: isolate;
  display: inline-flex;
  gap: 4px;
  padding-inline: 10px;
  justify-content: center;
  align-items: center;
  min-height: var(--ds-control-touch);
  min-width: var(--ds-control-touch);
  flex: none;
  font-size: var(--ds-text-sm);
  white-space: nowrap;
  cursor: pointer;
  color: var(--ds-color-text-3);
}
.board-strip button { max-width: min(70%, 18em); }
.board-strip button:focus-visible { outline-offset: -3px; }
.board-strip button:hover { color: var(--ds-color-brand-text); }
.board-strip button[aria-pressed="true"] {
  font-weight: var(--td-font-weight-semibold);
  color: var(--ds-color-brand-strong);
}
.board-strip button[aria-pressed="true"]::after {
  content: '';
  position: absolute;
  inset: 7px 0;
  border-radius: var(--ds-radius-control);
  background: var(--ds-color-brand-soft);
  z-index: -1;
}
.wall-filters--feed { border-bottom: 1px solid var(--ds-color-border); }
.wall-filters--feed .wall-bar { padding: var(--ds-space-1) var(--stream-gutter); }
.wall-filters--feed .wall-kinds { margin-inline-end: auto; }
.wall-filters--feed .board-strip { padding-inline: calc(var(--stream-gutter) - 10px); }
/* Draw the selected background inside the full touch target. */
.wall-filters--feed .feed-tabs {
  gap: 0;
  background: transparent;
  padding: 0;
}
.wall-filters--feed .feed-tabs a {
  position: relative;
  min-width: var(--ds-control-touch);
  min-height: var(--ds-control-touch);
  padding-inline: var(--ds-space-3);
  background: transparent;
  text-decoration: none;
}
.wall-filters--feed .feed-tabs a[aria-current="page"]::before {
  content: '';
  position: absolute;
  inset: 6px 0;
  z-index: -1;
  background: var(--ds-color-brand-soft);
  border-radius: var(--ds-radius-control);
}
.wall-filters--feed .feed-tabs a:hover, .board-toggle:hover { color: var(--ds-color-brand-text); }
.board-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: var(--ds-control-touch);
  min-height: var(--ds-control-touch);
  max-width: min(32vw, 9em);
  color: var(--ds-color-text-2);
  font-size: var(--ds-text-sm);
  cursor: pointer;
}
.board-toggle svg { flex: none; transform: rotate(90deg); }
.write-link + .board-toggle { margin-inline-start: var(--ds-space-2); }
.board-toggle[aria-expanded="true"] { color: var(--ds-color-brand-text); }
.board-toggle[aria-expanded="true"] svg { transform: rotate(-90deg); }
@media (width < 48rem) {
  .wall-filters--feed .feed-tabs a { padding-inline: var(--ds-space-2); }
}
@media (forced-colors: active) {
  .wall-kinds a[aria-current="page"], .board-strip button[aria-pressed="true"] {
    text-decoration: underline;
  }
}
</style>
