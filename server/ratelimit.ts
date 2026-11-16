// Small in-memory sliding-window limiter. Single-process server, so this is sufficient.
const buckets = new Map<string, number[]>();

export function hit(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (buckets.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { buckets.set(key, arr); return false; }
  arr.push(now);
  buckets.set(key, arr);
  return true;
}
export const peek = (key: string, max: number, windowMs: number) => {
  const now = Date.now();
  return (buckets.get(key) ?? []).filter((t) => now - t < windowMs).length < max;
};
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (!v.some((t) => now - t < 3600_000)) buckets.delete(k);
}, 60_000).unref();
