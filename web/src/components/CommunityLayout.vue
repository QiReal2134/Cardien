<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useSiteStore } from '@web/stores/site';
import { CheckinHeroWidget } from '@web/installed';
import PosterCarousel from './PosterCarousel.vue';
import IconSvg, { type IconName } from './IconSvg.vue';

const site = useSiteStore();
const route = useRoute();
const desktop = useMediaQuery('(min-width: 1024px)');
const wide = useMediaQuery('(min-width: 1280px)');
const directory = computed(() => route.name === 'boards');
const home = computed(() => route.name === 'feed' && !String(route.query.q ?? '').trim());
const checkinEnabled = computed(() => isPluginEnabled(site.config, 'checkin'));
const gameEnabled = computed(() => isPluginEnabled(site.config, 'game'));
const toysEnabled = computed(() => isPluginEnabled(site.config, 'toys'));
const posters = computed(() => {
  const { posterEnabled, posterSlides } = site.config;
  if (posterEnabled === false || !Array.isArray(posterSlides)) return [];
  return posterSlides.filter(slide => slide?.url &&
    (directory.value || slide.url !== '/poster-default.png' || slide.link));
});

const visibleTools = computed<Array<{ to: string; icon: IconName; label: string }>>(() => {
  const list: Array<{ to: string; icon: IconName; label: string }> = [];
  if (gameEnabled.value) {
    list.push({ to: '/game', icon: 'gamepad', label: '游戏' });
  }
  if (toysEnabled.value) {
    list.push(
      { to: '/toys/transfer', icon: 'upload', label: '极速快传' },
      { to: '/toys/quiz', icon: 'users', label: '默契考验' },
      { to: '/toys/ama', icon: 'comment', label: '真心话挑战' },
    );
  }
  return list;
});

const showTools = computed(() => wide.value && directory.value && visibleTools.value.length > 0);
const toolsLabel = computed(() =>
  gameEnabled.value && toysEnabled.value ? '游戏与小工具' : gameEnabled.value ? '游戏' : '小工具'
);
const showAside = computed(() =>
  (wide.value || home.value) && (checkinEnabled.value || showTools.value || posters.value.length > 0)
);

// Keep an article search or sort in place when switching boards.
function articles(block?: string) {
  const { sort, q } = route.query;
  return { path: '/articles', query: { block, sort: sort === 'hot' && isPluginEnabled(site.config, 'recommend') ? sort : undefined, q } };
}
</script>

<template>
  <div v-if="site.config.siteMode === 'blog'" class="blog-reading"><slot /></div>
  <div v-else class="community" :class="{ 'community--with-aside': wide && showAside }">
    <div v-if="desktop" class="community-nav">
      <nav aria-label="主要导航">
        <RouterLink to="/" class="entry"><IconSvg name="home" :size="18" /> 首页</RouterLink>
        <RouterLink to="/messages" class="entry">
          <IconSvg name="mail" :size="18" /> 私信
          <span v-if="site.unreadMessages" class="ml-auto text-xs tabular-nums text-[var(--ds-color-danger)]">
            {{ site.unreadMessages > 99 ? '99+' : site.unreadMessages }}
          </span>
        </RouterLink>
        <RouterLink to="/saved" class="entry"><IconSvg name="bookmark" :size="18" /> 收藏</RouterLink>
        <RouterLink to="/boards" class="entry section-link">
          板块 <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
      </nav>
      <nav v-if="!directory" aria-label="板块">
        <RouterLink v-if="route.name === 'articles'" :to="articles()" class="entry board"
          :aria-current-value="route.query.block ? 'false' : 'page'">
          <IconSvg name="article" :size="16" /> 全部帖子
        </RouterLink>
        <RouterLink v-for="board in site.blocks" :key="board.id" :to="articles(board.slug)"
          :aria-current-value="route.query.block === board.slug ? 'page' : 'false'" class="entry board">
          <IconSvg v-if="board.isPrivate" name="lock" :size="16" />
          <span v-else aria-hidden="true" class="hash" />
          <span class="truncate">{{ board.name }}</span>
          <span v-if="board.postCount != null" class="ml-auto text-xs tabular-nums text-[var(--ds-color-text-3)]">{{ board.postCount }}<span class="sr-only"> 帖</span></span>
        </RouterLink>
      </nav>
      <footer class="nav-legal">
        <RouterLink to="/privacy">隐私政策</RouterLink>
        <RouterLink to="/guidelines">社区公约</RouterLink>
      </footer>
    </div>

    <div class="min-w-0"><slot /></div>

    <aside v-if="showAside" class="side flex flex-col gap-4">
      <CheckinHeroWidget v-if="checkinEnabled" />
      <nav v-if="showTools" :aria-label="toolsLabel" class="tools">
        <RouterLink v-if="toysEnabled" to="/toys" class="entry font-semibold">
          {{ toolsLabel }} <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
        <RouterLink v-for="item in visibleTools" :key="item.to" :to="item.to" class="entry">
          <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-muted)]" />
          {{ item.label }}
        </RouterLink>
      </nav>
      <PosterCarousel v-if="posters.length" :slides="posters" />
    </aside>
  </div>
</template>

<style scoped>
.blog-reading { max-width: 46rem; margin-inline: auto; }
.community {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: 20px;
  max-width: var(--reading-width);
  margin-inline: auto;
}
.community-nav {
  position: fixed;
  inset: var(--ds-topbar) auto 0 0;
  width: var(--nav-width);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 16px 12px;
  border-right: 1px solid var(--ds-color-border);
  background: var(--ds-color-surface-soft);
}
.entry {
  display: flex;
  align-items: center;
  gap: 11px;
  padding-inline: 12px;
  min-height: 40px;
  font-size: var(--ds-text-sm);
  color: var(--ds-color-text);
  border-radius: 9px;
  text-decoration: none;
}
.entry:hover {
  background: color-mix(in srgb, var(--ds-color-text) 5%, transparent);
}
.entry[aria-current="page"] {
  background: color-mix(in srgb, var(--ds-color-text) 8%, transparent);
  font-weight: 600;
}
.section-link {
  margin-top: 22px;
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.board { color: var(--ds-color-text-2); min-height: 38px; }
.hash::before { content: '#'; }
.hash { flex: 0 0 18px; color: var(--ds-color-muted); text-align: center; font-size: 1rem; }
.nav-legal {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: auto;
  padding: 24px 12px 4px;
  font-size: .75rem;
  color: var(--ds-color-muted);
}
.nav-legal a:hover { color: var(--ds-color-text); }
.community--with-aside {
  grid-template-columns: minmax(0, 1fr) 256px;
  gap: 48px;
}
.community--with-aside .side {
  position: sticky;
  top: 72px;
  min-width: 0;
  max-height: calc(100dvh - 92px);
  overflow-y: auto;
  scrollbar-width: thin;
}
.side > * { flex-shrink: 0; }
.tools { padding-block: 4px; }
</style>
