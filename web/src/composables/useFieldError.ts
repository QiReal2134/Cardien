import { nextTick, ref } from 'vue';

/** A single validation message, linked to the first invalid control. */
export function useFieldError(messageId: string) {
  const invalidId = ref('');
  const error = ref('');
  function clearError() {
    invalidId.value = '';
    error.value = '';
  }
  function field(id: string) {
    return {
      id,
      'aria-invalid': invalidId.value === id ? 'true' as const : undefined,
      'aria-describedby': invalidId.value === id ? messageId : undefined,
      onInput: () => { if (invalidId.value === id) clearError(); },
    };
  }
  function fail(id: string, message: string) {
    invalidId.value = id;
    error.value = message;
    void nextTick(() => {
      if (invalidId.value !== id) return;
      const control = document.getElementById(id);
      control?.focus({ preventScroll: true });
      control?.scrollIntoView?.({ block: 'center' });
    });
  }
  return { error, invalidId, field, fail, clearError };
}
