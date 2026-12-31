// Huddle's service worker (docs/prd/04-offline.md). Pages: network first, then the copy kept from the last visit,
// then the offline page. Built assets under /_next/static/ are content hashed, so they are served from the cache
// once kept. The API is never cached: live prices and bets always go to the server.
const VERSION = "huddle-v1";
const PAGES = ["/arena/practice", "/offline", "/arena", "/"];
const ASSETS = ["/icons/icon-192.png", "/icons/icon-512.png", "/manifest.webmanifest"];
const MAX_STATIC = 300;

// Keep each page and every built asset it references, so the first visit is enough to work offline.
async function keepPage(cache, url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) return;
  await cache.put(url, res.clone());
  const html = await res.text();
  const found = new Set(html.match(/\/_next\/static\/[^"'\s)\\]+/g) || []);
  await Promise.all([...found].map((u) => cache.match(u).then((hit) => hit || fetch(u).then((r) => (r.ok ? cache.put(u, r) : undefined)))).map((p) => p.catch(() => undefined)));
}

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => Promise.all([...PAGES.map((u) => keepPage(cache, u).catch(() => undefined)), cache.addAll(ASSETS).catch(() => undefined)]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function trim(cache) {
  const keys = (await cache.keys()).filter((r) => new URL(r.url).pathname.startsWith("/_next/static/"));
  for (const r of keys.slice(0, Math.max(0, keys.length - MAX_STATIC))) await cache.delete(r);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/") || url.pathname.startsWith("/sounds/")) {
    e.respondWith(
      caches.open(VERSION).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone()).then(() => trim(cache));
        return res;
      }),
    );
    return;
  }

  if (req.mode === "navigate") {
    e.respondWith(
      (async () => {
        const cache = await caches.open(VERSION);
        try {
          const res = await fetch(req);
          if (res.ok && !url.search) cache.put(url.pathname, res.clone());
          return res;
        } catch {
          return (await cache.match(url.pathname)) || (await cache.match("/offline")) || Response.error();
        }
      })(),
    );
  }
});
