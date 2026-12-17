// Imported by the generated service worker (see vite.config.ts): the rules for
// what it keeps of the signed-in user's data for reading offline.

// Caches from versions that kept one shared copy for every account.
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.delete("api-reads"));
});

// Each account gets its own entries. Two people sharing a browser ask for the
// same URLs, and one must never be shown the other's answer. The account comes
// from the access token; the server checks tokens, this only labels entries.
self.offlineKey = function (request) {
  const payload = request.headers.get("Authorization").split(".")[1];
  const account = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).sub;
  const url = new URL(request.url);
  url.searchParams.set("__account", account);
  return url.href;
};

// Once the server says someone may no longer see a thing, drop the saved copy
// too, or it would reappear whenever the network is slow. If that thing is a
// tree, so is everything saved from it: its charts and people wouldn't be asked
// for again, and so would never be refused one by one.
self.offlineForget = async function (request, response, cacheName) {
  if (response.status === 403 || response.status === 404) {
    const cache = await caches.open(cacheName);
    const gone = new URL(self.offlineKey(request));
    const isTree = /^\/api\/trees\/[^/]+$/.test(gone.pathname);
    for (const saved of await cache.keys()) {
      const url = new URL(saved.url);
      const sameAccount =
        url.searchParams.get("__account") === gone.searchParams.get("__account");
      const partOfTree = isTree && url.pathname.startsWith(gone.pathname + "/");
      if (saved.url === gone.href || (sameAccount && partOfTree)) await cache.delete(saved);
    }
  }
  return response;
};
