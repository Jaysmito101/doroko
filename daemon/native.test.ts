import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";

import { join } from "node:path";
import { validateRpc } from "../shared/rpc.ts";
import { native, probe } from "./native.ts";
import { clipboardFile, writeFile } from "./fs.ts";

test("local proof is private to the dashboard origin and specific to each probe", async () => {
  const origin = "https://dashboard.example";
  const a = probe(origin), b = probe(origin);
  const url = "http://127.0.0.1:" + a.port + "/" + a.id;
  expect((await fetch(url)).status).toBe(403);
  expect((await fetch(url, { headers: { origin: "https://other.example" } })).status).toBe(403);
  expect((await fetch(url, { headers: { origin }, method: "POST" })).status).toBe(403);
  const res = await fetch(url, { headers: { origin } });
  expect(res.headers.get("access-control-allow-origin")).toBe(origin);
  const proof = await res.text();
  expect(createHash("sha256").update(proof).digest("hex")).toBe(a.hash);
  expect(() => native(".", b.id, proof, "terminal", "", 0)).toThrow("Local check expired");
  const params = { id: a.id, proof, ws: "test", path: "hello.ts", line: 4, action: "editor" };
  expect(validateRpc("local.action", params)).toEqual(params);
  expect(validateRpc("local.action", { ...params, path: "../outside" })).toBeNull();
  expect(validateRpc("local.action", { ...params, action: "shell" })).toBeNull();
});

test("clipboard paste creates a file exclusively", () => {
  const dir = mkdtempSync(join(process.cwd(), "doroko-clipboard-"));
  try {
    const p = { ws: "test", path: "note.txt", content: "first", createOnly: true };
    expect(validateRpc("fs.write", p)).toEqual(p);
    writeFile(dir, p.path, p.content, p);
    expect(() => writeFile(dir, p.path, "second", p)).toThrow();
    expect(readFileSync(join(dir, p.path), "utf8")).toBe("first");
    const bytes = Buffer.from([0, 128, 255, 10]);
    writeFile(dir, "data.bin", bytes, p);
    expect(clipboardFile(dir, "data.bin").data).toBe(bytes.toString("base64"));
    expect(() => clipboardFile(dir, "../other")).toThrow();
  } finally { rmSync(dir, { recursive: true }); }
});

