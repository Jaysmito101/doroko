import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

/**
 * Daemon builds are kept and sent as .gz, about a third of the size. What is signed is always the program itself: whoever unpacks one checks
 * its hash and size afterwards, so the packing needs no trust.
 */
export const hasBuild = (dir: string, file: string) => existsSync(join(dir, file)) || existsSync(join(dir, file + ".gz"));
/** The program, from its plain file (a fresh build) or else the packed one. */
export const readBuild = (dir: string, file: string): Buffer => existsSync(join(dir, file)) ? readFileSync(join(dir, file)) : gunzipSync(readFileSync(join(dir, file + ".gz")));

/** Packs a build and removes the plain file, once the packed one is known to give the same program. */
export function packBuild(dir: string, file: string): { from: number; to: number } {
  const plain = join(dir, file), packed = plain + ".gz", raw = readFileSync(plain), gz = gzipSync(raw, { level: 6 });
  if (!gunzipSync(gz).equals(raw)) throw new Error(`could not pack ${file}`);
  writeFileSync(packed + ".tmp", gz); renameSync(packed + ".tmp", packed); rmSync(plain);
  return { from: raw.length, to: gz.length };
}
/** The size of the packed file, unless a newer plain one stands beside it. */
export const packedSize = (dir: string, file: string) => !existsSync(join(dir, file)) && existsSync(join(dir, file + ".gz")) ? statSync(join(dir, file + ".gz")).size : 0;

/**
 * Daemons from before 0.4.59 ask for the plain program, in pieces. It is unpacked when one asks, and removed when nobody has for a while.
 * `cache` is emptied first: what an earlier run left there may be another build.
 */
export function plainBuilds(dir: string, cache: string, keepMs = 30 * 60_000) {
  rmSync(cache, { recursive: true, force: true });
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  return (file: string): string => {
    const own = join(dir, file), out = join(cache, file);
    if (existsSync(own)) return own;
    if (!existsSync(out)) { mkdirSync(cache, { recursive: true, mode: 0o700 }); writeFileSync(out + ".tmp", readBuild(dir, file)); renameSync(out + ".tmp", out); }
    const drop = () => { try { rmSync(out, { force: true }); timers.delete(file); } catch { later(); } }; // still being sent (Windows): later
    const later = () => { clearTimeout(timers.get(file)); const t = setTimeout(drop, keepMs); t.unref?.(); timers.set(file, t); };
    later();
    return out;
  };
}
