<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { postHeading } from '@shared/seo';
import { api, type PostItem } from '@web/api/client';
import { displayAuthorName, formatRelativeTime, formatShanghaiFull } from '@web/utils/format';
import { extractPlainExcerpt, highlightSearchHtml, isMomentPreview } from '@web/utils/text';
import AvatarBadge from './AvatarBadge.vue';
import IconSvg from './IconSvg.vue';
import VerifiedBadges from './VerifiedBadges.vue';
import PostOverflow from './PostOverflow.vue';

const InlineComments = defineAsyncComponent(() => import('./InlineComments.vue'));
const MarkdownBody = defineAsyncComponent(() => import('./MarkdownBody.vue'));

const props = withDefaults(defineProps<{ post: PostItem; query: string; showPoll?: boolean }>(), { showPoll: true });
const emit = defineEmits<{
  author: [uid: string];
  preview: [url: string, images?: string[]];
  block: [];
  like: [];
  bookmark: [];
  report: [];
  commented: [];
}>();

const router = useRouter();
const heading = computed(() => postHeading(props.post));
const message = computed(() => isMomentPreview(props.post));
const row = ref<HTMLElement>();
const expanded = ref(false);
const fetching = ref(false);
const failed = ref(false);
const fullText = ref('');
const commentsOpen = ref(false);
const commentsMounted = ref(false);
const preview = computed(() => {
  const { content, postKind } = props.post;
  const plain = postKind === 'moment' ? content.trim()
    : extractPlainExcerpt(content, 600, message.value ? 'multiline' : 'inline');
  const lines = plain.split('\n');
  const characters = Array.from(lines.slice(0, 6).join('\n'));
  const clipped = characters.length > 168 || lines.length > 6 || props.post.contentTruncated;
  return { text: clipped ? characters.slice(0, 168).join('').trimEnd().replace(/…$/, '') + '…' : plain, clipped };
});
const text = computed(() => expanded.value ? fullText.value : preview.value.text);
const title = computed(() => highlightSearchHtml(message.value ? text.value : heading.value, props.query));
const excerpt = computed(() => message.value || text.value === heading.value ? '' : highlightSearchHtml(text.value, props.query));

async function toggleFullText() {
  if (fetching.value) return;
  if (expanded.value) {
    expanded.value = false;
    await nextTick();
    if (row.value && row.value.getBoundingClientRect().top < 0) row.value.scrollIntoView?.({ block: 'start' });
    return;
  }
  failed.value = false;
  if (!props.post.contentTruncated) fullText.value = props.post.content;
  if (!fullText.value) {
    fetching.value = true;
    try {
      const { post } = await api.getPost(props.post.id);
      if (post.id !== props.post.id) throw new Error('Post mismatch');
      fullText.value = post.content;
    } catch {
      failed.value = true;
      return;
    } finally {
      fetching.value = false;
    }
  }
  expanded.value = true;
}

function toggleComments(event: MouseEvent) {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  commentsMounted.value = true;
  commentsOpen.value = !commentsOpen.value;
}

const authorId = computed(() => props.post.isAnonymous ? null : props.post.authorId);
const images = computed(() => (props.post.media ?? []).flatMap(item => {
  const isImage = item.mediaKind ? item.mediaKind === 'image' : !item.mimeType || item.mimeType.startsWith('image/');
  return isImage && item.url ? [{ url: item.url, width: item.width, height: item.height }] : [];
}));
const poll = computed(() => props.showPoll && props.post.poll?.options?.length ? props.post.poll : null);

function displayCount(count: number) {
  return count < 10000 ? count : count.toLocaleString('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
}

function previewImage(url: string) {
  if (images.value.length > 1) emit('preview', url, images.value.map(image => image.url));
  else emit('preview', url);
}

function keepTextSelection(event: MouseEvent) {
  // Capture before RouterLink handles a pointer click. Enter still opens the link.
  if (!event.detail) return;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed && selection.getRangeAt(0).intersectsNode(event.currentTarget as Node)) {
    event.preventDefault();
  }
}

function openPost(event: MouseEvent) {
  if ((event.target as Element)?.closest('a, button, .inline-thread, .expanded-content') || window.getSelection()?.toString().trim()) return;
  void router.push('/post/' + props.post.id);
}
</script>

<template>
  <article
    ref="row" :data-article="post.id" :data-kind="message ? 'moment' : 'article'"
    class="post-row ds-cv-row relative min-w-0 cursor-pointer"
    @click="openPost"
  >
    <div class="post-meta flex items-center gap-3">
      <header class="min-w-0">
        <component
          :is="authorId ? 'button' : 'span'"
          :type="authorId ? 'button' : undefined"
          class="post-author flex items-center max-w-full gap-1 min-h-11 text-left text-[var(--ds-color-text)]"
          :class="{ 'cursor-pointer hover:text-[var(--ds-color-brand-text)]': authorId }"
          @click="authorId && emit('author', authorId)"
        >
          <AvatarBadge
            :name="post.authorName"
            :avatar-url="post.isAnonymous ? null : post.authorAvatarUrl"
            :anonymous="Boolean(post.isAnonymous)"
            size="md"
          />
          <span class="byline">
            <span class="byline-name">
              <span class="line-clamp-2 font-semibold [overflow-wrap:anywhere]">{{ displayAuthorName(post) }}</span>
              <VerifiedBadges v-if="!post.isAnonymous" :role="post.authorRole" :is-verified="post.authorIsVerified" size="xs" />
            </span>
            <span class="post-stamp">
              <time :datetime="post.publishedAt ?? post.createdAt" :title="formatShanghaiFull(post.publishedAt ?? post.createdAt)">{{ formatRelativeTime(post.publishedAt ?? post.createdAt) }}</time>
              <span>{{ message ? '说说' : '长文' }}</span>
            </span>
          </span>
        </component>
      </header>
      <span v-if="post.isPinned" class="pin-mark"><IconSvg name="pin" :size="14" />置顶</span>
      <div class="ml-auto flex shrink-0">
        <PostOverflow :post="post" :label="`更多操作，《${heading}》`" :bookmarked="post.bookmarked"
          @bookmark="emit('bookmark')" @report="emit('report')" />
      </div>
    </div>

    <div class="post-body">
      <h3 :class="message ? 'post-message' : 'post-title'">
        <RouterLink
          :to="`/post/${post.id}`"
          class="no-underline"
          :class="message ? 'select-text' : 'hover:text-[var(--ds-color-brand-text)]'"
          :draggable="message ? false : undefined"
          @click.capture="keepTextSelection"
          v-html="title"
        />
      </h3>
      <span v-if="post.status === 'pending'" class="ds-badge ds-badge--accent mt-1">审核中</span>
      <span v-else-if="post.status === 'folded'" class="ds-badge ds-badge--danger mt-1">已折叠</span>
      <div v-if="expanded && !message" class="expanded-content">
        <MarkdownBody :source="fullText" />
      </div>
      <p v-else-if="excerpt" class="post-summary" v-html="excerpt" />
      <button v-if="preview.clipped" type="button" class="read-toggle" :aria-expanded="expanded"
        :disabled="fetching" @click="toggleFullText">
        {{ fetching ? '加载中…' : failed ? '加载失败，重试' : expanded ? '收起全文' : '展开全文' }}
        <IconSvg :name="expanded ? 'arrow-up' : 'chevron-right'" :size="14" />
      </button>
      <div v-if="images.length" class="post-images" :class="{ 'post-gallery': images.length > 1 }">
        <button
          v-for="(image, index) in images.slice(0, 3)"
          :key="index"
          type="button"
          :aria-label="images.length === 1 ? `预览图片，《${heading}》` : `预览第 ${index + 1} 张图片，共 ${images.length} 张，《${heading}》`"
          class="relative overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-color-surface-soft)] cursor-zoom-in"
          @click="previewImage(image.url)"
        >
          <img :src="image.url" :width="image.width" :height="image.height" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />
          <span v-if="index === 2 && images.length > 3" aria-hidden="true"
            class="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-xs text-white">
            共 {{ images.length }} 张
          </span>
        </button>
      </div>
      <div v-if="poll" class="post-poll flex items-center flex-wrap gap-x-3 mt-2 text-[0.8125rem] text-[var(--ds-color-muted)]">
        <span class="inline-flex items-center gap-1 font-medium text-[var(--ds-color-text-2)]">
          <IconSvg name="poll" :size="16" />{{ poll.multiple ? '多选投票' : '投票' }}
        </span>
        <span>{{ poll.options.length }} 个选项</span>
        <span v-if="poll.totalVotes != null">{{ poll.totalVotes }} 票</span>
      </div>
    </div>

    <footer class="post-actions flex items-center justify-end tabular-nums">
      <button
        v-if="post.blockName"
        type="button"
        :title="post.blockName"
        class="post-board mr-auto min-h-11 text-left cursor-pointer"
        @click="emit('block')"
      ><span aria-hidden="true"># </span>{{ post.blockName }}</button>
      <button
        type="button"
        class="post-action"
        :aria-label="`点赞，《${heading}》，${post.likeCount ?? 0} 个赞`"
        :aria-pressed="Boolean(post.liked)"
        @click="emit('like')"
      >
        <IconSvg :name="post.liked ? 'heart-filled' : 'heart'" :size="18" />
        <span>{{ displayCount(post.likeCount ?? 0) }}</span>
      </button>
      <RouterLink :to="`/post/${post.id}#comments`" class="post-action"
        :aria-expanded="commentsOpen" @click.capture="toggleComments"
        :aria-label="`评论，《${heading}》，${post.commentCount ?? 0} 条评论`">
        <IconSvg name="comment" :size="18" />
        <span>{{ displayCount(post.commentCount ?? 0) }}</span>
      </RouterLink>
      <button type="button" class="post-action save-action" :aria-pressed="Boolean(post.bookmarked)"
        :aria-label="(post.bookmarked ? '取消收藏' : '收藏') + '，' + heading" @click="emit('bookmark')">
        <IconSvg :name="post.bookmarked ? 'bookmark-filled' : 'bookmark'" :size="18" />
      </button>
    </footer>
    <InlineComments v-if="commentsMounted" v-show="commentsOpen" :post-id="post.id" @posted="emit('commented')" />
  </article>
</template>

<style scoped>
.post-row {
  --post-avatar-size: 38px;
  --post-avatar-gap: var(--ds-space-3);
  container-type: inline-size;
  padding: 6px var(--stream-gutter);
  scroll-margin-top: var(--stream-filters-height, 0px);
  contain-intrinsic-size: auto 218px;
  border-radius: var(--ds-radius-md);
  background: var(--ds-color-post);
  transition: background-color var(--dur-fast) var(--ds-ease);
}
@media (width < 48rem) {
  .post-row {
    --post-avatar-size: var(--ds-space-8);
    --post-avatar-gap: var(--ds-space-2);
    margin-inline: var(--ds-space-3);
    padding: var(--ds-space-2) var(--ds-space-4) var(--ds-space-1);
  }
}
.post-author {
  align-items: flex-start;
  padding-top: 11px;
  font-size: var(--ds-text-base);
  gap: var(--post-avatar-gap);
}
.post-author :deep(.av) {
  --av-size: var(--post-avatar-size);
  margin-bottom: -6px;
}
.post-author :deep(.av[data-tone]) {
  background: color-mix(in srgb, var(--av-color) 21%, var(--ds-color-surface));
}
.byline { display: flex; align-items: center; flex-wrap: wrap; min-width: 0; gap: 1px 10px; padding-bottom: 6px; }
.byline-name, .post-stamp, .pin-mark, .read-toggle { display: flex; align-items: center; gap: 6px; }
.byline-name { min-width: 0; line-height: 1.4; }
.post-stamp { flex: none; font-size: var(--ds-text-xs); line-height: 1.5; color: var(--ds-color-muted); }
.post-stamp span::before { content: '·'; margin-right: 6px; }
.pin-mark { color: var(--ds-color-post-pin); flex: none; gap: 3px; }
.post-body, .post-actions { margin-inline-start: calc(var(--post-avatar-size) + var(--post-avatar-gap)); }
.post-body { overflow-wrap: anywhere; }
.post-body h3, .post-body p { text-wrap: pretty; }
.post-title { font-size: var(--ds-text-lg); font-weight: var(--td-font-weight-semibold); line-height: 1.5; }
.post-message { font-size: var(--ds-text-md); line-height: var(--ds-leading-body); font-weight: 400; white-space: pre-wrap; }
.post-summary { margin-top: var(--ds-space-1); font-size: var(--ds-text-base); line-height: var(--ds-leading-body); color: var(--ds-color-text-2); }
.expanded-content { cursor: auto; margin-top: 10px; }
.read-toggle { color: var(--ds-color-brand-text); font-size: var(--ds-text-sm); min-height: 38px; cursor: pointer; }
.read-toggle:hover { text-decoration: underline; }
.post-images {
  display: flex;
  margin-top: 10px;
  max-width: 32rem;
}
.post-images button { min-width: 44px; min-height: 44px; }
.post-images:not(.post-gallery) img {
  width: auto;
  height: auto;
  max-height: min(23rem, 85cqi);
}
.post-gallery {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 6px;
}
.post-gallery:has(> :nth-child(2):last-child) { max-width: 26rem; }
.post-gallery button { aspect-ratio: 1; }
.post-gallery img { width: 100%; height: 100%; object-fit: cover; }
.post-meta, .post-actions {
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.post-meta { margin-inline-end: -12px; }
.post-meta time { font-variant-numeric: tabular-nums; }
.post-actions { margin-block-start: 2px; margin-inline-end: -8px; font-size: var(--ds-text-sm); gap: 10px; }
.post-board {
  font-size: var(--ds-text-xs);
  min-width: var(--ds-control-touch);
  overflow-wrap: anywhere;
}
.post-board:hover, .post-board:focus-visible {
  color: var(--ds-color-brand-text);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.post-action {
  border-radius: var(--ds-radius-control);
  transition: background-color var(--dur-fast) var(--ds-ease), color var(--dur-fast) var(--ds-ease);
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: var(--ds-control-touch);
  min-height: var(--ds-control-touch);
  padding-inline: 8px;
  text-decoration: none;
  cursor: pointer;
}
.post-action:hover, .post-action:focus-visible {
  color: var(--ds-color-brand-text);
}
@media (hover: hover) and (min-width: 48rem) {
  .post-row:hover:not(:has(.post-action[aria-expanded='true'])) { background: var(--ds-color-post-hover); }
  .post-action:hover { background: var(--ds-color-surface); }
}
/* Narrow rows need the full reading width, especially for a gallery or long names. */
@container (max-width: 30rem) {
  .post-meta { gap: var(--ds-space-2); margin-bottom: var(--ds-space-1); }
  .post-author { align-items: center; padding-top: 0; font-size: var(--ds-text-sm); }
  .post-author :deep(.av) { margin-bottom: 0; }
  .byline { column-gap: var(--ds-space-2); padding-bottom: 0; }
  .byline-name, .post-stamp { max-width: 100%; }
  .post-stamp { flex-wrap: wrap; }
  .post-body, .post-actions { margin-inline-start: 0; }
  .post-title { font-size: var(--ds-text-md); }
  .post-actions { gap: var(--ds-space-1); flex-wrap: wrap; }
  .post-board { flex: 1 1 var(--ds-control-touch); }
  .post-action { padding-inline: 6px; }
  .read-toggle { min-height: var(--ds-control-touch); }
}
.post-action[aria-pressed='true'] { color: var(--ds-color-post-liked); }
.post-action[aria-expanded='true'], .save-action[aria-pressed='true'] { color: var(--ds-color-brand-text); }
</style>
