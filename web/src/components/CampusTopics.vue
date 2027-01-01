<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import type { PostItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { campusStarters, nextCampusMidnight, questionOfDay, type CampusTopic } from '@web/utils/campus-topics';
import IconSvg from './IconSvg.vue';

const props = defineProps<{ posts: PostItem[] }>();
const router = useRouter();
const site = useSiteStore();
const auth = useAuthStore();
const showTopics = computed(() => site.config.campusTopicsEnabled &&
  site.blocks.some(b => !b.isPrivate && (!auth.isLoggedIn || b.canPost !== false)));
const showInvite = computed(() => auth.isLoggedIn && site.isPluginEnabled('invites'));
const starters = computed(() => campusStarters.filter(t =>
  (!t.anonymous || site.config.allowAnonymous) && (!t.options || site.isPluginEnabled('polls'))));
const offset = ref(0);
const now = ref(Date.now());
const topic = computed(() => questionOfDay(now.value, offset.value));
let midnightTimer: number | undefined;
function refreshDay() {
  window.clearTimeout(midnightTimer);
  if (document.hidden) return;
  const time = Date.now();
  const midnight = nextCampusMidnight(time);
  if (nextCampusMidnight(now.value) !== midnight) offset.value = 0;
  now.value = time;
  midnightTimer = window.setTimeout(refreshDay, midnight - time);
}
onMounted(() => {
  document.addEventListener('visibilitychange', refreshDay);
  refreshDay();
});
onUnmounted(() => {
  document.removeEventListener('visibilitychange', refreshDay);
  window.clearTimeout(midnightTimer);
});

// Reuse a current public discussion on the wall instead of starting a second thread.
const discussion = computed(() => props.posts.find(post =>
  post.title === topic.value.title && post.status === 'published' && post.visibility === 'public'
    && post.publiclyVisible !== false && site.blocks.some(b => b.id === post.blockId && !b.isPrivate)));
let pending = '';
function compose(t: CampusTopic) {
  if (auth.isLoggedIn) {
    void router.push({ path: '/compose', query: { topic: t.id } });
  } else {
    pending = t.id;
    auth.openAuthModal('login');
  }
}
watch(() => auth.authModalOpen, open => {
  if (open || !pending) return;
  const id = pending;
  pending = '';
  if (auth.isLoggedIn) void router.push({ path: '/compose', query: { topic: id } });
});
</script>

<template>
  <section v-if="site.bootstrapped && (showTopics || showInvite)" aria-label="校园活动" class="campus">
    <div class="campus-bar">
      <template v-if="showTopics">
        <h2>
          <svg viewBox="0 0 28 24" width="26" height="24" fill="none" aria-hidden="true">
            <path fill="var(--ds-color-accent)" d="m3 10 22-7-7 18-6-6-4 3-1-5Z" />
            <path stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"
              d="m2 10 23-8-7 19-6-6-4 4-1-6-5-3Zm5 3L25 2 12 15m-4 4 4-4" />
          </svg>
          今日一问
        </h2>
        <button type="button" class="shuffle" @click="offset++">
          <IconSvg name="refresh" :size="14" /> 换一题
        </button>
      </template>
      <RouterLink v-if="showInvite" to="/invites" class="invite">
        <IconSvg name="users" :size="17" /> 邀请同学
      </RouterLink>
    </div>
    <template v-if="showTopics">
      <div aria-live="polite" aria-atomic="true">
        <RouterLink v-if="discussion" class="question" :to="`/post/${discussion.id}`">
          {{ topic.title }}<span>去讨论 <IconSvg name="arrow-right" :size="16" /></span>
        </RouterLink>
        <button v-else type="button" class="question" @click="compose(topic)">
          {{ topic.title }}<span>我来答 <IconSvg name="pen" :size="15" /></span>
        </button>
      </div>
      <div class="starters" role="group" aria-label="快速投稿">
        <button v-for="t in starters" :key="t.id" type="button" @click="compose(t)">
          {{ t.options ? '发起投票' : t.tag }}
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.campus {
  margin-inline: var(--stream-gutter);
  padding-block: 4px;
  border-bottom: 1px solid var(--ds-color-border);
  container-type: inline-size;
}
.campus-bar, h2, button, a, .question span, .starters {
  display: flex;
  align-items: center;
  gap: 5px;
}
button, a {
  min-height: 40px;
  cursor: pointer;
  text-decoration: none;
  font-size: var(--ds-text-sm);
  color: var(--ds-color-text-2);
}
h2, .invite, .question span, button:hover, a:hover { color: var(--ds-color-brand-text); }
h2 { font-size: var(--ds-text-sm); font-weight: var(--td-font-weight-semibold); }
.shuffle { margin-left: 4px; padding-inline: 6px; border-radius: var(--ds-radius-sm); color: var(--ds-color-text-3); font-size: var(--ds-text-xs); }
.shuffle:hover { background: var(--ds-color-surface-soft); color: var(--ds-color-text); }
.invite { margin-left: auto; font-size: var(--ds-text-xs); }
.question {
  text-align: left;
  width: 100%;
  font-size: var(--ds-text-md);
  font-weight: 600;
  color: var(--ds-color-text);
  justify-content: space-between;
  gap: 12px;
  padding-block: 4px;
}
.question span { flex: none; font-size: var(--ds-text-sm); font-weight: 500; }
.starters {
  width: fit-content;
  max-width: 100%;
  margin-block: 6px 10px;
  flex-wrap: wrap;
  gap: 2px;
  padding: 3px;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-surface-soft);
}
.starters button {
  flex: auto;
  justify-content: center;
  min-height: var(--ds-control-sm);
  padding-inline: 12px;
  white-space: nowrap;
  border-radius: var(--ds-radius-control);
  font-size: var(--ds-text-xs);
}
.starters button:is(:hover, :focus-visible) {
  background: var(--ds-color-surface);
  box-shadow: inset 0 0 0 1px var(--ds-color-border);
  color: var(--ds-color-brand-strong);
}
@container (max-width: 400px) {
  .starters { width: 100%; }
  .starters button { padding-inline: 6px; }
  .starters:has(> :nth-child(5)) button { padding-inline: clamp(1px, 10cqi - 27px, 6px); }
  .campus-bar { flex-wrap: wrap; }
}
@media (max-width: 767px), (pointer: coarse) {
  button, a, .starters button { min-height: var(--ds-control-touch); }
}
</style>
