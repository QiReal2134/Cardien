<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useSiteStore } from '@web/stores/site';
import CheckinHeroWidget from './CheckinHeroWidget.vue';
import PosterCarousel from './PosterCarousel.vue';
import IconSvg from './IconSvg.vue';

const site = useSiteStore();
const route = useRoute();
const desktop = useMediaQuery('(min-width: 1024px)');
const directory = computed(() => route.name === 'boards');
const home = computed(() => route.name === 'feed' && !String(route.query.q ?? '').trim());
const showPoster = computed(() => site.config.posterEnabled !== false &&
  Array.isArray(site.config.posterSlides) && site.config.posterSlides.some(slide => Boolean(slide?.url)));
const tools = [
  { to: '/game', icon: 'gamepad', label: '游戏' },
  { to: '/toys/transfer', icon: 'upload', label: '机房快传' },
  { to: '/toys/quiz', icon: 'users', label: '默契考验' },
  { to: '/toys/ama', icon: 'comment', label: '真心话挑战' },
] as const;

// Keep an article search or sort in place when switching boards.
function articles(block?: string) {
  const { sort, q } = route.query;
  return { path: '/articles', query: { block, sort: sort === 'hot' ? sort : undefined, q } };
}
</script>

<template>
  <div class="community" :class="{ 'community--directory': directory }">
    <nav v-if="!directory" aria-label="校园板块" class="side hidden xl:block">
      <RouterLink :to="articles()" class="entry"
        :aria-current-value="route.query.block ? 'false' : 'page'">
        <IconSvg name="article" :size="18" /> 全部帖子
      </RouterLink>
      <RouterLink to="/saved" class="entry"><IconSvg name="bookmark" :size="18" /> 我的收藏</RouterLink>
      <hr class="mt-3 border-[var(--ds-color-border)]" />
      <RouterLink to="/boards" class="entry mt-3 font-semibold">
        校园板块 <IconSvg name="chevron-right" :size="15" class="ml-auto" />
      </RouterLink>
      <RouterLink v-for="board in site.blocks" :key="board.id" :to="articles(board.slug)"
        :aria-current-value="route.query.block === board.slug ? 'page' : 'false'" class="entry">
        <span class="truncate">{{ board.name }}</span>
        <IconSvg v-if="board.isPrivate" name="lock" :size="14" />
        <span v-if="board.postCount != null" class="ml-auto text-xs tabular-nums text-[var(--ds-color-text-3)]">{{ board.postCount }} 帖</span>
      </RouterLink>
    </nav>

    <div class="min-w-0"><slot /></div>

    <aside v-if="desktop || home" class="side flex flex-col gap-4">
      <CheckinHeroWidget />
      <nav v-if="desktop" aria-label="游戏与玩具" class="ds-card p-3">
        <RouterLink to="/toys" class="entry font-semibold">
          游戏与玩具 <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
        <RouterLink v-for="item in tools" :key="item.to" :to="item.to" class="entry">
          <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-brand-text)]" />
          {{ item.label }}
        </RouterLink>
      </nav>
      <PosterCarousel v-if="showPoster" :slides="site.config.posterSlides" />
    </aside>
  </div>
</template>

<style scoped>
.community {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: 16px;
  max-width: 860px;
  margin-inline: auto;
}
.entry {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-inline: 12px;
  min-height: 42px;
  font-size: .9375rem;
  color: var(--ds-color-text-2);
  border-radius: var(--ds-radius-sm);
}
.entry:hover { color: var(--ds-color-brand-text); background: var(--ds-color-brand-soft); }
.entry[aria-current="page"] {
  color: var(--ds-color-brand-text);
  background: var(--ds-color-brand-soft);
  font-weight: 600;
}
@media (min-width: 1024px) {
  .community {
    --right: clamp(264px, 21vw, 312px);
    grid-template-columns: minmax(0, 1fr) var(--right);
    max-width: var(--ds-workspace-width);
    gap: clamp(20px, 2vw, 32px);
  }
  .side {
    position: sticky;
    top: 76px;
    min-width: 0;
    max-height: calc(100dvh - 92px);
    overflow-y: auto;
    scrollbar-width: thin;
  }
  .side > * { flex-shrink: 0; }
}
@media (min-width: 1280px) {
  .community:not(.community--directory) {
    grid-template-columns: clamp(200px, 16vw, 248px) minmax(0, 1fr) var(--right);
  }
}
</style>
