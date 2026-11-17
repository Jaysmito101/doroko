// Versioning shared by server and daemon.
//  - DAEMON_VERSION: software version. Single source of truth is package.json; the server serves daemon binaries built from
//    the same commit, so the server's DAEMON_VERSION is "the latest daemon". (Builds can pin it with
//    --define process.env.DOROKO_BUILD_VERSION='"x.y.z"', which is how tests make an "old" daemon.)
//  - PROTOCOL_VERSION: wire-compatibility level. Bump it when messages change in a way old peers can't understand.
//    MIN_PEER_PROTOCOL is the oldest peer this build still talks to. Each side checks the other, so either can be "outdated".
import pkg from "../package.json" with { type: "json" };

export const DAEMON_VERSION: string = process.env.DOROKO_BUILD_VERSION || pkg.version;
export const PROTOCOL_VERSION = 8; // 8: unified continuous work prompts and unbounded run progress; 7: continuous tasks and workspace notes
export const MIN_PEER_PROTOCOL = 8;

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

export type Freshness = "current" | "outdated" | "ahead";
/** Where `mine` stands relative to `latest`. */
export const freshness = (mine: string, latest: string): Freshness => {
  const c = cmpVersion(mine, latest);
  return c < 0 ? "outdated" : c > 0 ? "ahead" : "current";
};

/** Can a peer speaking `peer` talk to us (we need `min` or newer)? A missing/legacy value means protocol 1. */
export const protocolOk = (peer: number | undefined, min: number) => (peer ?? 1) >= min;

/** Platform key used for downloads ("windows-x64", "linux-arm64", ...). */
export function platformKey(platform: string, arch: string): string | null {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const a = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  return os && a ? `${os}-${a}` : null;
}
