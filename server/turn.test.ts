import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";

process.env.DOROKO_TURN_URLS = "turn:turn.example.com:3478?transport=udp, http://bad, turns:turn.example.com:5349?transport=tcp";
process.env.DOROKO_TURN_SECRET = "0123456789abcdef0123";
const { iceFor, turnConfigured } = await import("./turn.ts");

test("TURN credentials follow the TURN REST scheme, expire, and carry no account details", () => {
  expect(turnConfigured()).toBe(true);
  const now = 1_800_000_000_000, list = iceFor(42, now);
  expect(list.map((x) => x.urls)).toEqual(["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"]);
  const [exp, tag] = list[0]!.username.split(":");
  expect(Number(exp)).toBe(now / 1000 + 3600);
  expect(tag).toMatch(/^[0-9a-f]{16}$/);
  expect(list[0]!.username).not.toContain("42");
  expect(list[0]!.credential).toBe(createHmac("sha1", "0123456789abcdef0123").update(list[0]!.username).digest("base64"));
  expect(iceFor(43, now)[0]!.username).not.toBe(list[0]!.username);
});
