/* Cardien Service Worker: handles system/mobile notification bar clicks without interfering with network requests. */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function safeNotificationPath(raw) {
  if (typeof raw !== 'string') return '/messages';
  var trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//')) return '/messages';
  if (/[\\\x00-\x20\x7F<>"'`]/.test(trimmed)) return '/messages';
  try {
    var parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin !== self.location.origin) return '/messages';
    var lower = parsed.pathname.toLowerCase();
    var decoded = decodeURIComponent(lower);
    if (lower === '/api' || lower.startsWith('/api/') || decoded === '/api' || decoded.startsWith('/api/')) {
      return '/messages';
    }
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return '/messages';
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetPath = safeNotificationPath(data.url);
  const notificationId = typeof data.notificationId === 'string' ? data.notificationId : '';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus().then((focused) => {
            try {
              (focused || client).postMessage({
                type: 'cardien:notification-click',
                url: targetPath,
                notificationId,
              });
            } catch {
              // ignore postMessage errors
            }
          });
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetPath);
      }
      return undefined;
    })
  );
});
