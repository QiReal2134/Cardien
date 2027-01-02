<script setup lang="ts">
import { computed, defineAsyncComponent, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { isPluginEnabled } from '@shared/plugins';
import { api, ApiError, type PostItem } from '@web/api/client';
import { postHeading } from '@shared/seo';
import { usePostNavigation } from '@web/composables/usePostNavigation';
import { useHomePosters } from '@web/composables/useHomePosters';
import { useMediaQuery } from '@web/composables/useMediaQuery';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { CheckinHeroWidget, extensionRoutes, getVisiblePlayLinks } from '@web/installed';
import PosterCarousel from './PosterCarousel.vue';
import IconSvg, { type IconName } from './IconSvg.vue';

const emit = defineEmits<{ 'prefetch-play': [id: string] }>();

function tryUseAuthStore(): { isLoggedIn: boolean; currentUid?: string | null } {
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
// These views supply their own panels beside the main content.
const expanded = computed(() => [
  'messages', 'compose', 'me', 'game', 'privacy', 'guidelines',
  'toys-transfer', 'toys-quiz', 'toys-ama',
].includes(String(route.name)));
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
    const christmas = extensionRoutes.find(record => record.name === 'toys-christmas');
    if (christmas && christmas.meta?.showInTools !== false) {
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
  if (expanded.value || site.wallBlocked || (!auth.isLoggedIn && site.config.loginWall !== 'none')) {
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
  [expanded, () => auth.isLoggedIn, () => site.wallBlocked, () => site.config.loginWall],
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
const ranking = ref<PostItem[]>([]);
const showRanking = computed(() => desktop.value && site.bootstrapped && !site.wallBlocked
  && (auth.isLoggedIn || site.config.loginWall === 'none') && home.value);
watch([showRanking, () => auth.currentUid, () => site.config.loginWall, () => site.blocks], ([visible], _, cleanup) => {
  let current = true;
  cleanup(() => { current = false; });
  ranking.value = [];
  if (!visible) return;
  // Use the same visibility-aware feed as the wall. Never rank a private post or a draft.
  void api.listPosts({ sort: 'likes', limit: 5 }).then(({ items }) => {
    if (!current) return;
    ranking.value = items.filter(post => post.status === 'published' && post.visibility === 'public'
      && post.publiclyVisible !== false && (post.likeCount ?? 0) > 0
      && (!post.blockId || site.blocks.some(block => block.id === post.blockId && !block.isPrivate)));
  }).catch(() => { /* An unavailable ranking should not block reading. */ });
}, { immediate: true });

const showAside = computed(() =>
  !expanded.value && (desktop.value || home.value) &&
  (ranking.value.length > 0 || checkinEnabled.value || showTools.value || showPoster.value || sidebarWidgets.value.length > 0)
);

// Pin only when the whole sidebar fits, so reverse tabbing can reveal every link.
const aside = ref<HTMLElement | null>(null);
const pinAside = ref(false);
watch([aside, desktop], ([el, isDesktop], _, cleanup) => {
  pinAside.value = false;
  if (!el || !isDesktop || typeof ResizeObserver === 'undefined') return;
  const measure = () => {
    const style = getComputedStyle(el);
    pinAside.value = parseFloat(style.top) + el.offsetHeight + parseFloat(style.marginBottom) <= window.innerHeight;
  };
  const observer = new ResizeObserver(measure);
  observer.observe(el);
  window.addEventListener('resize', measure);
  cleanup(() => {
    observer.disconnect();
    window.removeEventListener('resize', measure);
  });
}, { flush: 'post' });

const { articles, activeBlock } = usePostNavigation();
const shortcuts = computed(() => showTools.value ? [] : getVisiblePlayLinks(site.config));
</script>

<template>
  <div class="community" :class="{ 'community--with-aside': desktop && showAside, 'community--expanded': expanded }">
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
        <RouterLink v-for="item in shortcuts" :key="item.id" :to="item.to" class="entry"
          :aria-current="item.match(route.path) ? 'page' : undefined"
          @pointerenter="emit('prefetch-play', item.id)" @focus="emit('prefetch-play', item.id)">
          <IconSvg :name="item.icon" :size="18" /> {{ item.label }}
        </RouterLink>
      </nav>
      <footer class="nav-legal">
        <RouterLink to="/privacy">隐私政策</RouterLink>
        <RouterLink to="/guidelines">社区规则</RouterLink>
        <a v-if="site.config.loginWall === 'none'" href="/rss.xml" target="_blank" rel="noopener">RSS</a>
      </footer>
    </div>

    <div id="community-content" tabindex="-1" role="region" aria-label="正文"
      class="min-w-0" :class="{ 'reading-pane': route.name === 'post-detail' || route.name === 'credits' }">
      <slot />
    </div>

    <aside v-if="showAside" ref="aside" class="side flex flex-col gap-3" :class="{ 'side--pinned': pinAside }">
      <PosterCarousel v-if="showPoster" :slides="posters" />
      <CheckinHeroWidget v-if="checkinEnabled" class="checkin-strip" />
      <section v-if="ranking.length" class="wall-ranking" aria-label="校园热榜">
        <h2>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M11 1c1 5-6.7 8.3-6.7 14A7.7 7.7 0 0 0 12 22.7a7.7 7.7 0 0 0 7.7-7.7c0-3.3-1.4-6.4-3.9-9.2.2 2-.6 3.6-1.7 4.6C14.5 7.2 13.7 3.7 11 1Z"/>
            <path fill="var(--ds-color-surface)" d="M11.9 12.7c.1 2.7-3 3.7-3 6a3.2 3.2 0 0 0 6.4 0c0-2-1-3.7-3.4-6Z"/>
          </svg>
          校园热榜
        </h2>
        <ol>
          <li v-for="(post, index) in ranking" :key="post.id">
            <RouterLink :to="'/post/' + post.id">
              <span class="rank-number">{{ index + 1 }}</span>
              <span class="rank-body">
                <span class="rank-title">{{ postHeading(post) }}</span>
                <span class="rank-meta">
                  <span>{{ post.blockName || (post.postKind === 'moment' ? '说说' : '长文') }}</span>
                  <span class="rank-likes">
                    <IconSvg name="heart" :size="14" />
                    {{ post.likeCount }}<span class="sr-only"> 赞</span>
                  </span>
                </span>
              </span>
            </RouterLink>
          </li>
        </ol>
      </section>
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
  margin-top: 16px;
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
.entry:hover { background: var(--ds-color-surface-soft); color: var(--ds-color-brand-text); }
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
.board > svg { position: absolute; inset-inline-start: 12px; color: inherit; }
.nav-shortcuts {
  display: flex;
  flex-wrap: wrap;
  margin-top: 20px;
}
.nav-shortcuts .entry { gap: 6px; font-size: var(--ds-text-sm); }
.nav-legal {
  display: flex;
  flex-wrap: wrap;
  gap: 0 16px;
  padding: 12px 10px 4px;
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.nav-legal a { display: inline-flex; align-items: center; min-height: 40px; }
.nav-legal a:hover { color: var(--ds-color-brand-text); }
.nav-legal a[aria-current="page"] { color: var(--ds-color-brand-strong); font-weight: var(--td-font-weight-semibold); }
.side { min-width: 0; }
.wall-ranking {
  padding: 12px 6px 6px;
  border-radius: var(--ds-radius-lg);
  background: var(--ds-color-surface);
  font-variant-numeric: tabular-nums;
}
.wall-ranking h2 {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-inline: 8px;
  font-weight: var(--td-font-weight-semibold);
  font-size: var(--ds-text-md);
  margin-bottom: 4px;
}
.wall-ranking h2 svg { color: var(--ds-color-post-pin); }
.wall-ranking a {
  display: grid;
  grid-template-columns: 20px minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  min-height: var(--ds-control-touch);
  padding: 11px 8px;
  border-radius: var(--ds-radius-control);
  font-size: var(--ds-text-sm);
  line-height: 1.5;
  text-decoration: none;
  overflow-wrap: anywhere;
}
.wall-ranking a:hover, .wall-ranking a:focus-visible {
  color: var(--ds-color-brand-text);
  background: var(--ds-color-surface-soft);
}
.wall-ranking a:focus-visible { outline-offset: -2px; }
.rank-number {
  display: grid;
  place-items: center;
  min-height: 20px;
  border-radius: var(--ds-radius-sm);
  font-size: var(--ds-text-xs);
  font-weight: var(--td-font-weight-semibold);
  color: var(--ds-color-muted);
}
.wall-ranking li:nth-child(-n+3) .rank-number {
  background: var(--ds-color-accent-soft);
  color: var(--ds-color-post-pin);
}
.wall-ranking li:first-child .rank-number {
  background: var(--ds-color-accent);
  color: var(--ds-color-on-accent);
}
.rank-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
}
.rank-title { flex: 1 1 auto; font-weight: var(--td-font-weight-medium); }
.rank-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-inline-start: auto;
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.rank-likes { display: inline-flex; align-items: center; gap: 4px; flex: none; }

.tools { padding: 6px; }
.sidebar-widget { overflow-wrap: anywhere; }
.sidebar-widget, .tools, .side .checkin-strip {
  background: var(--ds-color-surface);
  border-radius: var(--ds-radius-lg);
}
.sidebar-widget, .side .checkin-strip { padding: 12px 14px; }
.tools .entry:hover { background: var(--ds-color-surface-soft); }
.side .checkin-strip { border: 0; }
@media (min-width: 48rem) {
  .reading-pane {
    background: var(--ds-color-surface);
    border-radius: var(--ds-radius-lg);
    padding: 4px var(--stream-gutter) 12px;
  }
}
@media (min-width: 1024px) {
  .community--expanded { max-width: none; }
  .community--with-aside {
    grid-template-columns: minmax(0, 1fr) var(--aside-width);
    max-width: calc(var(--reading-width) + var(--aside-width) + var(--workspace-gap));
  }
  .community--with-aside .side {
    margin-block: var(--ds-space-4);
    top: calc(var(--ds-topbar) + var(--ds-space-4));
  }
  .side--pinned { position: sticky; }
}
@media (min-width: 1280px) {
  .community {
    grid-template-columns: var(--nav-width) minmax(0, var(--reading-width));
    max-width: none;
    min-height: calc(100dvh - var(--ds-topbar));
  }
  #community-content:not(:has(.stream-surface)) { margin-block: 20px; }
  .community--expanded { grid-template-columns: var(--nav-width) minmax(0, 1fr); }
  .community--with-aside { grid-template-columns: var(--nav-width) minmax(0, 1fr) var(--aside-width); }
}
</style>
