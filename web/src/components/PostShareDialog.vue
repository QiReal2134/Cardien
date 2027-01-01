<script setup lang="ts">
import { nextTick, ref, shallowRef, watch } from 'vue';
import { api } from '@web/api/client';
import { useModalA11y } from '@web/composables/useModalA11y';
import { useSiteStore } from '@web/stores/site';
import { canOfferShare } from '@web/utils/post-share';
import { renderPostCard } from '@web/utils/post-share-card';
import IconSvg from './IconSvg.vue';

const props = defineProps<{ postId: string }>();
const emit = defineEmits<{ close: [] }>();
const site = useSiteStore();
const dialog = ref<HTMLElement | null>(null);
const input = ref<HTMLInputElement>();
const link = ref('');
const preview = ref('');
const file = shallowRef<File>();
const message = ref('');
const manual = ref(false);
const canShare = typeof navigator.share === 'function';
useModalA11y(ref(true), dialog, { onClose: () => emit('close') });

watch([() => props.postId, () => site.config.loginWall], async ([id, wall], _, cleanup) => {
  let active = true;
  let objectUrl = '';
  cleanup(() => {
    active = false;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  });
  link.value = preview.value = '';
  file.value = undefined;
  manual.value = false;
  message.value = '正在生成卡片…';
  try {
    const { post, loginWall } = await api.getPost(id, { fresh: true });
    if (!active) return;
    if (post.id !== id || !canOfferShare(post) || post.publiclyVisible !== true) {
      message.value = '此帖无法公开分享';
      return;
    }
    const origin = document.querySelector<HTMLMetaElement>('meta[name="site-origin"]')?.content || location.origin;
    link.value = new URL(`/post/${id}`, origin).href;
    if (wall !== 'none' || loginWall !== 'none') {
      message.value = loginWall === undefined ? '仅可分享链接' : '仅限登录后查看';
      return;
    }
    const blob = await renderPostCard(post, site.config.siteName, link.value);
    if (!active) return;
    objectUrl = URL.createObjectURL(blob);
    preview.value = objectUrl;
    message.value = '';
    if (canShare && typeof File !== 'undefined') {
      file.value = new File([blob], `post-${id}.png`, { type: 'image/png' });
    }
  } catch {
    if (active) message.value = link.value ? '卡片生成失败，可复制链接' : '暂时无法分享此帖';
  }
}, { immediate: true });

async function copyLink() {
  try {
    await navigator.clipboard.writeText(link.value);
    site.notify('链接已复制', 'success');
  } catch {
    manual.value = true;
    await nextTick();
    input.value?.focus();
    input.value?.select();
  }
}

async function share() {
  const files = file.value ? [file.value] : [];
  try {
    await navigator.share(files.length && navigator.canShare?.({ files }) ? { files } : { url: link.value });
  } catch (error) {
    if ((error as Error)?.name !== 'AbortError') site.notify('分享失败，可复制链接', 'error');
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="ds-modal-backdrop" @click.self="emit('close')">
      <section ref="dialog" role="dialog" aria-modal="true" aria-label="分享帖子" tabindex="-1"
        class="ds-modal post-share outline-none">
        <div class="flex items-center justify-between">
          <h2 class="text-base font-semibold">分享帖子</h2>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--icon" aria-label="关闭" @click="emit('close')">
            <IconSvg name="x" :size="18" />
          </button>
        </div>
        <img v-if="preview" :src="preview" alt="帖子分享卡片，包含原帖二维码" class="share-card" />
        <p v-if="message" role="status" class="text-sm py-4 text-[var(--ds-color-text-2)]">{{ message }}</p>
        <input v-if="manual" ref="input" class="ds-input" readonly :value="link" aria-label="帖子链接" />
        <div v-if="link" class="share-actions flex gap-2 flex-wrap">
          <button type="button" class="ds-btn" :class="canShare || preview ? 'ds-btn--ghost' : 'ds-btn--primary'" @click="copyLink">复制链接</button>
          <a v-if="preview" class="ds-btn no-underline" :class="{ 'ds-btn--primary': !canShare }"
            :href="preview" :download="`post-${postId}.png`">保存图片</a>
          <button v-if="canShare" type="button" class="ds-btn ds-btn--primary" @click="share">分享</button>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.post-share {
  --ds-modal-width: 396px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 12px;
}
@media (min-width: 48rem) {
  .post-share { padding: 12px 16px 16px; }
}
.share-card {
  display: block;
  width: min(100%, 362px, 56dvh);
  margin: auto;
  border-radius: var(--ds-radius-sm);
  border: 1px solid var(--ds-color-border);
}
.post-share .ds-btn--icon { margin-right: -6px; }
.share-actions .ds-btn { padding-inline: 10px; flex: 1; }
</style>
