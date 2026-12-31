<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import type { PostItem } from '@web/api/client';
import { canOfferShare, PostShareDialog } from '@web/utils/post-share';
import IconSvg from './IconSvg.vue';

const props = withDefaults(defineProps<{
  label?: string;
  post?: PostItem;
  bookmarked?: boolean;
  onBookmark?: () => void;
  canReport?: boolean;
  direction?: 'up' | 'down';
}>(), { label: '更多操作', canReport: true, direction: 'up' });
defineEmits<{ report: [] }>();

const open = ref(false);
const sharing = ref(false);
const trigger = ref<HTMLButtonElement>();
const panel = ref<HTMLDivElement>();

function returnFocus() {
  trigger.value?.focus({ preventScroll: true });
}

function close() {
  open.value = false;
  returnFocus();
}

function outside(event: Event) {
  const target = event.target as Node;
  if (!trigger.value?.contains(target) && !panel.value?.contains(target)) open.value = false;
}

function dismiss(event: Event) {
  if (event.target instanceof Node && panel.value?.contains(event.target)) return;
  open.value = false;
}

// The list uses content-visibility, so a nested popup would be clipped by its row.
watch(open, async (shown, _, cleanup) => {
  if (!shown) return;
  await nextTick();
  const anchor = trigger.value?.getBoundingClientRect();
  const box = panel.value;
  if (!anchor || !box) return;
  const { offsetHeight: height, offsetWidth: width } = box;
  const above = anchor.top - 4 - height;
  const below = anchor.bottom + 4;
  const up = props.direction === 'up' ? above >= 8 : below + height > window.innerHeight - 8;
  box.style.top = Math.max(8, Math.min(up ? above : below, window.innerHeight - height - 8)) + 'px';
  box.style.left = Math.max(8, Math.min(anchor.right - width, document.documentElement.clientWidth - width - 8)) + 'px';
  box.querySelector<HTMLElement>('button:enabled, a[href]')?.focus({ preventScroll: true });
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside);
  document.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss);
  cleanup(() => {
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
    document.removeEventListener('scroll', dismiss, true);
    window.removeEventListener('resize', dismiss);
  });
});

function onTab(event: KeyboardEvent) {
  const items = panel.value?.querySelectorAll('button:enabled, a[href]');
  if (!items?.length) return;
  if (event.target === items[event.shiftKey ? 0 : items.length - 1]) {
    close();
    if (event.shiftKey) event.preventDefault();
  }
}
</script>

<template>
  <button
    ref="trigger"
    type="button"
    class="inline-flex items-center justify-center w-11 h-11 shrink-0 rounded-full cursor-pointer text-[var(--ds-color-muted)] hover:text-[var(--ds-color-text)] hover:bg-[var(--ds-color-surface-soft)]"
    :aria-label="label"
    :aria-expanded="open"
    @click.stop="open = !open"
    @keydown.esc.stop="close"
  >
    <IconSvg name="more" :size="19" />
  </button>
  <!-- Restore the trigger before a menu action opens a dialog, not after it takes focus. -->
  <Teleport to="body">
    <div
      v-if="open"
      ref="panel"
      class="post-overflow ds-popover fixed z-50 min-w-36 max-h-[calc(100vh-16px)] overflow-y-auto p-1 rounded-[var(--ds-radius-md)]"
      role="group"
      :aria-label="label"
      @keydown.esc.stop.prevent="close"
      @keydown.tab="onTab"
      @click.capture="returnFocus"
      @click="open = false"
    >
      <button v-if="onBookmark" type="button" @click="onBookmark()">
        <IconSvg :name="bookmarked ? 'bookmark-filled' : 'bookmark'" :size="17" />
        {{ bookmarked ? '取消收藏' : '收藏' }}
      </button>
      <button v-if="post && canOfferShare(post)" type="button" @click="sharing = true">
        <IconSvg name="share" :size="17" />
        分享
      </button>
      <slot />
      <button v-if="canReport" type="button" @click="$emit('report')">
        <IconSvg name="flag" :size="17" />
        举报
      </button>
    </div>
  </Teleport>
  <PostShareDialog v-if="sharing && post && canOfferShare(post)" :post-id="post.id" @close="sharing = false" />
</template>

<style scoped>
.post-overflow > :deep(:is(button, a)) {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding: 0 12px;
  cursor: pointer;
  color: var(--ds-color-text);
  font-size: var(--ds-text-base);
  text-decoration: none;
  border-radius: var(--ds-radius-sm);
}
.post-overflow > :deep(:is(button, a):hover) {
  background: var(--ds-color-surface-soft);
}
</style>
