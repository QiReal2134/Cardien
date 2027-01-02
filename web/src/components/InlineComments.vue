<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { MAX_COMMENT_LENGTH } from '@shared/constants';
import { api, ApiError, type CommentItem } from '@web/api/client';
import { useAuthStore } from '@web/stores/auth';
import { useSiteStore } from '@web/stores/site';
import { displayAuthorName } from '@web/utils/format';
import { extractPlainExcerpt } from '@web/utils/text';
import IconSvg from './IconSvg.vue';

const props = defineProps<{ postId: string }>();
const emit = defineEmits<{ posted: [] }>();
const site = useSiteStore();
const auth = useAuthStore();
const comments = ref<CommentItem[]>([]);
const loading = ref(true);
const error = ref('');
const draft = ref('');
const anonymous = ref(false);
const anonymousBlocked = computed(() => anonymous.value && !site.config.allowAnonymous);
const sending = ref(false);
let active = true;
onScopeDispose(() => { active = false; });

async function load() {
  loading.value = true;
  error.value = '';
  try {
    const result = await api.getComments(props.postId, { limit: 3 });
    if (active) comments.value = result.items || result.comments || [];
  } catch (err) {
    if (active) error.value = err instanceof ApiError ? err.message : '评论加载失败';
  } finally {
    if (active) loading.value = false;
  }
}
onMounted(load);

function onEnter(event: KeyboardEvent) {
  if (event.isComposing || event.repeat || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  void send();
}

async function send() {
  const content = draft.value.trim();
  if (!content || sending.value || loading.value || !auth.isLoggedIn || anonymousBlocked.value) return;
  sending.value = true;
  try {
    const result = await api.createComment({
      postId: props.postId, content, isAnonymous: anonymous.value,
    });
    if (!active) return;
    draft.value = '';
    if (result.status === 'pending') {
      site.notify('评论已提交审核', 'info');
    } else {
      emit('posted');
      comments.value = [...comments.value.slice(-2), result.comment];
      if (site.isPluginEnabled('levels') && result.expAwarded && auth.user) {
        auth.updateLocalExpLevel({ exp: (auth.user.exp ?? 0) + result.expAwarded });
      }
    }
  } catch (err) {
    if (active) site.notify(err instanceof ApiError ? err.message : '评论发送失败', 'error');
  } finally {
    if (active) sending.value = false;
  }
}
</script>

<template>
  <section class="inline-thread" aria-label="评论">
    <div class="thread-heading">
      <strong>评论</strong>
      <RouterLink :to="'/post/' + postId + '#comments'">全部评论 <IconSvg name="chevron-right" :size="14" /></RouterLink>
    </div>
    <p v-if="loading" role="status">加载中…</p>
    <div v-else-if="error" role="alert" class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-[var(--ds-color-danger)]">{{ error }}</span>
      <button type="button" class="ds-btn ds-btn--sm" @click="!loading && load()">
        <IconSvg name="refresh" :size="14" /> 重试
      </button>
    </div>
    <p v-else-if="!comments.length" role="status">暂无评论</p>
    <ul v-else aria-live="polite">
      <li v-for="comment in comments" :key="comment.id">
        <strong :data-comment-author="!comment.isAnonymous && comment.authorId ? '' : undefined">{{ displayAuthorName(comment) }}</strong>
        <span data-comment-body>{{ extractPlainExcerpt(comment.content, 120) }}</span>
      </li>
    </ul>
    <form v-if="auth.isLoggedIn && !error" @submit.prevent="send">
      <textarea v-model="draft" class="ds-textarea" rows="1" aria-label="写评论" placeholder="写评论…" :maxlength="MAX_COMMENT_LENGTH"
        :disabled="sending" @keydown.enter="onEnter" />
      <button type="submit" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="loading || sending || anonymousBlocked || !draft.trim()">
        {{ sending ? '发送中…' : '发送' }}
      </button>
      <label v-if="site.config.allowAnonymous || anonymous">
        <input v-model="anonymous" type="checkbox" class="size-4 accent-[var(--ds-color-brand)]" :disabled="sending" />匿名
        <span v-if="anonymous" role="status" :class="{ 'text-[var(--ds-color-danger)]': anonymousBlocked }">
          {{ anonymousBlocked ? '匿名评论已关闭' : '站长可查看昵称' }}
        </span>
      </label>
    </form>
    <button v-else-if="!auth.isLoggedIn" type="button" class="thread-login" @click="auth.openAuthModal('login')">登录后评论</button>
  </section>
</template>

<style scoped>
.inline-thread {
  border-radius: var(--ds-radius-md);
  margin: 0 0 12px;
  padding: 0 14px 10px;
  font-size: var(--ds-text-sm);
  color: var(--ds-color-text-2);
  background: var(--ds-color-surface);
  overflow-wrap: anywhere;
  cursor: auto;
}
.thread-heading, form, a, label { display: flex; align-items: center; gap: 6px; }
.thread-heading { justify-content: space-between; }
a, label, .thread-login { min-height: var(--ds-control-touch); }
a, .thread-login { color: var(--ds-color-brand-text); cursor: pointer; text-decoration: none; }
strong { color: var(--ds-color-text); font-weight: 600; margin-right: 6px; }
li { line-height: 1.7; margin-bottom: 4px; }
form { flex-wrap: wrap; padding-top: 8px; }
textarea {
  flex: 1 1 0%;
  min-width: 0;
  min-height: var(--ds-control-touch);
  max-height: 10rem;
  field-sizing: content;
}
label { flex-basis: 100%; cursor: pointer; font-size: var(--ds-text-xs); }
</style>
