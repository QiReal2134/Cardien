<script setup lang="ts">
import { RouterLink } from 'vue-router';
import IconSvg from './IconSvg.vue';
import { extractPlainExcerpt } from '@shared/excerpt';
import { postHeading } from '@shared/seo';
import type { PostItem } from '@web/api/client';

defineProps<{ siteName: string; intro: string; items: PostItem[]; canWrite: boolean;
  loading: boolean; error: string; moreError?: string; searching: boolean; query?: string; hasMore: boolean; loadingMore: boolean }>();
defineEmits<{ retry: []; more: []; clear: [] }>();
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' });
</script>
<template>
  <section class="blog-index">
    <header :class="{ compact: searching }">
      <p v-if="!searching" class="eyebrow">个人博客</p>
      <h1>{{ siteName }}</h1>
      <p v-if="intro && !searching" class="intro">{{ intro }}</p>
      <RouterLink v-if="canWrite && !searching" to="/compose" class="ds-btn ds-btn--primary ds-btn--sm">写文章</RouterLink>
    </header>
    <div class="section-label">
      <h2 v-if="searching" data-search-heading tabindex="-1">搜索结果<span class="sr-only">「{{ query }}」</span></h2>
      <h2 v-else>最新文章</h2>
      <button v-if="query" type="button" class="stream-query" :aria-label="`${query}，清除搜索`" @click="$emit('clear')">
        <span class="truncate">{{ query }}</span><IconSvg name="x" :size="16" />
      </button>
    </div>
    <p v-if="error" role="alert">{{ error }} <button class="ds-btn ds-btn--sm" @click="$emit('retry')">重试</button></p>
    <p v-else-if="loading" role="status">加载中…</p>
    <p v-else-if="!items.length" class="empty">{{ searching ? '未找到文章' : '暂无文章' }}</p>
    <template v-else>
      <article v-for="post in items" :key="post.id" :data-article="post.id">
        <time :datetime="post.publishedAt ?? post.createdAt">{{ date.format(new Date(post.publishedAt ?? post.createdAt)) }}</time>
        <h3><RouterLink :to="'/post/' + post.id">{{ postHeading(post) }}</RouterLink></h3>
        <p>{{ extractPlainExcerpt(post.content, 150) }}</p>
      </article>
      <p v-if="moreError" role="alert">{{ moreError }} <button class="ds-btn ds-btn--sm" @click="$emit('more')">重试</button></p>
      <button v-else-if="hasMore" class="ds-btn ds-btn--soft" :disabled="loadingMore" @click="$emit('more')">{{ loadingMore ? '加载中…' : '更多文章' }}</button>
    </template>
  </section>
</template>
<style scoped>
.blog-index { width: min(100%, 44rem); margin: 0 auto; padding: 0 1rem 2rem; overflow-wrap: anywhere; }
header { padding: clamp(2.5rem, 7vw, 5rem) 0 2rem; }
.eyebrow,.section-label,time,.empty { color: var(--ds-color-muted); font-size: .8125rem; }
h1,h3 { font-family: var(--ds-reading-font); color: var(--ds-color-text); font-weight: var(--td-font-weight-semibold); }
h1 { font-size: clamp(2rem, 5vw, 3rem); line-height: 1.3; margin: .6rem 0; }
.intro,article p { color: var(--ds-color-text-2); line-height: var(--ds-leading-reading); }
header a { margin-top: 1rem; }
.eyebrow { display: flex; align-items: center; gap: 10px; color: var(--ds-color-brand-text); }
.eyebrow::before { content: ''; width: 24px; height: 2px; background: var(--ds-color-indicator); }
.compact { padding-block: 24px 12px; }
.compact h1 { font-size: 1.5rem; }
.section-label { display: flex; align-items: center; justify-content: space-between; gap: 1rem; min-height: 44px; border-bottom: 1px solid var(--ds-color-border); }
.section-label h2 { font-weight: 600; flex: none; }
.blog-index > p { padding-block: 1.5rem; font-size: var(--ds-text-sm); }
[role="alert"] { color: var(--ds-color-danger); }
[role="alert"] button { margin-left: .75rem; }
@media (max-width: 767px) { .blog-index { padding-inline: 4px; } }
article,.empty { padding-block: 1.65rem; }
article { border-bottom: 1px solid var(--ds-color-border); }
h3 { font-size: clamp(1.25rem, 4vw, 1.5rem); margin-block: .45rem; }
h3 a:hover { color: var(--ds-color-brand-text); text-decoration: underline; text-underline-offset: .2em; }
.blog-index > button { margin-top: 1rem; }
</style>
