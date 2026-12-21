import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An isolated database: server/db.ts reads DOROKO_DATA when it is first imported.
const dir = mkdtempSync(join(tmpdir(), "doroko-shares-"));
process.env.DOROKO_DATA ??= dir;
const { db } = await import("./db.ts");
const { handleShares, serveShare } = await import("./shares.ts");

const A = { userId: 901, username: "share-a", csrf: "c", idHash: "h1" }, B = { userId: 902, username: "share-b", csrf: "c", idHash: "h2" };
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>';
let device: { ok: boolean; result?: unknown; error?: string } = { ok: true, result: { mime: "image/svg+xml", size: svg.length, data: Buffer.from(svg).toString("base64") } };
let uploads = 0;
const body = (o: Record<string, unknown>) => ({ dev: "share-d1", task: "0123456789abcdef", proposal: "fedcba9876543210", revision: 1, attachment: "aaaaaaaaaaaaaaaa", label: "A patch", name: "flow.svg", days: 30, ...o });
const raw = (s: typeof A, path: string, b: unknown) => handleShares(new Request("http://localhost" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }), s, path, "203.0.113.5");
/** Making a link: the browser uploads the image it read from the device (here: the `device` fixture), then asks for the link. */
const post = async (s: typeof A, path: string, b: unknown) => {
  if (path !== "/api/shares" || !device.ok) return raw(s, path, b);
  const got = device.result as { mime: string; data: string };
  const upload = (++uploads).toString(16).padStart(16, "0");
  await raw(s, "/api/shares/upload", { upload, seq: 0, total: 1, data: got.data });
  return raw(s, path, { ...(b as object), upload, mime: got.mime });
};
const get = (s: typeof A, path: string) => handleShares(new Request("http://localhost" + path), s, path, "203.0.113.5");
const view = (url: string, ip = "198.51.100.7") => serveShare(new Request(url, { headers: { "user-agent": "Mozilla/5.0 (X11; Linux) Firefox/130.0", referer: "https://github.com/x/y/pull/1" } }), new URL(url).pathname, ip)!;

beforeAll(() => {
  db.query("INSERT OR IGNORE INTO users (id, username, pw_hash, created_at) VALUES (901,'share-a','x',0),(902,'share-b','x',0)").run();
  db.query("INSERT OR IGNORE INTO devices (id, owner_id, name, os, arch, secret_hash, created_at) VALUES ('share-d1',901,'one','linux','x64','h',0)").run();
});
process.once("exit", () => { try { db.close(); } catch {} for (const d of [dir, process.env.DOROKO_DATA]) if (d) try { rmSync(d, { recursive: true, force: true }); } catch {} });

test("sharing an image makes a public link that serves it, sandboxed, and logs every view", async () => {
  const r = await post(A, "/api/shares", body({}));
  expect(r!.status).toBe(200);
  const made = await r!.json();
  expect(made.url).toMatch(/\/s\/[A-Za-z0-9_-]{20,}\/flow\.svg$/);
  const res = view(made.url);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/svg+xml");
  expect(res.headers.get("content-security-policy")).toContain("sandbox");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(await res.text()).toBe(svg);
  view(made.url, "198.51.100.8");
  const one = await (await get(A, `/api/shares/${made.id}`))!.json();
  expect(one.views).toBe(2);
  expect(one.log.map((v: { ip: string }) => v.ip)).toEqual(["198.51.100.8", "198.51.100.7"]);
  expect(one.log[0].referer).toBe("https://github.com/x/y/pull/1");
  // the same image again keeps its link
  expect((await (await post(A, "/api/shares", body({})))!.json()).url).toBe(made.url);
  // only its owner sees it
  expect((await get(B, `/api/shares/${made.id}`))!.status).toBe(404);
  expect(await (await get(B, "/api/shares"))!.json()).toEqual([]);
  // revoked: gone for everyone, and its bytes are dropped
  expect((await post(A, "/api/shares/revoke", { id: made.id }))!.status).toBe(200);
  expect(view(made.url).status).toBe(404);
  expect(db.query<{ n: number }, [string]>("SELECT length(bytes) AS n FROM shares WHERE id = ?").get(made.id)!.n).toBe(0);
});

test("only images, only from your own devices, never active SVG, and unknown links look like nothing", async () => {
  expect((await post(B, "/api/shares", body({})))!.status).toBe(404); // not B's device
  expect((await post(A, "/api/shares", body({ days: 3 })))!.status).toBe(400);
  expect((await post(A, "/api/shares", body({ attachment: "../x" })))!.status).toBe(400);
  device = { ok: true, result: { mime: "text/plain", size: 3, data: Buffer.from("abc").toString("base64") } };
  expect((await post(A, "/api/shares", body({ attachment: "bbbbbbbbbbbbbbbb" })))!.status).toBe(422);
  device = { ok: true, result: { mime: "image/svg+xml", size: 60, data: Buffer.from('<svg><script>alert(1)</script></svg>').toString("base64") } };
  expect((await post(A, "/api/shares", body({ attachment: "cccccccccccccccc" })))!.status).toBe(422);
  device = { ok: false, error: "offline" };
  expect((await post(A, "/api/shares", body({ attachment: "dddddddddddddddd" })))!.status).toBe(400); // no uploaded image: the server does not fetch one
  expect((await raw(A, "/api/shares/upload", { upload: "eeeeeeeeeeeeeeee", seq: 0, total: 1, data: "!!" }))!.status).toBe(400);
  expect(view("http://localhost/s/AAAAAAAAAAAAAAAAAAAAAAAAAAAA").status).toBe(404);
  expect(serveShare(new Request("http://localhost/s/short"), "/s/short", "1.1.1.1")).toBeNull();
});
