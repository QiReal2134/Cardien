import { reactive } from 'vue';

export interface ConfirmOptions {
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface ConfirmState {
  open: boolean;
  title: string;
  message: string;
  confirmText: string;
  cancelText: string;
  danger: boolean;
  resolve: ((value: boolean) => void) | null;
}

export const confirmState = reactive<ConfirmState>({
  open: false,
  title: '',
  message: '',
  confirmText: '确认',
  cancelText: '取消',
  danger: false,
  resolve: null,
});

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  if (confirmState.resolve) {
    confirmState.resolve(false);
  }
  confirmState.title = options.title;
  confirmState.message = options.message;
  confirmState.confirmText = options.confirmText || '确认';
  confirmState.cancelText = options.cancelText || '取消';
  confirmState.danger = Boolean(options.danger);
  confirmState.open = true;

  return new Promise<boolean>((resolve) => {
    confirmState.resolve = resolve;
  });
}

export function resolveConfirm(result: boolean): void {
  const fn = confirmState.resolve;
  confirmState.resolve = null;
  confirmState.open = false;
  if (fn) fn(result);
}
