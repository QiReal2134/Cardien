<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiError, type CustomPageItem } from '@web/api/client';
import MarkdownBody from '@web/components/MarkdownBody.vue';

const route = useRoute();
const slug = computed(() => String(route.params.slug || '').trim().toLowerCase());
const page = ref<CustomPageItem | null>(null);
const loading = ref(true);
const error = ref('');

async function load() {
  if (!slug.value) return;
  loading.value = true;
  error.value = '';
  try {
    const res = await api.getPage(slug.value);
    page.value = res.page;
    if (res.page?.title && typeof document !== 'undefined') {
      document.title = `${res.page.title}`;
    }
  } catch (err) {
    page.value = null;
    error.value = err instanceof ApiError ? err.message : '页面不存在';
  } finally {
    loading.value = false;
  }
}

onMounted(load);
watch(slug, load);
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <p v-if="loading" class="state-msg">加载中…</p>
    <p v-else-if="error" class="state-msg text-[var(--ds-color-danger)]">{{ error }}</p>
    <article v-else-if="page" class="custom-page">
      <header class="page-head">
        <h1>{{ page.title }}</h1>
        <p v-if="page.summary" class="text-sm text-[var(--ds-color-text-3)] mt-1">{{ page.summary }}</p>
      </header>
      <MarkdownBody :source="page.content || ''" />
    </article>
  </div>
</template>

<style scoped>
.blog-page { padding: 20px var(--stream-gutter); max-width: 820px; margin-inline: auto; }
.page-head { margin-bottom: 20px; border-bottom: 1px solid var(--ds-color-border); padding-bottom: 12px; }
.page-head h1 { font-size: var(--ds-text-2xl); font-weight: 700; }
.state-msg { padding: 48px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
</style>
