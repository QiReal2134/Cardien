<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useDmStore, type DmPopupItem } from '@web/stores/dm';
import { formatRelativeTime } from '@web/utils/format';
import { sanitizeInternalPath } from '@web/utils/text';
import IconSvg from './IconSvg.vue';

const dm = useDmStore();
const router = useRouter();

function open(item: DmPopupItem) {
  dm.dismiss(item.id);
  void dm.markRead(item.id);
  void router.push(sanitizeInternalPath(item.link, '/messages'));
}
</script>

<template>
  <Teleport to="body">
    <TransitionGroup
      name="ds-slide-down"
      tag="div"
      class="fixed top-[72px] left-1/2 -translate-x-1/2 z-[79] flex flex-col gap-2 w-[min(380px,calc(100vw-24px))] pointer-events-none"
    >
      <div
        v-for="p in dm.popups"
        :key="p.id"
        role="status"
        aria-live="polite"
        class="ds-popover pointer-events-auto rounded-[var(--ds-radius-lg)] flex items-center pr-1"
        @mouseenter="dm.hold(p.id)"
        @mouseleave="dm.release(p.id)"
        @focusin="dm.hold(p.id)"
        @focusout="dm.release(p.id)"
      >
        <button
          type="button"
          class="flex-1 min-w-0 flex items-center gap-3 pl-4 py-3 text-left cursor-pointer"
          @click="open(p)"
        >
          <span class="w-10 h-10 rounded-full inline-flex items-center justify-center shrink-0 bg-[var(--ds-color-brand-soft)] text-[var(--ds-color-brand-text)]">
            <IconSvg name="mail" :size="20" />
          </span>
          <span class="min-w-0 flex-1">
            <span class="flex items-center justify-between gap-2">
              <span class="sr-only">查看私信：</span>
              <span class="font-semibold truncate">{{ p.peerName }}</span>
              <time :datetime="p.createdAt" class="text-xs text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                {{ formatRelativeTime(p.createdAt) }}
              </time>
            </span>
            <span v-if="p.content" class="mt-0.5 text-sm text-[var(--ds-color-text-2)] line-clamp-2 break-words">
              {{ p.content }}
            </span>
          </span>
        </button>
        <button
          type="button"
          class="w-11 h-11 rounded-full inline-flex items-center justify-center text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-soft)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors shrink-0"
          aria-label="关闭"
          @click="dm.dismiss(p.id)"
        >
          <IconSvg name="x" :size="16" />
        </button>
      </div>
    </TransitionGroup>
  </Teleport>
</template>
