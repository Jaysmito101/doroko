import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEATURES, MAX_USED, PAGES, pageOf, parseUsed } from "../shared/usage.ts";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-usage-"));
const { config } = await import("./config.ts");
const { handleUsage, noteBrowser, sawDevice } = await import("./usage.ts");
const { audit } = await import("./audit.ts");
const USER = "a1b2c3d4e5f60718".repeat(4), WEBSITE = "00000000-0000-4000-8000-000000000000";
const post = (body: unknown) => handleUsage(new Request("http://x/api/usage", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", "user-agent": "Browser/1" } }), USER, "203.0.113.5");

test("a page is reported by its kind, never with what is on it", () => {
  const at = (hash: string) => { const [p = "", q = ""] = hash.split("?"); return pageOf(p.split("/").filter(Boolean), new URLSearchParams(q)); };
  expect(at("")).toBe("/chats");
  expect(at("c/dev1/ws1/0123456789abcdef")).toBe("/chats/conversation");
  expect(at("?dm=0123456789abcdef")).toBe("/chats/agent");
  expect(at("d/dev1")).toBe("/device");
  expect(at("d/dev1/w/ws1/git?view=secret.txt")).toBe("/workspace/git");
  expect(at("d/dev1/w/ws1/files?view=secret.txt")).toBe("/workspace/files");
  expect(at("something/private")).toBe("/chats");
});

test("only names on the lists are accepted", () => {
  expect(parseUsed([{ page: "/devices", name: "x" }, { did: "chat.send", agent: "codex", prompt: "secret" }])).toEqual([{ page: "/devices" }, { did: "chat.send", agent: "codex" }]);
  for (const bad of [[], {}, null, [{ page: "/d/dev1" }], [{ page: "toString" }], [{ did: "fs.read" }], [{ did: "chat.send", agent: "me@example.com" }], Array(MAX_USED + 1).fill({ page: "/devices" })])
    expect(parseUsed(bad)).toBeNull();
  for (const name of [...Object.values(FEATURES), ...Object.values(PAGES)]) expect(name.length).toBeLessThanOrEqual(50); // Umami's limit
});

test("off by default, and then nothing leaves the server", async () => {
  const was = config.umami; config.umami = null;
  try { expect(await (await post({ events: [{ page: "/devices" }] })).json()).toEqual({ on: false }); } finally { config.umami = was; }
});

test("what Umami gets: one session per account, the names, and no detail", async () => {
  const got: any[] = [];
  const fake = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { got.push({ path: new URL(r.url).pathname, ...(await r.json() as object) }); return Response.json({ cache: "x" }); } });
  const was = config.umami;
  config.umami = { url: `http://127.0.0.1:${fake.port}`, website: WEBSITE, waitMs: 5 };
  try {
    noteBrowser(USER, "Browser/2");
    expect(await (await post({ events: [{ page: "/devices" }, { did: "chat.send", agent: "codex" }], screen: "1280x800", language: "en-GB" })).json()).toEqual({ on: true });
    audit(USER, "device_enrolled", "Jay's laptop (win32/x64)", "203.0.113.5");
    audit(USER, "device_key_changed", "Jay's laptop", "203.0.113.5"); // not usage
    for (let i = 0; i < 2; i++) sawDevice(USER, "dev-usage", "203.0.113.9", { os: "win32", arch: "x64", version: "1.2.3" }); // once a day
    expect((await post({ events: [{ page: "/d/dev1" }] })).status).toBe(400);
    for (let i = 0; i < 100 && got.length < 4; i++) await Bun.sleep(10);
    await Bun.sleep(30);
    expect(got).toHaveLength(4);
    expect(got.every((e) => e.path === "/api/send" && e.type === "event" && e.payload.website === WEBSITE && e.payload.id === USER.slice(0, 16))).toBe(true);
    expect(got[0].payload).toMatchObject({ url: "/devices", title: "Devices", userAgent: "Browser/1", ip: "203.0.113.5", screen: "1280x800", language: "en-GB" });
    expect(got[0].payload.name).toBeUndefined(); // a page view
    expect(got[1].payload).toMatchObject({ name: "Message sent", data: { agent: "codex" } });
    expect(got[2].payload).toMatchObject({ name: "Device added", userAgent: "Browser/2" });
    expect(got[3].payload).toMatchObject({ name: "Device connected", data: { system: "win32/x64", version: "1.2.3" } });
    expect(got[3].payload.userAgent).toContain("Windows NT");
    expect(JSON.stringify(got)).not.toContain("laptop");
    expect(JSON.stringify(got)).not.toContain(USER);
  } finally { config.umami = was; fake.stop(true); }
});

test("Umami being away breaks nothing", async () => {
  const was = config.umami;
  config.umami = { url: "http://127.0.0.1:9", website: WEBSITE, waitMs: 1 };
  try { expect((await post({ events: [{ page: "/account" }] })).status).toBe(200); await Bun.sleep(100); } finally { config.umami = was; }
});
