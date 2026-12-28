import { expect, test } from "bun:test";
import { alertText, decide, inQuiet, needsYou, noticeHref, parsePush, parseQuiet, plainWords, pushEndpoint, threadOf } from "./alerts.ts";
import { parseNotice } from "./bridge.ts";
import { DESK_WS } from "./desk.ts";
import { validateRpc } from "./rpc.ts";

const A = "a".repeat(16), B = "b".repeat(16), C = "c".repeat(16);
test("a notification leads to the exact message", () => {
  const at = { dev: "d1", ws: "w1", thread: A };
  expect(noticeHref({ ...at, turn: "t1" })).toBe(`#/c/d1/w1/${A}?m=t1`);
  expect(noticeHref({ ...at, side: `${B}.${C}`, turn: "t1" })).toBe(`#/c/d1/w1/${A}?side=${B}.${C}&m=t1`);
  expect(noticeHref({ ...at, ws: DESK_WS, desk: "tom", turn: "t1" })).toBe(`#/?dm=${A}&m=t1`);
  expect(noticeHref({ ...at, ws: DESK_WS })).toBe(`#/?dm=${A}`); // also one of an older daemon
  expect(noticeHref({ dev: "d1", ws: "system", thread: "" })).toBe("#/devices");
  expect(threadOf({ thread: A, side: `${B}.${C}` })).toBe(C);
  expect(threadOf({ thread: A })).toBe(A);
});

test("what needs the person, and what a rule leaves of it", () => {
  const ask = { kind: "ask", level: "warn", ask: A } as const, reply = { kind: "reply", level: "success" } as const, bad = { kind: "reply", level: "error" } as const;
  expect([ask, reply, bad, { kind: "ask", level: "warn" } as const].map(needsYou)).toEqual([true, false, true, false]);
  expect([ask, reply, bad].map((n) => decide(n))).toEqual(["alert", "alert", "alert"]);
  expect([ask, reply, bad].map((n) => decide(n, "needed"))).toEqual(["alert", "drop", "alert"]);
  expect([ask, reply, bad].map((n) => decide(n, "mute"))).toEqual(["list", "drop", "list"]);
  expect([ask, reply].map((n) => decide(n, "all", true))).toEqual(["list", "list"]);
});

test("quiet hours keep the time zone they were set in, also over midnight", () => {
  const at = (h: number, m = 0) => Date.UTC(2026, 0, 10, h, m);
  expect(inQuiet("22:00-08:00 UTC", at(23))).toBe(true);
  expect(inQuiet("22:00-08:00 UTC", at(7, 59))).toBe(true);
  expect(inQuiet("22:00-08:00 UTC", at(8))).toBe(false);
  expect(inQuiet("22:00-08:00 Asia/Tokyo", at(14))).toBe(true); // 23:00 there
  expect(inQuiet("12:00-13:00 UTC", at(12, 30))).toBe(true);
  expect(inQuiet(null, at(23))).toBe(false);
  for (const bad of ["22:00-08:00", "25:00-08:00 UTC", "22:00-08:00 Nowhere/Land", 5]) expect(parseQuiet(bad)).toBeNull();
});

test("alerts say who and what in plain words, except where a lock screen should not", () => {
  const n = { ws: "w", thread: A, kind: "reply", level: "success", title: "Tom replied", chat: "Fix login", body: "## Done\n**All** [tests](http://x) pass `ok`\n```ts\nsecret()\n```" } as const;
  expect(alertText(n)).toEqual({ title: "Tom replied · Fix login", body: "Done\nAll tests pass ok" });
  expect(alertText({ ...n, private: true }).body).toBe("Open Doroko to see what it asks.");
  expect(plainWords("x".repeat(50), 10)).toBe("x".repeat(9) + "…");
});

test("devices only ever send alerts to a browser maker's push service", () => {
  for (const ok of ["https://fcm.googleapis.com/fcm/send/abc", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/Q", "https://wns2-am3p.notify.windows.com/w/?token=x"]) expect(pushEndpoint(ok)).toBe(ok);
  for (const no of ["http://fcm.googleapis.com/x", "https://127.0.0.1/x", "https://evil.com/fcm.googleapis.com", "https://fcm.googleapis.com.evil.com/x", "https://xpush.apple.com/x", "https://fcm.googleapis.com:8443/x", "https://u:p@fcm.googleapis.com/x", "file:///etc/passwd"]) expect(pushEndpoint(no)).toBeNull();
  const push = { endpoint: "https://web.push.apple.com/Q", p256dh: "A".repeat(87), auth: "A".repeat(22), pub: "A".repeat(87), key: "A".repeat(43), by: "0".repeat(64), label: "Safari on iPhone" };
  expect(parsePush({ ...push, extra: 1 })).toEqual(push);
  expect(parsePush({ ...push, auth: "short" })).toBeNull();
  expect(validateRpc("alerts.set", { push })).toEqual({ push });
  expect(validateRpc("alerts.set", { push, quiet: null })).toBeNull();
  expect(validateRpc("alerts.set", { chat: { id: A, rule: "mute" } })).toEqual({ chat: { id: A, rule: "mute" } });
  expect(validateRpc("alerts.set", { chat: { id: A, rule: "loud" } })).toBeNull();
  expect(validateRpc("alerts.set", { quiet: null })).toEqual({ quiet: null });
  expect(validateRpc("chat.seen", { at: { [A]: 5 }, since: 3 })).toEqual({ at: { [A]: 5 }, since: 3 });
  for (const bad of [{ at: { x: 5 } }, { at: { [A]: "5" } }, { at: [], since: -1 }]) expect(validateRpc("chat.seen", bad)).toBeNull();
});

test("a notice keeps only what checks out", () => {
  const n = parseNotice({ ws: "w1", thread: A, side: "../x", turn: "t 1", kind: "reply", level: "success", title: "Tom replied", body: "ok", who: { id: "tom", name: "Tom\u0007", emoji: "x", hue: 999, v: 1 }, options: ["Yes", 3], silent: true, page: "evil" });
  expect(n).toEqual({ t: "notice", ws: "w1", thread: A, kind: "reply", level: "success", title: "Tom replied", body: "ok", who: { id: "tom", name: "Tom", emoji: "x", hue: 360, v: 1 }, silent: true });
});
