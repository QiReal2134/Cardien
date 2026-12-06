<script setup lang="ts">
import { useRouter } from 'vue-router';
import { useDmStore, type DmPopupItem } from '@web/stores/dm';
import { formatRelativeTime } from '@web/utils/format';
import IconSvg from './IconSvg.vue';

const dm = useDmStore();
const router = useRouter();

function open(item: DmPopupItem) {
  dm.dismiss(item.id);
  void dm.markRead(item.id);
  void router.push(item.link || '/messages');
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
        class="ds-glass pointer-events-auto rounded-[var(--ds-radius-lg)] p-3.5 flex flex-col gap-2.5"
        @mouseenter="dm.hold(p.id)"
        @mouseleave="dm.release(p.id)"
        @focusin="dm.hold(p.id)"
        @focusout="dm.release(p.id)"
      >
        <div class="flex items-start gap-2.5">
          <span
            class="relative w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
            style="background: var(--ds-color-brand-soft); color: var(--ds-color-brand-text)"
          >
            <IconSvg name="mail" :size="16" />
            <span
              aria-hidden="true"
              class="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
              style="background: var(--ds-color-danger-solid); border-color: var(--ds-color-surface)"
            />
          </span>

          <div class="min-w-0 flex-1">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[0.8125rem] font-semibold text-[var(--ds-color-text)] truncate">
                {{ p.peerName }} 发来私信
              </span>
              <span class="text-[0.6875rem] text-[var(--ds-color-text-3)] tabular-nums shrink-0">
                {{ formatRelativeTime(p.createdAt) }}
              </span>
            </div>
            <p
              v-if="p.content"
              class="mt-0.5 text-[0.8125rem] leading-snug text-[var(--ds-color-text-2)] line-clamp-3 break-words"
            >
              {{ p.content }}
            </p>
          </div>

          <button
            type="button"
            class="w-6 h-6 rounded-full inline-flex items-center justify-center border-0 bg-transparent text-[var(--ds-color-text-3)] hover:bg-[var(--ds-color-surface-soft)] hover:text-[var(--ds-color-text)] cursor-pointer transition-colors shrink-0"
            aria-label="关闭"
            @click="dm.dismiss(p.id)"
          >
            <IconSvg name="x" :size="13" />
          </button>
        </div>

        <div class="flex items-center justify-end gap-2">
          <button type="button" class="ds-btn ds-btn--sm" @click="dm.dismiss(p.id)">忽略</button>
          <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" @click="open(p)">查看</button>
        </div>
      </div>
    </TransitionGroup>
  </Teleport>
</template>
