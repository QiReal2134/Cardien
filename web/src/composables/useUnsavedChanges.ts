import { onUnmounted, watch } from 'vue';
import { onBeforeRouteLeave, onBeforeRouteUpdate, type LocationQuery } from 'vue-router';
import { confirmAction } from './useConfirm';

export function useUnsavedChanges(
  dirty: () => boolean,
  message: string,
  options: { flush?: () => void; queryKey?: (query: LocationQuery) => string } = {}
) {
  function beforeUnload(event: BeforeUnloadEvent) {
    options.flush?.();
    if (!dirty()) return;
    event.preventDefault();
    event.returnValue = '';
  }

  watch(dirty, (active) => {
    if (active) window.addEventListener('beforeunload', beforeUnload);
    else window.removeEventListener('beforeunload', beforeUnload);
  }, { immediate: true, flush: 'sync' });
  onUnmounted(() => window.removeEventListener('beforeunload', beforeUnload));

  function guard() {
    options.flush?.();
    return !dirty() || confirmAction({
      title: '放弃更改？', message, confirmText: '放弃', danger: true,
    });
  }
  onBeforeRouteLeave(guard);
  const key = options.queryKey;
  if (key) {
    onBeforeRouteUpdate((to, from) => key(to.query) === key(from.query) || guard());
  }
}
