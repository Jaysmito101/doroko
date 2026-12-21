import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";

process.env.DOROKO_DATA ??= mkdtempSync(join(tmpdir(), "doroko-turn-"));
const { db } = await import("./db.ts");
const { handleTurn, iceFor, listTurn } = await import("./turn.ts");
db.query("INSERT OR IGNORE INTO account_keys (user_id, root_pk, wrapped, created_at) VALUES (61,'turn-a','{}',0),(62,'turn-b','{}',0)").run();
const A = { userId: "61", csrf: "c", idHash: "h" };
const post = async (path: string, body: unknown) => { const r = (await handleTurn(new Request("http://x" + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), A, path))!; return { status: r.status, data: await r.json() as any }; };

test("an account's own relays: no server-wide one, secrets never shown, short-lived credentials from a shared secret", async () => {
  expect(iceFor("61")).toEqual([]);
  expect((await post("/api/account/turn", { kind: "static", urls: ["http://x"], username: "u", credential: "p" })).status).toBe(400);
  expect((await post("/api/account/turn", { kind: "secret", urls: ["turn:relay.example.com:3478"], secret: "short" })).status).toBe(400);
  expect((await post("/api/account/turn", { kind: "static", urls: ["turn:a.example.com:3478?transport=udp"], username: "me", credential: "pw-123" })).status).toBe(200);
  const sec = await post("/api/account/turn", { kind: "secret", urls: ["turns:b.example.com:5349?transport=tcp"], secret: "0123456789abcdef0123" });
  const list = listTurn("61");
  expect(JSON.stringify(list)).not.toContain("pw-123");
  expect(JSON.stringify(list)).not.toContain("0123456789abcdef0123");
  const now = 1_800_000_000_000, ice = iceFor("61", now);
  expect(ice[0]).toEqual({ urls: "turn:a.example.com:3478?transport=udp", username: "me", credential: "pw-123" });
  const [exp] = ice[1]!.username.split(":");
  expect(Number(exp)).toBe(now / 1000 + 3600);
  expect(ice[1]!.credential).toBe(createHmac("sha1", "0123456789abcdef0123").update(ice[1]!.username).digest("base64"));
  expect(iceFor("62")).toEqual([]); // another account sees none of them
  expect((await post("/api/account/turn/delete", { id: sec.data.id })).status).toBe(200);
  expect(iceFor("61", now)).toHaveLength(1);
});
