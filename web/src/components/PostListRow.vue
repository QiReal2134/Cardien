<script setup lang="ts">
import { computed } from 'vue';
import { RouterLink, useRouter } from 'vue-router';
import { postHeading } from '@shared/seo';
import type { PostItem } from '@web/api/client';
import { displayAuthorName, formatRelativeTime, formatShanghaiFull } from '@web/utils/format';
import { extractPlainExcerpt, highlightSearchHtml } from '@web/utils/text';
import AvatarBadge from './AvatarBadge.vue';
import IconSvg from './IconSvg.vue';
import VerifiedBadges from './VerifiedBadges.vue';
import PostOverflow from './PostOverflow.vue';

const props = withDefaults(defineProps<{ post: PostItem; query: string; showPoll?: boolean }>(), { showPoll: true });
const emit = defineEmits<{
  author: [uid: string];
  preview: [url: string, images?: string[]];
  block: [];
  like: [];
  bookmark: [];
  report: [];
}>();

const router = useRouter();
const heading = computed(() => postHeading(props.post));
const hasTitle = computed(() => Boolean(props.post.title?.trim()));
const text = computed(() => extractPlainExcerpt(props.post.content, 160, hasTitle.value ? 'inline' : 'multiline'));
// Untitled posts read as a single message. Keep the short heading for action labels.
const message = computed(() => !hasTitle.value && !!text.value);
const title = computed(() => highlightSearchHtml(message.value ? text.value : heading.value, props.query));
const excerpt = computed(() => message.value || text.value === heading.value ? '' : highlightSearchHtml(text.value, props.query));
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
  if ((event.target as Element)?.closest('a, button') || window.getSelection()?.toString().trim()) return;
  void router.push('/post/' + props.post.id);
}
</script>

<template>
  <article
    :data-article="post.id"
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
          <span class="truncate font-medium">{{ displayAuthorName(post) }}</span>
          <VerifiedBadges
            v-if="!post.isAnonymous"
            :role="post.authorRole"
            :is-verified="post.authorIsVerified"
            size="xs"
          />
        </component>
      </header>
      <time :datetime="post.publishedAt ?? post.createdAt" :title="formatShanghaiFull(post.publishedAt ?? post.createdAt)" class="shrink-0">{{ formatRelativeTime(post.publishedAt ?? post.createdAt) }}</time>
      <div class="ml-auto flex shrink-0">
        <PostOverflow :post="post" :label="`更多操作，《${heading}》`" :bookmarked="post.bookmarked"
          @bookmark="emit('bookmark')" @report="emit('report')" />
      </div>
    </div>

    <div class="post-body">
      <h3 :class="message ? 'text-base font-normal leading-[1.7] line-clamp-4 whitespace-pre-line'
        : 'text-lg font-semibold leading-[1.5]'">
        <span v-if="post.isPinned" role="img" class="inline-flex align-middle mr-1 text-[var(--ds-color-accent-text)]" title="置顶" aria-label="置顶">
          <IconSvg name="pin" :size="15" />
        </span>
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
      <p
        v-if="excerpt"
        class="mt-1 text-[0.9375rem] leading-[1.65] text-[var(--ds-color-text-2)] line-clamp-3"
        v-html="excerpt"
      />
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
        class="post-board mr-auto min-w-0 min-h-11 truncate text-left cursor-pointer"
        @click="emit('block')"
      >{{ post.blockName }}</button>
      <button
        type="button"
        class="post-action"
        :aria-label="`点赞，《${heading}》，${post.likeCount ?? 0} 个赞`"
        :aria-pressed="Boolean(post.liked)"
        @click="emit('like')"
      >
        <IconSvg :name="post.liked ? 'heart-filled' : 'heart'" :size="17" />
        <span v-if="post.likeCount">{{ displayCount(post.likeCount) }}</span>
      </button>
      <RouterLink :to="`/post/${post.id}#comments`" class="post-action"
        :aria-label="`评论，《${heading}》，${post.commentCount ?? 0} 条评论`">
        <IconSvg name="comment" :size="17" />
        <span v-if="post.commentCount">{{ displayCount(post.commentCount) }}</span>
      </RouterLink>
    </footer>
  </article>
</template>

<style scoped>
.post-row {
  container-type: inline-size;
  --avatar-size: 36px;
  --avatar-gap: 12px;
  padding: 10px var(--stream-gutter) 5px;
}
.post-author { font-size: var(--ds-text-sm); }
.post-author :deep(.av) { --av-size: var(--avatar-size); }
.post-author .truncate { margin-inline-start: calc(var(--avatar-gap) - 4px); }
.post-body, .post-actions {
  margin-inline-start: calc(var(--avatar-size) + var(--avatar-gap));
}
.post-body { margin-block-start: 4px; overflow-wrap: anywhere; }
.post-body h3, .post-body p { text-wrap: pretty; }
.post-images {
  display: flex;
  margin-top: 10px;
  max-width: 26rem;
}
.post-images button { min-width: 44px; min-height: 44px; }
.post-images:not(.post-gallery) img {
  width: auto;
  height: auto;
  max-height: min(20rem, 85cqi);
}
.post-gallery {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 6px;
}
.post-gallery:has(> :nth-child(2):last-child) { max-width: 21rem; }
.post-gallery button { aspect-ratio: 1; }
.post-gallery img { width: 100%; height: 100%; object-fit: cover; }
.post-meta, .post-actions {
  font-size: var(--ds-text-xs);
  color: var(--ds-color-muted);
}
.post-meta { margin-inline-end: -12px; }
.post-meta time { font-variant-numeric: tabular-nums; }
.post-actions { margin-block-start: 2px; margin-inline-end: -8px; gap: 6px; }
.post-board:hover, .post-board:focus-visible {
  color: var(--ds-color-brand-text);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.post-row + .post-row::before {
  content: '';
  position: absolute;
  inset: 0 var(--stream-gutter) auto;
  border-top: 1px solid var(--ds-color-border);
}
.post-action {
  border-radius: var(--ds-radius-control);
  transition: background-color var(--dur-fast) var(--ds-ease), color var(--dur-fast) var(--ds-ease);
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 44px;
  min-height: 44px;
  padding-inline: 8px;
  text-decoration: none;
  cursor: pointer;
}
.post-action:hover, .post-action:focus-visible {
  color: var(--ds-color-brand-text);
}
@media (hover: hover) and (min-width: 48rem) {
  .post-action:hover { background: var(--ds-color-surface-soft); }
}
@container (max-width: 30rem) {
  .post-meta, .post-body, .post-actions { --avatar-size: 32px; --avatar-gap: 10px; }
  .post-meta { gap: 8px; }
  .post-actions { gap: 2px; }
  .post-action { padding-inline: 6px; }
}
@container (max-width: 22rem) {
  .post-body, .post-actions { margin-inline-start: 0; }
}
.post-action[aria-pressed='true'] { color: var(--ds-color-danger); }
</style>
