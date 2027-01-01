// The extension for VS Code and its relatives (vscode/), as one .vsix: a zip with a manifest beside the files. It gets the version of Doroko,
// and the same sources always make the same file. scripts/build-daemon.ts puts it into the daemon; on its own: bun run build:vscode
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { EDITOR_FILE } from "../shared/editor.ts";
import pkg from "../package.json" with { type: "json" };

/** Every entry is dated 1 January 1980, where a zip's calendar begins. */
export function zip(files: [string, Uint8Array][]): Buffer {
  const parts: Buffer[] = [], index: Buffer[] = []; let at = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), body = deflateRawSync(data, { level: 9 }), h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0); h.writeUInt16LE(0x800, 2); h.writeUInt16LE(8, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(0x21, 8);
    h.writeUInt32LE(crc32(data), 10); h.writeUInt32LE(body.length, 14); h.writeUInt32LE(data.length, 18); h.writeUInt16LE(n.length, 22);
    const c = Buffer.alloc(14); c.writeUInt32LE(at, 10);
    parts.push(Buffer.from("PK\x03\x04"), h, n, body); at += 4 + h.length + n.length + body.length;
    index.push(Buffer.from("PK\x01\x02"), Buffer.from([20, 0]), h, c, n);
  }
  const dir = Buffer.concat(index), end = Buffer.alloc(22);
  end.write("PK\x05\x06", 0, "latin1"); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}
const xml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export async function buildVscode(out = "dist/vscode"): Promise<string> {
  const root = join(import.meta.dir, ".."), src = join(root, "vscode"), m = { ...JSON.parse(readFileSync(join(src, "package.json"), "utf8")), version: pkg.version };
  const bundle = async (file: string, o: Partial<Parameters<typeof Bun.build>[0]>) => {
    const r = await Bun.build({ entrypoints: [join(src, file)], minify: true, sourcemap: "none", ...o } as Parameters<typeof Bun.build>[0]);
    if (!r.success) throw new AggregateError(r.logs, `could not build ${file}`);
    return new Uint8Array(await r.outputs[0]!.arrayBuffer());
  };
  const text = (s: string) => new Uint8Array(Buffer.from(s)), lf = (f: string) => text(readFileSync(f, "utf8").replaceAll("\r\n", "\n"));
  const files: [string, Uint8Array][] = [
    ["package.json", text(JSON.stringify(m))],
    ["extension.js", await bundle("extension.ts", { target: "node", format: "cjs", external: ["vscode"] })],
    ["media/main.js", await bundle("main.tsx", { target: "browser", format: "iife", define: { "process.env.NODE_ENV": '"production"' } })],
    ["media/main.css", lf(join(src, "main.css"))], ["media/doroko.svg", lf(join(src, "media/doroko.svg"))], ["media/icon.png", readFileSync(join(src, "media/icon.png"))],
    ["README.md", lf(join(src, "README.md"))], ["LICENSE.txt", lf(join(root, "LICENSE"))],
  ];
  const asset = (type: string, path: string) => `<Asset Type="Microsoft.VisualStudio.${type}" Path="extension/${path}" Addressable="true"/>`, prop = (id: string, v: string) => `<Property Id="Microsoft.VisualStudio.${id}" Value="${xml(v)}"/>`;
  const manifest = `<?xml version="1.0" encoding="utf-8"?>\n<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">`
    + `<Metadata><Identity Language="en-US" Id="${m.name}" Version="${m.version}" Publisher="${m.publisher}"/><DisplayName>${xml(m.displayName)}</DisplayName><Description xml:space="preserve">${xml(m.description)}</Description>`
    + `<Tags>${xml(m.keywords.join(","))}</Tags><Categories>${m.categories.join(",")}</Categories><GalleryFlags>Public</GalleryFlags><License>extension/LICENSE.txt</License><Icon>extension/media/icon.png</Icon>`
    + `<Properties>${prop("Code.Engine", m.engines.vscode)}${prop("Code.ExtensionDependencies", "")}${prop("Code.ExtensionPack", "")}${prop("Code.ExtensionKind", m.extensionKind.join(","))}${prop("Services.Links.Source", m.repository.url)}</Properties></Metadata>`
    + `<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/><Assets>${asset("Code.Manifest", "package.json")}${asset("Services.Content.Details", "README.md")}${asset("Services.Content.License", "LICENSE.txt")}${asset("Services.Icons.Default", "media/icon.png")}</Assets></PackageManifest>`;
  const types = `<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${[["json", "application/json"], ["js", "application/javascript"], ["css", "text/css"], ["svg", "image/svg+xml"], ["png", "image/png"], ["md", "text/markdown"], ["txt", "text/plain"], ["vsixmanifest", "text/xml"]].map(([e, t]) => `<Default Extension=".${e}" ContentType="${t}"/>`).join("")}</Types>`;
  const dir = join(root, out), file = join(dir, EDITOR_FILE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, zip([["extension.vsixmanifest", text(manifest)], ["[Content_Types].xml", text(types)], ...files.map(([n, b]) => ["extension/" + n, b] as [string, Uint8Array])]));
  return file;
}
if (import.meta.main) { const f = await buildVscode(); console.log(`ok   ${f} (${(readFileSync(f).length / 1024).toFixed(0)} KB, v${pkg.version})`); }
