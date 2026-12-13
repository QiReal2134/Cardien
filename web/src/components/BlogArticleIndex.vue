<script setup lang="ts">
import { RouterLink } from 'vue-router';
import { extractPlainExcerpt } from '@shared/excerpt';
import { postHeading } from '@shared/seo';
import type { PostItem } from '@web/api/client';

defineProps<{ siteName: string; intro: string; items: PostItem[]; canWrite: boolean;
  loading: boolean; error: string; moreError?: string; searching: boolean; hasMore: boolean; loadingMore: boolean }>();
defineEmits<{ retry: []; more: [] }>();
const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'long' });
</script>
<template>
  <section class="blog-index">
    <header>
      <p class="eyebrow">个人博客</p>
      <h1>{{ siteName }}</h1>
      <p v-if="intro" class="intro">{{ intro }}</p>
      <RouterLink v-if="canWrite" to="/compose" class="ds-btn ds-btn--primary ds-btn--sm">写文章</RouterLink>
    </header>
    <h2 class="section-label">{{ searching ? '搜索结果' : '最新文章' }}</h2>
    <p v-if="error" role="alert">{{ error }} <button class="ds-btn ds-btn--sm" @click="$emit('retry')">重试</button></p>
    <p v-else-if="loading" role="status">加载中…</p>
    <p v-else-if="!items.length" class="empty">{{ searching ? '未找到文章' : '暂无文章' }}</p>
    <template v-else>
      <article v-for="post in items" :key="post.id">
        <time :datetime="post.createdAt">{{ date.format(new Date(post.createdAt)) }}</time>
        <h3><RouterLink :to="'/post/' + post.id">{{ postHeading(post) }}</RouterLink></h3>
        <p>{{ extractPlainExcerpt(post.content, 150) }}</p>
      </article>
      <p v-if="moreError" role="alert">{{ moreError }} <button class="ds-btn ds-btn--sm" @click="$emit('more')">重试</button></p>
      <button v-else-if="hasMore" class="ds-btn" :disabled="loadingMore" @click="$emit('more')">{{ loadingMore ? '加载中…' : '更多文章' }}</button>
    </template>
  </section>
</template>
<style scoped>
.blog-index { width: min(100%, 44rem); margin: 0 auto; padding: 0 1rem 4rem; overflow-wrap: anywhere; }
header { padding: clamp(2.5rem, 7vw, 5rem) 0 2rem; }
.eyebrow,.section-label,time,.empty { color: var(--ds-color-muted); font-size: .8125rem; }
h1,h3 { font-family: ui-serif, 'Songti SC', 'SimSun', serif; color: var(--ds-color-text); }
h1 { font-size: clamp(2.2rem, 7vw, 4rem); font-weight: 650; line-height: 1.2; margin: .6rem 0; }
.intro,article p { color: var(--ds-color-text-2); line-height: 1.8; }
header a { margin-top: 1rem; }
.section-label { border-bottom: 1px solid var(--ds-color-border); padding-bottom: .75rem; }
article,.empty { padding-block: 1.65rem; }
article { border-bottom: 1px solid var(--ds-color-border); }
h3 { font-size: clamp(1.25rem, 4vw, 1.6rem); font-weight: 650; margin-block: .45rem; }
h3 a:hover { text-decoration: underline; }
.blog-index > button { margin-top: 1rem; }
</style>
