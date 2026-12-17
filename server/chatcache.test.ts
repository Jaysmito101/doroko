import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-cc-"));
const { db } = await import("./db.ts");
const { handleChatCache, rememberChats, forgetChat, keepFor } = await import("./chatcache.ts");

const S = { userId: 961, username: "cc", csrf: "", idHash: "" } as any;
const T = (n: number) => n.toString(16).padStart(16, "0");
const chat = (n: number, o: Record<string, unknown> = {}) => ({ id: T(n), agent: "codex", ws: "w1", title: `Chat ${n}`, createdAt: n, updatedAt: n, turns: 2, preview: "hello", running: true, secret: "never stored", ...o });
const req = (method: string, body?: unknown) => new Request("http://x/api/chats/cache", { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
const items = async () => (await (await handleChatCache(req("GET"), S, "/api/chats/cache"))!.json() as any).items as any[];

beforeAll(() => {
  db.query("INSERT OR IGNORE INTO users (id, username, pw_hash, created_at) VALUES (961,'cc','x',0)").run();
  db.query("INSERT OR IGNORE INTO devices (id, owner_id, name, os, arch, secret_hash, created_at, protocol) VALUES ('cc-d1',961,'laptop','linux','x64','h',0,19)").run();
});

describe("chat list memory", () => {
  test("keeps only what the list shows, forgets what a device no longer has, and caps to the account's setting", async () => {
    rememberChats(961, "cc-d1", [chat(1), chat(2), chat(3), { id: "../x", ws: "w", agent: "codex" }], true);
    let list = await items();
    expect(list.map((c) => c.title)).toEqual(["Chat 3", "Chat 2", "Chat 1"]); // newest first; the bad one is dropped
    expect(JSON.stringify(list)).not.toContain("never stored");
    expect(list[0]).toMatchObject({ dev: "cc-d1", preview: "hello" });
    expect(list[0].running).toBeUndefined();
    rememberChats(961, "cc-d1", [chat(3), chat(4)], true); // a whole list: 1 and 2 are gone from the device
    expect((await items()).map((c) => c.id)).toEqual([T(4), T(3)]);
    rememberChats(961, "cc-d1", [chat(9)], false); // a partial list adds without forgetting
    expect((await items()).length).toBe(3);
    forgetChat("cc-d1", T(9));
    expect((await items()).length).toBe(2);
    expect((await handleChatCache(req("PATCH", { keep: 1 }), S, "/api/chats/cache"))!.status).toBe(200);
    expect((await items()).map((c) => c.id)).toEqual([T(4)]);
    for (const keep of [-1, 501, 1.5, "5"]) expect((await handleChatCache(req("PATCH", { keep }), S, "/api/chats/cache"))!.status).toBe(400);
    await handleChatCache(req("PATCH", { keep: 0 }), S, "/api/chats/cache");
    rememberChats(961, "cc-d1", [chat(5)], true);
    expect(await items()).toEqual([]); expect(keepFor(961)).toBe(0);
    expect((await (await handleChatCache(req("DELETE"), S, "/api/chats/cache"))!.json() as any).removed).toBe(0);
  });
});
