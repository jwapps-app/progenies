/** Forget the tree data the service worker saved for offline reading. Called
 * whenever a login ends or another begins, so nothing one account read stays
 * on the device for the next. (See public/sw-offline.js.) */
export async function clearOfflineData(): Promise<void> {
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith("api-reads")).map((n) => caches.delete(n)));
  } catch {
    /* no Cache Storage here, so nothing was saved */
  }
}
