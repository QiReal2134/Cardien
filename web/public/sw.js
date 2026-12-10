/* Cardien Service Worker: handles system/mobile notification bar clicks without interfering with network requests. */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetPath =
    typeof data.url === 'string' && data.url.startsWith('/') && !data.url.startsWith('//')
      ? data.url
      : '/messages';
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
