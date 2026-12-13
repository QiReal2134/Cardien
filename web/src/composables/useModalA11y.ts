import { nextTick, onUnmounted, watch, type Ref } from 'vue';

let openModalCount = 0;
let savedBodyOverflow = '';
const modalStack: Array<{ close?: () => void }> = [];

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) =>
      !el.closest('[aria-hidden="true"]') &&
      el.getClientRects().length > 0 &&
      getComputedStyle(el).visibility !== 'hidden'
  );
}

export function useModalA11y(
  isOpen: Ref<boolean>,
  containerRef: Ref<HTMLElement | null>,
  options: {
    onClose?: () => void;
    initialFocus?: Ref<HTMLElement | null>;
  } = {}
) {
  let previousActive: HTMLElement | null = null;
  let stackEntry: { close?: () => void } | null = null;
  let listening = false;

  function onKeydown(e: KeyboardEvent) {
    if (!isOpen.value || e.isComposing || e.defaultPrevented) return;
    // Only the top-most modal handles Escape / Tab trap
    if (modalStack.length && modalStack[modalStack.length - 1] !== stackEntry) {
      return;
    }

    if (e.key === 'Escape' && options.onClose) {
      e.preventDefault();
      e.stopPropagation();
      options.onClose();
      return;
    }

    if (e.key === 'Tab' && containerRef.value) {
      const focusables = getFocusableElements(containerRef.value);
      if (focusables.length === 0) {
        e.preventDefault();
        containerRef.value.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement as HTMLElement | null;

      if (e.shiftKey) {
        if (!active || active === first || !containerRef.value.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !containerRef.value.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    }
  }

  function activate() {
    if (listening) return;
    listening = true;
    previousActive = document.activeElement as HTMLElement | null;

    if (openModalCount === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    openModalCount++;

    stackEntry = { close: options.onClose };
    modalStack.push(stackEntry);
    window.addEventListener('keydown', onKeydown, true);

    void nextTick(() => {
      if (!isOpen.value) return;
      if (options.initialFocus?.value) {
        options.initialFocus.value.focus();
        return;
      }
      if (containerRef.value) {
        const focusables = getFocusableElements(containerRef.value);
        if (focusables.length > 0) {
          focusables[0].focus();
        } else {
          containerRef.value.focus();
        }
      }
    });
  }

  function deactivate() {
    if (!listening) return;
    listening = false;
    window.removeEventListener('keydown', onKeydown, true);

    if (stackEntry) {
      const idx = modalStack.lastIndexOf(stackEntry);
      if (idx !== -1) modalStack.splice(idx, 1);
      stackEntry = null;
    }

    openModalCount = Math.max(0, openModalCount - 1);
    if (openModalCount === 0) {
      document.body.style.overflow = savedBodyOverflow;
    }

    if (
      previousActive &&
      typeof previousActive.focus === 'function' &&
      document.contains(previousActive)
    ) {
      previousActive.focus();
    }
    previousActive = null;
  }

  watch(
    isOpen,
    (open) => {
      if (open) {
        activate();
      } else {
        deactivate();
      }
    },
    { immediate: true }
  );

  onUnmounted(() => {
    deactivate();
  });
}
