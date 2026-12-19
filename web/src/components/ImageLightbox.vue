<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useModalA11y } from '@web/composables/useModalA11y';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  src: string | null;
  images?: string[];
  initialIndex?: number;
  alt?: string;
}>();

const emit = defineEmits<{ close: [] }>();

const dialogRef = ref<HTMLElement | null>(null);
const closeBtnRef = ref<HTMLButtonElement | null>(null);
const currentIndex = ref(0);

const gallery = computed(() => {
  if (props.images && props.images.length > 0) return props.images;
  return props.src ? [props.src] : [];
});

const activeSrc = computed(() => (props.src ? gallery.value[currentIndex.value] || props.src : null));
const hasMultiple = computed(() => gallery.value.length > 1);
const isOpen = computed(() => Boolean(props.src));

watch(
  () => [props.src, props.initialIndex, props.images] as const,
  () => {
    if (!props.src) return;
    if (typeof props.initialIndex === 'number' && props.initialIndex >= 0 && props.initialIndex < gallery.value.length) {
      currentIndex.value = props.initialIndex;
    } else {
      const idx = gallery.value.indexOf(props.src);
      currentIndex.value = idx >= 0 ? idx : 0;
    }
  },
  { immediate: true }
);

function prev() {
  if (!hasMultiple.value) return;
  currentIndex.value = (currentIndex.value - 1 + gallery.value.length) % gallery.value.length;
}

function next() {
  if (!hasMultiple.value) return;
  currentIndex.value = (currentIndex.value + 1) % gallery.value.length;
}

useModalA11y(isOpen, dialogRef, {
  onClose: () => emit('close'),
  initialFocus: closeBtnRef,
});

function onKeydown(e: KeyboardEvent) {
  if (!isOpen.value || !hasMultiple.value || e.defaultPrevented) return;
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    prev();
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    next();
  }
}

watch(
  isOpen,
  (open, _, onCleanup) => {
    if (!open || typeof window === 'undefined') return;
    window.addEventListener('keydown', onKeydown);
    onCleanup(() => window.removeEventListener('keydown', onKeydown));
  },
  { immediate: true }
);
</script>

<template>
  <Teleport to="body">
    <Transition name="ds-lightbox" appear>
      <div
        v-if="isOpen && activeSrc"
        ref="dialogRef"
        tabindex="-1"
        class="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-black/80 outline-none"
        role="dialog"
        aria-modal="true"
        aria-label="图片预览"
        @click.self="emit('close')"
      >
      <button
        ref="closeBtnRef"
        type="button"
        class="ds-glass-clear fixed top-4 right-4 w-11 h-11 rounded-full flex items-center justify-center cursor-pointer transition-all active:scale-95"
        aria-label="关闭大图"
        @click="emit('close')"
      >
        <IconSvg name="x" :size="20" />
      </button>

      <button
        v-if="hasMultiple"
        type="button"
        class="ds-glass-clear fixed left-3 sm:left-5 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full flex items-center justify-center cursor-pointer transition-all active:scale-95"
        aria-label="上一张"
        @click.stop="prev"
      >
        <IconSvg name="chevron-left" :size="22" />
      </button>

      <img
        :src="activeSrc"
        :alt="alt || '图片预览'"
        decoding="async"
        referrerpolicy="no-referrer"
        class="max-w-[94vw] max-h-[86dvh] object-contain rounded-[var(--ds-radius-md)] shadow-2xl select-none"
      />

      <button
        v-if="hasMultiple"
        type="button"
        class="ds-glass-clear fixed right-3 sm:right-5 top-1/2 -translate-y-1/2 w-11 h-11 rounded-full flex items-center justify-center cursor-pointer transition-all active:scale-95"
        aria-label="下一张"
        @click.stop="next"
      >
        <IconSvg name="chevron-right" :size="22" />
      </button>

      <div
        v-if="hasMultiple"
        class="ds-glass-clear fixed bottom-5 left-1/2 -translate-x-1/2 px-3 py-1 rounded-full text-[0.75rem] tabular-nums"
      >
        {{ currentIndex + 1 }} / {{ gallery.length }}
      </div>
      </div>
    </Transition>
  </Teleport>
</template>
