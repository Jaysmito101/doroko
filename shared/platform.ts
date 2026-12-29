/**
 * Platform key used for downloads ("windows-x64", "linux-arm64", "linux-x64-musl", ...).
 * Linux comes in two flavours: glibc (Debian, Ubuntu, Fedora, ...) and musl (Alpine). They are different programs, so different keys.
 */
export type Libc = "glibc" | "musl";
export function platformKey(platform: string, arch: string, libc: Libc = "glibc"): string | null {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const a = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  return os && a ? `${os}-${a}${os === "linux" && libc === "musl" ? "-musl" : ""}` : null;
}

/** Every key a machine of this OS and architecture might be running (a connecting daemon does not say which Linux flavour it is: its checksum does). */
export function platformKeys(platform: string, arch: string): string[] {
  const glibc = platformKey(platform, arch, "glibc");
  const musl = platformKey(platform, arch, "musl");
  return glibc ? (musl && musl !== glibc ? [glibc, musl] : [glibc]) : [];
}

/** What a release calls the build for a platform (scripts/build-daemon.ts). */
export const buildName = (platform: string) => `doroko-daemon-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`;

/** Which C library THIS program was built for. The musl builds are compiled with DOROKO_LIBC=musl baked in (scripts/build-daemon.ts). */
export const builtLibc = (): Libc => (process.env.DOROKO_LIBC === "musl" ? "musl" : "glibc");
