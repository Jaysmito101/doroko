// The build supplies version and assets. Never cache API responses or user content.
const base = new URL("./", self.location.href).pathname; // the folder the app is in
self.addEventListener("install", event => {
  event.waitUntil(caches.open(version).then(cache =>
    cache.addAll(assets.map(path => new Request(base + path, { cache: "reload", credentials: "omit" }))))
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
  const path = url.pathname === base ? base + "index.html" : url.pathname;
  if (!assets.includes(path.slice(base.length)) || !path.startsWith(base)) return;
  event.respondWith((async () => {
    // Opening the app starts from the installed page and its own assets, without waiting for the network. The browser looks for a newer
    // worker on every opening; once that is installed the page takes it (web/main.tsx), at the latest the next time it opens.
    // A reload the person asks for goes to the network first.
    if (path === base + "index.html" && request.mode === "navigate" && (request.cache === "no-cache" || request.cache === "reload")) {
      try {
        const page = await fetch(request, { cache: "no-store", signal: AbortSignal.timeout(3500) });
        if (page.status < 500) return page; // a proxy answering for a server that is down is no page either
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
  const target = new URL(base, self.location.origin);
  const hash = event.notification.data?.hash || "";
  target.hash = hash;
  event.waitUntil((async () => {
    // Any open Doroko tab goes there; a new one only when there is none.
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const tab = tabs.find(client => client.focused) ?? tabs.find(client => client.visibilityState === "visible") ?? tabs[0];
    if (tab) {
      tab.postMessage({ t: "go", hash });
      try { return await tab.focus(); } catch { /* the browser did not allow it: open one */ }
    }
    return self.clients.openWindow(target.href);
  })());
});

// An alert from one of your devices, while Doroko is closed or in the background (daemon/push.ts). Only this browser can read it.
self.addEventListener("push", event => {
  let m;
  try { m = event.data?.json(); } catch { /* shown without words */ }
  const text = (v, max) => typeof v === "string" ? v.slice(0, max) : "";
  const hash = typeof m?.hash === "string" && m.hash.startsWith("#/") ? m.hash.slice(0, 500) : "#/";
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // Doroko is in front of you: it shows this itself. (Safari ends a subscription that does not show every alert.)
    const safari = /AppleWebKit/.test(self.navigator.userAgent) && !/Chrom|Android/.test(self.navigator.userAgent);
    if (!safari && m?.tag !== "doroko-test" && tabs.some(client => client.focused)) return;
    const tag = text(m?.tag, 100) || "doroko";
    await self.registration.showNotification(text(m?.title, 150) || "Doroko", {
      body: text(m?.body, 400), tag, renotify: true, requireInteraction: !!m?.ask, icon: base + "icon-192.png", data: { hash },
    });
  })());
});
