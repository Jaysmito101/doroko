// The build supplies version and assets. Never cache API responses or user content.
self.addEventListener("install", event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll(assets.map(path => new Request(path, { cache: "reload", credentials: "omit" }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith("doroko-shell-") && key !== version) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  if (!assets.includes(path)) return;
  event.respondWith((async () => {
    // Online navigations must pick up the current build's hashed bundle URLs.
    // Keep the precached HTML paired with its assets for offline startup.
    if (path === "/index.html" && request.mode === "navigate") {
      try {
        return await fetch(request, { cache: "no-store", signal: AbortSignal.timeout(3500) });
      } catch {
        // Network unavailable. Use the installed shell below.
      }
    }
    const cache = await caches.open(version);
    return (await cache.match(path)) ?? fetch(request);
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const target = new URL("/", self.location.origin);
  target.hash = event.notification.data?.hash || "";
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: "window" });
    const tab = tabs.find(client => client.url === target.href);
    if (tab) return tab.focus();
    return self.clients.openWindow(target.href);
  })());
});
