// Apart from version.ts, which reads package.json and the build: the web app needs only this.
/** Compare dotted numeric versions ("0.10.2" > "0.9.9"); ignores any "-prerelease" suffix. */
export function cmpVersion(a: string, b: string): -1 | 0 | 1 {
  const parse = (v: string) => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** From this protocol on, a daemon too old for everything else still takes an update approval from a browser of today, on their own encrypted channel. */
export const DIRECT_UPDATE_PROTOCOL = 51;

export type Freshness = "current" | "outdated" | "ahead";
/**
 * Where `mine` stands relative to `latest`. When both protocols are given they count first: a lower protocol is outdated
 * (and a higher one ahead) whatever the version numbers say, so a protocol change always forces an update.
 */
export const freshness = (mine: string, latest: string, myProtocol?: number, latestProtocol?: number): Freshness => {
  if (myProtocol !== undefined && latestProtocol !== undefined && myProtocol !== latestProtocol) return myProtocol < latestProtocol ? "outdated" : "ahead";
  const c = cmpVersion(mine, latest);
  return c < 0 ? "outdated" : c > 0 ? "ahead" : "current";
};
