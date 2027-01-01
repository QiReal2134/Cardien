<script setup lang="ts">
import { computed, defineAsyncComponent, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { api, ApiError } from '@web/api/client';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useHomePosters } from '@web/composables/useHomePosters';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { CheckinHeroWidget, extensionRoutes, getVisiblePlayLinks } from '@web/installed';
import PosterCarousel from './PosterCarousel.vue';
import IconSvg, { type IconName } from './IconSvg.vue';

function tryUseAuthStore(): { isLoggedIn: boolean } {
  try {
    return useAuthStore();
  } catch {
    return { isLoggedIn: false };
  }
}

const MarkdownBody = defineAsyncComponent(() => import('./MarkdownBody.vue'));
const auth = tryUseAuthStore();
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
let widgetsSeq = 0;
let isUnmounted = false;

function loadSidebarWidgets() {
  const seq = ++widgetsSeq;
  if (site.wallBlocked || (!auth.isLoggedIn && site.config.loginWall !== 'none')) {
    sidebarWidgets.value = [];
    return;
  }
  if (typeof api.listWidgets !== 'function') return;
  void api.listWidgets().then((res) => {
    if (isUnmounted || seq !== widgetsSeq) return;
    sidebarWidgets.value = (res.widgets || []).filter((w) => w.slot === 'sidebar' && w.content?.trim());
  }).catch((err) => {
    if (!isUnmounted && seq === widgetsSeq && err instanceof ApiError && err.code === 'LOGIN_WALL_REQUIRED') {
      sidebarWidgets.value = [];
    }
  });
}

watch(
  [() => auth.isLoggedIn, () => site.wallBlocked, () => site.config.loginWall],
  loadSidebarWidgets,
  { immediate: true }
);

onUnmounted(() => {
  isUnmounted = true;
  ++widgetsSeq;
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
      <nav aria-label="主要导航" class="primary-nav">
        <RouterLink to="/" class="entry"><IconSvg name="home" :size="20" /> 首页</RouterLink>
        <RouterLink to="/messages" class="entry">
          <IconSvg name="mail" :size="20" /> 私信
          <span v-if="site.unreadMessages" class="ml-auto text-xs tabular-nums text-[var(--ds-color-danger)]">
            {{ site.unreadMessages > 99 ? '99+' : site.unreadMessages }}
          </span>
        </RouterLink>
        <RouterLink to="/saved" class="entry"><IconSvg name="bookmark" :size="20" /> 收藏</RouterLink>
        <RouterLink to="/boards" class="entry section-link">
          <IconSvg name="grid" :size="20" /> 板块 <IconSvg name="chevron-right" :size="15" class="ml-auto" />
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
      <nav v-if="showTools" :aria-label="toolsLabel" class="tools">
        <RouterLink v-if="toysEnabled" to="/toys" class="entry font-semibold">
          {{ toolsLabel }} <IconSvg name="chevron-right" :size="15" class="ml-auto" />
        </RouterLink>
        <RouterLink v-for="item in visibleTools" :key="item.to" :to="item.to" class="entry">
          <IconSvg :name="item.icon" :size="18" class="text-[var(--ds-color-muted)]" />
          {{ item.label }}
        </RouterLink>
      </nav>
      <section v-for="w in sidebarWidgets" :key="w.id" class="sidebar-widget flex flex-col gap-2">
        <h3 class="text-base font-semibold">{{ w.title }}</h3>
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
  top: calc(var(--ds-topbar) + 16px);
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
  padding-inline: 10px;
  min-height: 44px;
  font-size: var(--ds-text-base);
  color: var(--ds-color-text-2);
  border-radius: var(--ds-radius-control);
  text-decoration: none;
  transition: color var(--dur-fast) var(--ds-ease), background-color var(--dur-fast) var(--ds-ease);
}
.entry > svg { flex: none; }
.entry:hover { background: var(--ds-color-surface); color: var(--ds-color-brand-text); }
.entry:focus-visible { outline-offset: -2px; }
.primary-nav .entry {
  color: var(--ds-color-text);
  font-size: var(--ds-text-base);
  font-weight: var(--td-font-weight-medium);
}
.primary-nav .entry > svg { stroke-width: 1.8; }
.entry[aria-current="page"] {
  color: var(--ds-color-brand-strong);
  background: var(--ds-color-brand-soft);
  font-weight: var(--td-font-weight-semibold);
}
.section-link { margin-top: 18px; }
.section-link > svg:last-child { color: var(--ds-color-muted); }
.board {
  min-height: 38px;
  padding-inline-start: 42px;
  font-size: var(--ds-text-sm);
}
.board > svg { position: absolute; inset-inline-start: 12px; color: var(--ds-color-muted); }
.nav-shortcuts {
  display: flex;
  flex-wrap: wrap;
  margin-top: 16px;
  padding-top: 8px;
  border-top: 1px solid var(--ds-color-border);
}
.nav-shortcuts .entry { gap: 6px; font-size: var(--ds-text-sm); }
.nav-legal {
  display: flex;
  flex-wrap: wrap;
  gap: 0 16px;
  padding: 4px 10px;
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.nav-legal a { display: inline-flex; align-items: center; min-height: 40px; }
.nav-legal a:hover { color: var(--ds-color-brand-text); }
.side { min-width: 0; }
.side > * { flex-shrink: 0; }
.tools { margin-inline: -6px; }
.sidebar-widget { overflow-wrap: anywhere; }
.side > * + :is(.sidebar-widget, .tools) {
  border-top: 1px solid var(--ds-color-border);
  padding-top: 16px;
}
@media (min-width: 48rem) {
  .reading-pane {
    background: var(--ds-color-surface);
    border-inline: 1px solid var(--ds-color-border);
    padding: 4px var(--stream-gutter) 12px;
  }
  .side .checkin-strip { border: 0; padding: 0; }
}
@media (min-width: 1024px) {
  .community--with-aside {
    grid-template-columns: minmax(0, 1fr) var(--aside-width);
    max-width: calc(var(--reading-width) + var(--aside-width) + var(--workspace-gap));
  }
  .community--with-aside .side {
    position: sticky;
    top: calc(var(--ds-topbar) + 22px);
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
