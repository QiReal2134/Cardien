<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import IconSvg from './IconSvg.vue';

const props = defineProps<{
  src: string | null;
  alt?: string;
}>();

const emit = defineEmits<{ close: [] }>();

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && props.src) {
    emit('close');
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div
      v-if="src"
      class="fixed inset-0 z-[75] flex items-center justify-center p-4 bg-black/80"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      @click.self="emit('close')"
    >
      <button
        type="button"
        class="fixed top-4 right-4 w-10 h-10 rounded-full flex items-center justify-center bg-black/60 text-white border border-white/20 cursor-pointer hover:bg-black/85"
        aria-label="关闭大图"
        @click="emit('close')"
      >
        <IconSvg name="x" :size="20" />
      </button>
      <img
        :src="src"
        :alt="alt || '图片预览'"
        class="max-w-[94vw] max-h-[88dvh] object-contain rounded-[var(--ds-radius-md)] shadow-2xl"
      />
    </div>
  </Teleport>
</template>
