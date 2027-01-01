<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { api, ApiError, type CustomPageItem } from '@web/api/client';
import MarkdownBody from '@web/components/MarkdownBody.vue';
import { setCustomPageMetadata } from '@web/utils/seo';

const route = useRoute();
const slug = computed(() => String(route.params.slug || '').trim().toLowerCase());
const page = ref<CustomPageItem | null>(null);
const loading = ref(true);
const error = ref('');
let loadSeq = 0;
let isUnmounted = false;

async function load() {
  const currentSlug = slug.value;
  const seq = ++loadSeq;
  if (!currentSlug) {
    page.value = null;
    error.value = '页面不存在';
    loading.value = false;
    setCustomPageMetadata(null);
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    const res = await api.getPage(currentSlug);
    if (isUnmounted || seq !== loadSeq) return;
    page.value = res.page;
    setCustomPageMetadata(res.page ?? null);
  } catch (err) {
    if (isUnmounted || seq !== loadSeq) return;
    page.value = null;
    error.value = err instanceof ApiError ? err.message : '页面不存在';
    setCustomPageMetadata(null);
  } finally {
    if (!isUnmounted && seq === loadSeq) {
      loading.value = false;
    }
  }
}

watch(slug, () => { void load(); }, { immediate: true });
onUnmounted(() => {
  isUnmounted = true;
  ++loadSeq;
  setCustomPageMetadata(null);
});
</script>

<template>
  <div class="blog-page ds-mobile-flat">
    <p v-if="loading" class="state-msg">加载中…</p>
    <div v-else-if="error" class="state-msg flex flex-col items-center gap-3">
      <p role="alert" class="text-[var(--ds-color-danger)]">{{ error }}</p>
      <button type="button" class="ds-btn ds-btn--sm" @click="load">重试</button>
    </div>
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
.page-head h1 { font-family: var(--ds-reading-font); font-size: var(--ds-text-2xl); font-weight: var(--td-font-weight-semibold); }
.state-msg { padding: 48px 12px; text-align: center; color: var(--ds-color-text-3); font-size: var(--ds-text-sm); }
</style>
