/**
 * Imported first. The sample runs in a frame without an origin (server/csp.ts), where touching storage or the service worker throws. It gets
 * storage of its own, in memory: nothing it does is kept, and nothing the app keeps can be read from here.
 */
function memory(): Storage {
  const kept = new Map<string, string>();
  return {
    get length() { return kept.size; }, key: (i) => [...kept.keys()][i] ?? null, clear: () => kept.clear(),
    getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, String(v)); }, removeItem: (k) => { kept.delete(k); },
  };
}
for (const name of ["localStorage", "sessionStorage"] as const) Object.defineProperty(window, name, { value: memory() });
Object.defineProperty(navigator, "serviceWorker", { value: undefined });
