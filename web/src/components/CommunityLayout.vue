<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { api } from '@web/api/client';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useHomePosters } from '@web/composables/useHomePosters';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useSiteStore } from '@web/stores/site';
import { CheckinHeroWidget, extensionRoutes, getVisiblePlayLinks } from '@web/installed';
import MarkdownBody from './MarkdownBody.vue';
import PosterCarousel from './PosterCarousel.vue';
import IconSvg, { type IconName } from './IconSvg.vue';

const site = useSiteStore();
const route = useRoute();
const { desktop, posters } = useHomePosters();
const wide = useMediaQuery('(min-width: 1280px)');
const directory = computed(() => route.name === 'boards');
const home = computed(() => route.name === 'feed' && !String(route.query.q ?? '').trim());
const checkinEnabled = computed(() => isPluginEnabled(site.config, 'checkin'));
const gameEnabled = computed(() => isPluginEnabled(site.config, 'game'));
const toysEnabled = computed(() => isPluginEnabled(site.config, 'toys'));
const showPoster = computed(() => desktop.value && home.value && posters.value.length > 0);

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
    if (extensionRoutes.some(record => record.name === 'toys-christmas')) {
      list.push({ to: '/toys/christmas', icon: 'comment', label: '圣诞树留言箱' });
    }
  }
  return list;
});

const sidebarWidgets = ref<Array<{ id: string; title: string; content: string }>>([]);
onMounted(() => {
  if (typeof api.listWidgets === 'function') {
    void api.listWidgets().then((res) => {
      sidebarWidgets.value = (res.widgets || []).filter((w) => w.slot === 'sidebar' && w.content?.trim());
    }).catch(() => {});
  }
});

const showTools = computed(() => wide.value && directory.value && visibleTools.value.length > 0);
const toolsLabel = computed(() =>
  gameEnabled.value && toysEnabled.value ? '游戏与小工具' : gameEnabled.value ? '游戏' : '小工具'
);
const showAside = computed(() =>
  (desktop.value || home.value) && (checkinEnabled.value || showTools.value || showPoster.value || sidebarWidgets.value.length > 0)
);

const { articles, activeBlock } = usePostNavigation();
const shortcuts = computed(() => showTools.value ? [] : getVisiblePlayLinks(site.config));
</script>

<template>
  <div v-if="site.config.siteMode === 'blog'" class="blog-reading"><slot /></div>
  <div v-else class="community" :class="{ 'community--with-aside': desktop && showAside }">
    <div v-if="wide" class="community-nav">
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
          <IconSvg name="grid" :size="18" /> 板块 <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
      </nav>
      <nav v-if="!directory" aria-label="板块">
        <RouterLink v-if="route.name === 'articles'" :to="articles()" class="entry board"
          :aria-current="activeBlock ? 'false' : 'page'">
          <IconSvg name="article" :size="16" /> 全部帖子
        </RouterLink>
        <RouterLink v-for="board in site.blocks" :key="board.id" :to="articles(board.slug)"
          :aria-current="activeBlock === board.slug ? 'page' : 'false'" class="entry board">
          <IconSvg v-if="board.isPrivate" name="lock" :size="16" />
          <span v-else aria-hidden="true" class="hash" />
          <span class="truncate">{{ board.name }}</span>
          <span v-if="board.postCount != null" class="ml-auto text-xs tabular-nums text-[var(--ds-color-text-3)]">{{ board.postCount }}<span class="sr-only"> 帖</span></span>
        </RouterLink>
      </nav>
      <nav v-if="shortcuts.length" :aria-label="toolsLabel" class="nav-shortcuts">
        <RouterLink v-for="item in shortcuts" :key="item.id" :to="item.to" class="entry">
          <IconSvg :name="item.icon" :size="18" /> {{ item.label }}
        </RouterLink>
      </nav>
      <footer class="nav-legal">
        <RouterLink to="/privacy">隐私政策</RouterLink>
        <RouterLink to="/guidelines">社区规则</RouterLink>
      </footer>
    </div>

    <div id="community-content" tabindex="-1" role="region" aria-label="正文"
      class="min-w-0" :class="{ 'reading-pane': route.name === 'post-detail' || route.name === 'credits' }">
      <slot />
    </div>

    <aside v-if="showAside" class="side flex flex-col gap-4">
      <PosterCarousel v-if="showPoster" :slides="posters" />
      <CheckinHeroWidget v-if="checkinEnabled" class="checkin-strip" />
      <nav v-if="showTools" :aria-label="toolsLabel" class="tools ds-card">
        <RouterLink v-if="toysEnabled" to="/toys" class="entry font-semibold">
          {{ toolsLabel }} <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
        <RouterLink v-for="item in visibleTools" :key="item.to" :to="item.to" class="entry">
          <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-muted)]" />
          {{ item.label }}
        </RouterLink>
      </nav>
      <section v-for="w in sidebarWidgets" :key="w.id" class="ds-card p-4 flex flex-col gap-2">
        <h3 class="text-sm font-semibold">{{ w.title }}</h3>
        <MarkdownBody :source="w.content" />
      </section>
    </aside>
  </div>
</template>

<style scoped>
.blog-reading { max-width: 46rem; margin-inline: auto; }
#community-content:focus { outline: 2px solid var(--ds-color-focus); outline-offset: -2px; }
.community {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
  gap: var(--workspace-gap, 16px);
  max-width: var(--reading-width);
  margin-inline: auto;
}
.community-nav {
  position: sticky;
  top: calc(var(--ds-topbar) + var(--workspace-gap));
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-height: calc(100vh - var(--ds-topbar) - 2 * var(--workspace-gap));
  max-height: calc(100dvh - var(--ds-topbar) - 2 * var(--workspace-gap));
  overflow-y: auto;
  scrollbar-width: thin;
}
.entry {
  display: flex;
  position: relative;
  align-items: center;
  gap: 12px;
  padding-inline: 14px;
  min-height: 44px;
  font-size: var(--ds-text-base);
  color: var(--ds-color-text-2);
  border-radius: var(--ds-radius-sm);
  text-decoration: none;
  transition: color var(--dur-fast) var(--ds-ease), background-color var(--dur-fast) var(--ds-ease);
}
.entry > svg { flex: none; }
.entry:hover { background: var(--ds-color-surface); color: var(--ds-color-brand-text); }
.entry:focus-visible { outline-offset: -2px; }
.entry[aria-current="page"] {
  background: var(--ds-color-brand-soft);
  color: var(--ds-color-brand-strong);
  font-weight: 600;
}
.entry[aria-current="page"]::before {
  content: '';
  position: absolute;
  inset-inline-start: 0;
  width: 3px;
  height: 18px;
  border-radius: 2px;
  background: var(--ds-color-brand);
}
.section-link { margin-top: 16px; }
.board { min-height: 40px; font-size: var(--ds-text-sm); }
.hash::before { content: '#'; }
.hash { flex: 0 0 18px; color: var(--ds-color-muted); text-align: center; font: 500 16px var(--ds-mono); }
.board[aria-current="page"] .hash { color: inherit; }
.nav-shortcuts, .nav-legal { margin-top: 16px; border-top: 1px solid var(--ds-color-border); }
.nav-shortcuts { padding-top: 12px; }
.nav-legal {
  display: flex;
  flex-wrap: wrap;
  gap: 0 16px;
  padding: 8px 14px;
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.nav-legal a { display: inline-flex; align-items: center; min-height: 40px; }
.nav-legal a:hover { color: var(--ds-color-brand-text); }
.side { min-width: 0; }
.side > * { flex-shrink: 0; }
.tools { padding: 8px; }
.tools .entry:hover { background: var(--ds-color-surface-soft); }
.tools .entry:first-child { font-size: var(--ds-text-sm); }
@media (min-width: 48rem) {
  .reading-pane, .side .checkin-strip {
    background: var(--ds-color-surface);
    border: 1px solid var(--ds-color-border);
    border-radius: var(--ds-radius-md);
  }
  .reading-pane { padding: 4px var(--stream-gutter) 12px; }
  .side .checkin-strip { padding: 8px 16px; }
}
@media (min-width: 1024px) {
  .community--with-aside {
    grid-template-columns: minmax(0, 1fr) var(--aside-width);
    max-width: calc(var(--reading-width) + var(--aside-width) + var(--workspace-gap));
  }
  .community--with-aside .side {
    position: sticky;
    top: calc(var(--ds-topbar) + var(--workspace-gap));
    max-height: calc(100dvh - var(--ds-topbar) - 2 * var(--workspace-gap));
    overflow-y: auto;
    scrollbar-width: thin;
  }
}
@media (min-width: 1280px) {
  .community { grid-template-columns: var(--nav-width) minmax(0, 1fr); max-width: none; }
  .community--with-aside { grid-template-columns: var(--nav-width) minmax(0, 1fr) var(--aside-width); }
}
</style>
