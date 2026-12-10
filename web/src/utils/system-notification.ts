export type SystemNotificationPermission = NotificationPermission | 'unsupported';

export interface SystemNotificationPayload {
  id: string;
  title: string;
  body?: string;
  url?: string;
  tag?: string;
  icon?: string;
}

export interface SystemNotificationClickDetail {
  url: string;
  notificationId: string;
}

type ClickHandler = (detail: SystemNotificationClickDetail) => void;

let swRegisterPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let swMessageBound = false;
const clickHandlers = new Set<ClickHandler>();

function emitClick(detail: SystemNotificationClickDetail): void {
  for (const handler of clickHandlers) {
    try {
      handler(detail);
    } catch {
      // ignore handler errors
    }
  }
}

export function onSystemNotificationClick(handler: ClickHandler): () => void {
  clickHandlers.add(handler);
  return () => {
    clickHandlers.delete(handler);
  };
}

export function isSystemNotificationSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.Notification !== 'undefined';
}

export function getNotificationPermission(): SystemNotificationPermission {
  if (!isSystemNotificationSupported()) return 'unsupported';
  try {
    return window.Notification.permission;
  } catch {
    return 'unsupported';
  }
}

export function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua);
}

/**
 * 注册用于通知栏展示与点击跳转的 Service Worker。
 * 移动端浏览器必须通过 ServiceWorkerRegistration.showNotification 才能将通知显示到系统通知栏。
 */
export async function registerNotificationServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return null;
  }

  if (!swMessageBound) {
    swMessageBound = true;
    try {
      navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
        const data = event.data as { type?: string; url?: string; notificationId?: string } | null;
        if (data?.type === 'cardien:notification-click') {
          emitClick({
            url:
              typeof data.url === 'string' && data.url.startsWith('/') && !data.url.startsWith('//')
                ? data.url
                : '/messages',
            notificationId: typeof data.notificationId === 'string' ? data.notificationId : '',
          });
        }
      });
    } catch {
      // ignore restricted environments
    }
  }

  if (!swRegisterPromise) {
    swRegisterPromise = navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then(async (reg) => {
        try {
          const ready = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise<ServiceWorkerRegistration>((resolve) => {
              window.setTimeout(() => resolve(reg), 1500);
            }),
          ]);
          return ready || reg;
        } catch {
          return reg;
        }
      })
      .catch(() => null);
  }

  return swRegisterPromise;
}

export async function requestNotificationPermission(): Promise<SystemNotificationPermission> {
  if (!isSystemNotificationSupported()) return 'unsupported';
  const current = getNotificationPermission();
  if (current === 'granted' || current === 'denied') return current;

  try {
    const result = await window.Notification.requestPermission();
    if (result === 'granted') {
      void registerNotificationServiceWorker();
    }
    return result;
  } catch {
    return getNotificationPermission();
  }
}

/**
 * 在用户首次交互时自动请求系统通知权限（仅当权限为 default 且开关开启时触发一次）。
 */
export function setupAutoPermissionRequest(shouldRequest: () => boolean): () => void {
  if (typeof window === 'undefined' || !isSystemNotificationSupported()) {
    return () => {};
  }
  if (getNotificationPermission() !== 'default') {
    if (getNotificationPermission() === 'granted') {
      void registerNotificationServiceWorker();
    }
    return () => {};
  }

  let triggered = false;
  const cleanup = () => {
    window.removeEventListener('pointerdown', onInteract, true);
    window.removeEventListener('keydown', onInteract, true);
  };

  const onInteract = () => {
    if (triggered) {
      cleanup();
      return;
    }
    if (!shouldRequest() || getNotificationPermission() !== 'default') {
      if (getNotificationPermission() !== 'default') cleanup();
      return;
    }
    triggered = true;
    cleanup();
    void requestNotificationPermission();
  };

  window.addEventListener('pointerdown', onInteract, { capture: true, passive: true });
  window.addEventListener('keydown', onInteract, { capture: true, passive: true });

  return cleanup;
}

/**
 * 发送系统级新消息通知：
 * - 优先使用 ServiceWorkerRegistration.showNotification（手机端显示到系统通知栏，电脑端同样弹出系统通知并支持后台点击唤醒）
 * - 若 Service Worker 尚未就绪或不可用，则在电脑端回退到原生 Notification 弹窗
 */
export async function showSystemNotification(payload: SystemNotificationPayload): Promise<boolean> {
  if (getNotificationPermission() !== 'granted') return false;

  const targetUrl =
    payload.url && payload.url.startsWith('/') && !payload.url.startsWith('//')
      ? payload.url
      : '/messages';
  const options: NotificationOptions & { renotify?: boolean } = {
    body: payload.body || '',
    icon: payload.icon || '/logo.svg',
    badge: '/logo.svg',
    tag: payload.tag || `cardien-dm-${payload.id}`,
    renotify: false,
    data: {
      url: targetUrl,
      notificationId: payload.id,
    },
  };

  const reg = await registerNotificationServiceWorker();
  if (reg && typeof reg.showNotification === 'function') {
    try {
      await reg.showNotification(payload.title, options);
      return true;
    } catch {
      // fall through to window.Notification fallback on desktop
    }
  }

  if (isMobileDevice()) {
    // 移动端浏览器禁止直接构造 Notification，必须依赖 Service Worker
    return false;
  }

  try {
    const notif = new window.Notification(payload.title, options);
    notif.onclick = () => {
      try {
        window.focus();
      } catch {
        // ignore
      }
      notif.close();
      emitClick({ url: targetUrl, notificationId: payload.id });
    };
    return true;
  } catch {
    return false;
  }
}
