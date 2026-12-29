import { expect, test } from "bun:test";
import { installScripts } from "./installers.ts";

const base = { site: "https://me.github.io/doroko", download: "https://github.com/me/doroko/releases/download/v1.2.3/doroko-daemon-", exe: true, keys: [{ id: "k", pubHex: "ab".repeat(32) }], hashes: new Map([["windows-x64", "cd".repeat(32)], ["linux-x64", "ef".repeat(32)]]) };
test("the install scripts are filled in completely", async () => {
  const s = await installScripts({ ...base, relays: ["wss://a.example", "wss://b.example"] });
  for (const text of [s["install.sh"]!, s["install.ps1"]!]) { expect(text).not.toMatch(/\{\{[A-Z_0-9]+\}\}/); expect(text).toContain("'wss://a.example wss://b.example'"); expect(text).toContain(base.download); }
  expect(s["install.ps1"]).toContain("windows-x64.exe");
  expect((await installScripts({ ...base, hashes: new Map() }))["install.sh"]).toBeNull();
});
test("nothing that could end a quoted string gets into them", async () => {
  for (const bad of ["https://x.dev/'; rm -rf ~; '", "https://x.dev/$(id)", "https://x.dev/`id`", "https://x.dev/\nid"]) {
    await expect(installScripts({ ...base, site: bad })).rejects.toThrow("cannot write");
    await expect(installScripts({ ...base, relays: [bad] })).rejects.toThrow("cannot write");
  }
});
