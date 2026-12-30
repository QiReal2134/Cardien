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
  preview: [url: string];
  block: [];
  like: [];
  bookmark: [];
  report: [];
}>();

const router = useRouter();
const heading = computed(() => postHeading(props.post));
const title = computed(() => highlightSearchHtml(heading.value, props.query));
const excerpt = computed(() => highlightSearchHtml(extractPlainExcerpt(props.post.content, 160), props.query));
const authorId = computed(() => props.post.isAnonymous ? null : props.post.authorId);
const thumbnail = computed(() => props.post.media?.find(item => item.url &&
  (item.mediaKind === 'image' || (!item.mediaKind && (!item.mimeType || item.mimeType.startsWith('image/')))))?.url);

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
    <div class="flex items-start gap-3 md:gap-5">
      <div class="min-w-0 flex-1">
        <h3 class="text-[1.0625rem] md:text-[1.1875rem] font-semibold leading-[1.5] [overflow-wrap:anywhere]">
          <span v-if="post.isPinned" role="img" class="inline-flex align-middle mr-1 text-[var(--ds-color-accent-text)]" title="置顶" aria-label="置顶">
            <IconSvg name="pin" :size="15" />
          </span>
          <RouterLink
            :to="`/post/${post.id}`"
            class="hover:text-[var(--ds-color-brand-text)] no-underline"
            v-html="title"
          />
          <span v-if="post.status === 'pending'" class="ds-badge ds-badge--accent ml-1">审核中</span>
          <span v-else-if="post.status === 'folded'" class="ds-badge ds-badge--danger ml-1">已折叠</span>
          <span v-if="showPoll && post.poll?.options?.length" role="img" class="inline-flex align-middle ml-1 text-[var(--ds-color-muted)]" title="含投票" aria-label="含投票">
            <IconSvg name="poll" :size="15" />
          </span>
        </h3>
        <p
          v-if="excerpt"
          class="mt-1.5 text-[0.9375rem] leading-[1.7] text-[var(--ds-color-text-2)] line-clamp-2 [overflow-wrap:anywhere]"
          v-html="excerpt"
        />
      </div>
      <button
        v-if="thumbnail"
        type="button"
        :aria-label="`预览图片，《${heading}》`"
        class="w-[24%] max-w-32 aspect-square md:aspect-[3/2] shrink-0 overflow-hidden rounded-[var(--ds-radius-sm)] bg-[var(--ds-color-surface-soft)] cursor-zoom-in"
        @click="emit('preview', thumbnail)"
      >
        <img :src="thumbnail" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" class="w-full h-full object-cover" />
      </button>
    </div>

    <div class="post-meta flex items-center gap-2 mt-1.5 -mr-2 text-[0.8125rem] text-[var(--ds-color-muted)]">
      <header class="min-w-0">
        <component
          :is="authorId ? 'button' : 'span'"
          :type="authorId ? 'button' : undefined"
          class="inline-flex items-center min-w-0 max-w-full gap-1.5 min-h-11 text-left align-middle"
          :class="{ 'cursor-pointer hover:text-[var(--ds-color-brand-text)]': authorId }"
          @click="authorId && emit('author', authorId)"
        >
          <AvatarBadge
            :name="post.authorName"
            :avatar-url="post.isAnonymous ? null : post.authorAvatarUrl"
            :anonymous="Boolean(post.isAnonymous)"
            size="sm"
          />
          <span class="truncate text-[var(--ds-color-text-2)]">{{ displayAuthorName(post) }}</span>
          <VerifiedBadges
            v-if="!post.isAnonymous"
            :role="post.authorRole"
            :is-verified="post.authorIsVerified"
            size="xs"
          />
        </component>
      </header>
      <time :datetime="post.publishedAt ?? post.createdAt" :title="formatShanghaiFull(post.publishedAt ?? post.createdAt)" class="shrink-0">{{ formatRelativeTime(post.publishedAt ?? post.createdAt) }}</time>
      <button
        v-if="post.blockName"
        type="button"
        class="post-board min-w-0 min-h-11 truncate text-left cursor-pointer hover:text-[var(--ds-color-brand-text)]"
        @click="emit('block')"
      >
        <span aria-hidden="true" class="mr-0.5">#</span>{{ post.blockName }}
      </button>
      <div class="post-actions flex items-center ml-auto shrink-0 tabular-nums">
        <button
          type="button"
          class="post-action"
          :aria-label="`点赞，《${heading}》，${post.likeCount ?? 0} 个赞`"
          :aria-pressed="Boolean(post.liked)"
          @click="emit('like')"
        >
          <IconSvg :name="post.liked ? 'heart-filled' : 'heart'" :size="17" />
          <span v-if="post.likeCount">{{ post.likeCount }}</span>
        </button>
        <RouterLink :to="`/post/${post.id}#comments`" class="post-action"
          :aria-label="`评论，《${heading}》，${post.commentCount ?? 0} 条评论`">
          <IconSvg name="comment" :size="17" />
          <span v-if="post.commentCount">{{ post.commentCount }}</span>
        </RouterLink>
        <PostOverflow :label="`更多操作，《${heading}》`" :bookmarked="post.bookmarked"
          @bookmark="emit('bookmark')" @report="emit('report')" />
      </div>
    </div>
  </article>
</template>

<style scoped>
.post-row {
  padding: 16px var(--stream-gutter) 8px;
  transition: background-color var(--dur-fast) var(--ds-ease);
}
.post-row h3 { text-wrap: pretty; }
.post-row p { text-wrap: pretty; }
.post-meta time { font-variant-numeric: tabular-nums; }
.post-board {
  max-width: 26%;
  padding-inline: 6px;
  color: var(--ds-color-brand-text);
  font-weight: 500;
}
.post-board:hover { text-decoration: underline; text-underline-offset: 3px; }
@media (min-width: 768px) {
  .post-row { padding-block: 20px 10px; }
  .post-meta { gap: 12px; }
}
@media (hover: hover) and (min-width: 768px) {
  .post-row:hover { background: var(--ds-color-surface-soft); }
}
.post-row + .post-row::before {
  content: '';
  position: absolute;
  inset: 0 var(--stream-gutter) auto;
  border-top: 1px solid var(--ds-color-border);
}
.post-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-width: 44px;
  min-height: 44px;
  padding-inline: 7px;
  text-decoration: none;
  cursor: pointer;
}
.post-action:hover, .post-action:focus-visible {
  color: var(--ds-color-brand-text);
  background: var(--ds-color-brand-soft);
  border-radius: var(--ds-radius-sm);
}
.post-action > span { max-width: 5em; overflow: hidden; text-overflow: ellipsis; }
@media (max-width: 460px) {
  .post-meta { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 6px; }
  .post-meta time { justify-self: end; margin-right: 8px; }
  .post-board { max-width: 100%; justify-self: start; padding-inline: 0; }
  .post-actions { grid-column: 2; }
  .post-action { gap: 4px; padding-inline: 5px; }
  .post-action > span { max-width: 3.5em; }
}
.post-action[aria-pressed='true'] { color: var(--ds-color-danger); }
</style>
