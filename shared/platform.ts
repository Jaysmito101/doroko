/** Platform key used for downloads ("windows-x64", "linux-arm64", ...). */
export function platformKey(platform: string, arch: string): string | null {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const a = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  return os && a ? `${os}-${a}` : null;
}
