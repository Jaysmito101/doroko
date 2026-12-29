import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keyFingerprint, type ReleasePublicKey } from "../shared/release.ts";

/**
 * The install scripts (scripts/install.sh, install.ps1), filled in for one site: a Doroko server hands them out, and the static web app has them
 * as files beside it (scripts/build-web.ts). `download`: what the platform is added to, to get its build. `relays`: where a device added without
 * a server waits, when those are not the usual ones.
 */
export type InstallSite = { site: string; download: string; /** The Windows build is named .exe there. */ exe?: boolean; hashes: Map<string, string>; keys: ReleasePublicKey[]; relays?: string[] };
const template = (name: string) => readFileSync(join(import.meta.dir, "..", "scripts", name), "utf8");

export async function installScripts(o: InstallSite): Promise<{ "install.ps1": string | null; "install.sh": string | null }> {
  const keys = o.keys.filter((k) => !k.revoked), fp = o.keys[0] ? await keyFingerprint(o.keys[0].pubHex) : "", windows = o.hashes.get("windows-x64");
  // these end up inside single quotes in a shell script
  for (const v of [o.site, o.download, ...(o.relays ?? [])]) if (!/^[\w.:/%~\[\]-]+$/.test(v)) throw new Error(`cannot write ${v} into an install script`);
  const fill = (s: string, sha: string, keyLines: string) => Object.entries({ SERVER: o.site, EXE: o.exe ? ".exe" : "", DOWNLOAD: o.download, RELAYS: (o.relays ?? []).join(" "), SHA256: sha, HASHES: [...o.hashes].map(([p, h]) => `${p} ${h}`).join("\n"), PUBKEYS: keyLines, RELEASE_FINGERPRINT: fp })
    .reduce((text, [k, v]) => text.replaceAll(`{{${k}}}`, () => v), s);
  return {
    "install.ps1": windows ? fill(template("install.ps1"), windows, keys.map((k) => `${k.id}:${k.pubHex}`).join(";")) : null,
    "install.sh": o.hashes.size ? fill(template("install.sh"), "", keys.map((k) => `${k.id} ${k.pubHex}`).join("\n")) : null,
  };
}
