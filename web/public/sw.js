// AgentDeck service worker: only handles push notifications (no offline caching,
// so a deploy is always picked up on reload).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { title: 'AgentDeck', body: event.data && event.data.text() }; }
  event.waitUntil(
    self.registration.showNotification(data.title || 'AgentDeck', {
      body: data.body || '',
      tag: data.tag,
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { sessionId: data.sessionId },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const id = event.notification.data && event.notification.data.sessionId;
  const url = id && id !== 'test' ? `/s/${id}` : '/';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) {
        await c.focus();
        c.postMessage({ open: id && id !== 'test' ? id : null });
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
