import { expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, revocationsText, type Revocations } from "../shared/account.ts";
import { recoveryText } from "../shared/recovery.ts";
import { Replica, summarize, difference } from "./replica.ts";

test("notifications do not fill the store, and cleared ones stay cleared", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
    const open = (dev: string, revoked: string[] = []) => {
      const body = { v: 1, acct, kind: "device", pk: dev.repeat(64), dev, label: dev, iat: 1 } as const;
      const cred = { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), sk)).toString("hex") };
      return new Replica(join(dir, dev), () => ({ acct, cred, ...(revoked.length ? { revoked: { revoked } as unknown as Revocations } : {}) }), () => {});
    };
    const a = open("a"), b = open("b"), sealed = "s1." + "A".repeat(4000), base = Date.now() * 4096;
    const before = a.snapshot().update.length;
    for (let i = 0; i < 300; i++) { a.addNotice(base + i, sealed); if (i % 3) a.inbox([base + i], i % 2 === 0); }
    expect(a.snapshot().update.length).toBe(before); // the settings are untouched
    expect(a.inbox().length).toBeLessThan(30);
    a.addNotice(base - 40 * 86400_000 * 4096, sealed);
    expect(a.inbox().some((n) => n.id < base)).toBe(false); // too old
    b.merge(a.snapshot());
    expect(b.inbox()).toEqual(a.inbox());
    const top = a.inbox()[0]!.id, stale = b.snapshot();
    a.inbox([top], true);
    const now = a.snapshot(), delta = difference(now, summarize(now), summarize(stale))!;
    expect(JSON.stringify(delta.notices)).not.toContain("s1."); // b has the texts already
    b.merge(delta);
    a.merge(stale); // an offline copy does not bring it back
    for (const r of [a, b]) expect(r.inbox().some((n) => n.id === top)).toBe(false);
    expect(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))).toBeUndefined();

    const x = "c".repeat(16), y = "d".repeat(16);
    a.merge(b.snapshot()); b.merge(a.snapshot());
    expect(a.seen({ since: 900, at: { [x]: 1000, [y]: 5000 } }).changed).toBe(true);
    expect(b.seen({ since: 700, at: { [x]: 2000, bad: 5 } }).changed).toBe(true);
    b.merge(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))); a.merge(b.snapshot());
    for (const r of [a, b]) expect(r.seen()).toEqual({ since: 700, at: { [x]: 2000, [y]: 5000 }, changed: false });
    expect(a.seen({ at: { [x]: 1500 } }).changed).toBe(false); // older news
    expect(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))).toBeUndefined();
    b.seen({ at: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [String(i).padStart(16, "0"), 10_000 + i])) });
    expect(Object.keys(b.seen().at)).toHaveLength(400);

    const chat = "c".repeat(16), to = { endpoint: "https://web.push.apple.com/Q", p256dh: "A".repeat(87), auth: "A".repeat(22), pub: "A".repeat(87), key: "A".repeat(43), by: "e".repeat(64), label: "Safari" };
    a.alerts({ quiet: "22:00-08:00 UTC" }); a.alerts({ chat: { id: chat, rule: "mute" } }); a.alerts({ push: { id: "1".repeat(16), to } });
    b.merge(a.snapshot());
    expect(b.alerts()).toMatchObject({ quiet: "22:00-08:00 UTC", chats: { [chat]: "mute" }, push: [{ id: "1".repeat(16), label: "Safari" }] });
    expect(open("b", ["e".repeat(64)]).alerts().push).toEqual([]); // that browser was signed out of the account
    b.alerts({ chat: { id: chat, rule: "all" } }); b.alerts({ quiet: null }); a.merge(b.snapshot());
    expect(a.alerts()).toMatchObject({ quiet: null, chats: {} });

    const relay = { kind: "static" as const, urls: ["turn:a.example.com:3478"], username: "me", key: "pw", at: 5 };
    const [id] = [...a.turn({ add: relay }).keys()];
    b.merge(a.snapshot());
    expect([...b.turn()]).toEqual([[id!, relay]]); // added on one, usable on the other
    b.turn({ remove: id! }); a.merge(b.snapshot());
    expect(a.turn().size).toBe(0);
    for (let i = 0; i < 3; i++) a.turn({ add: relay });
    expect(() => a.turn({ add: relay })).toThrow(/At most 3/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("settings stay with the devices when they move to another account, and nothing of the old one's own does", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const account = () => {
      const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
      return (dev: string) => {
        const body = { v: 1, acct, kind: "device", pk: dev.repeat(64), dev, label: dev, iat: 1 } as const;
        return new Replica(join(dir, dev), () => ({ acct, cred: { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), sk)).toString("hex") } }), () => {});
      };
    };
    const was = account(), now = account(), a0 = was("a"), b0 = was("b"), chat = "c".repeat(16), id = Date.now() * 4096;
    const relay = { kind: "static" as const, urls: ["turn:a.example.com:3478"], username: "me", key: "pw", at: 5 };
    a0.snapshot(); b0.merge(a0.snapshot()); a0.merge(b0.snapshot());
    a0.settings(["name", "a", "Desk"]); a0.settings(["favorite", "b", "on"]); a0.alerts({ quiet: "22:00-08:00 UTC" }); a0.turn({ add: relay }); a0.turn({ add: { ...relay, at: 6 } });
    a0.seen({ since: 5, at: { [chat]: 1000 } }); a0.addNotice(id, "s1." + "A".repeat(4000));
    a0.vault("1".repeat(64), "G".repeat(80)); a0.meet({ mode: "relays" });
    a0.alerts({ push: { id: "1".repeat(16), to: { endpoint: "https://web.push.apple.com/Q", p256dh: "A".repeat(87), auth: "A".repeat(22), pub: "A".repeat(87), key: "A".repeat(43), by: "e".repeat(64), label: "Safari" } } });
    b0.merge(a0.snapshot());
    const secret = a0.meet()!.secret, old = JSON.stringify(a0.snapshot());

    const a = now("a");
    expect(a.settings([]).map((d) => [d.id, d.name])).toEqual([["a", "Desk"]]); // the other one has not moved yet
    expect(a.alerts()).toMatchObject({ quiet: "22:00-08:00 UTC", push: [] });
    expect(a.seen().at).toEqual({ [chat]: 1000 });
    expect([a.inbox(), a.vault(), a.meet()]).toEqual([[], {}, null]);
    const raw = Buffer.from(a.snapshot().update, "base64").toString("latin1");
    for (const gone of [secret, "GGGGGGGG", "web.push.apple.com"]) expect(raw).not.toContain(gone);

    // changed and removed there before the second one comes along with the same old copy
    a.settings(["name", "a", "Studio"]); a.alerts({ quiet: null }); a.meet({ mode: "relays" });
    const [gone, kept] = [...a.turn().keys()]; a.turn({ remove: gone! });
    const b = now("b");
    expect(b.turn().size).toBe(2);
    b.merge(a.snapshot()); a.merge(b.snapshot());
    for (const r of [a, b]) {
      expect(r.settings([]).map((d) => [d.id, d.name, d.favorite])).toEqual([["b", "b", true], ["a", "Studio", false]]);
      expect([...r.turn().keys()]).toEqual([kept!]);
      expect(r.alerts().quiet).toBeNull();
      expect(r.meet()).toEqual(a.meet()!);
    }
    expect(JSON.stringify(was("a").snapshot())).toBe(old); // going back finds the old account as it was

    b.forget();
    expect(account()("b").turn().size).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("offline edits converge, survive restart and cannot grant or restore membership", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const sk = ed25519.utils.randomSecretKey();
    const acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
    const sign = (t: string) => Buffer.from(ed25519.sign(new TextEncoder().encode(t), sk)).toString("hex");
    function open(dev: string) {
      const body = { v: 1, acct, kind: "device", pk: dev.repeat(64), dev, label: dev, iat: 1 } as const;
      const cred = { ...body, sig: sign(credText(body)) };
      let revoked: Revocations | undefined;
      return new Replica(join(dir, dev), () => ({ acct, cred, revoked }), r => { revoked = r; });
    }
    const a = open("a"), b = open("b");
    const forged = b.snapshot();
    forged.members[0]!.label = "fake";
    a.merge(forged);
    expect(a.settings([])).toHaveLength(1);
    a.merge(b.snapshot());
    b.merge(a.snapshot());
    const id = Date.now() * 4096;
    expect(() => a.addNotice(id, "plaintext")).toThrow();
    const sealed = "s1." + "A".repeat(3000);
    a.addNotice(id, sealed);
    b.merge(a.snapshot());
    expect(open("b").inbox()).toEqual([{ id, sealed, read: false }]);
    b.inbox([id]);
    a.merge(b.snapshot());
    expect(a.inbox()[0]?.read).toBe(true);
    a.inbox([id], true);
    b.addNotice(id + 1, sealed);
    b.merge(a.snapshot());
    a.merge(b.snapshot());
    expect(a.inbox()).toEqual([{ id: id + 1, sealed, read: false }]);
    expect(b.inbox()).toEqual(a.inbox());
    const slot = "e".repeat(64), encrypted = "A".repeat(100);
    a.vault(slot, encrypted);
    b.merge(a.snapshot());
    expect(open("b").vault()).toEqual({ ["github:" + slot]: encrypted });
    expect(() => a.vault(slot, "invalid")).toThrow();
    const initial = b.snapshot();
    a.settings(["group", "b", "Work"]);
    const grouped = a.snapshot();
    const delta = difference(grouped, summarize(grouped), summarize(initial))!;
    expect(delta.members).toEqual([]);
    b.merge(delta);
    expect(open("b").settings([]).find(d => d.id === "b")?.group).toBe("Work");
    expect(difference(grouped, summarize(grouped), summarize(b.snapshot()))).toBeUndefined();
    a.settings(["group", "b"]);
    const cleared = a.snapshot();
    expect(summarize(cleared).vector).toBe(summarize(grouped).vector);
    b.merge(difference(cleared, summarize(cleared), summarize(grouped)));
    expect(b.settings([])).toEqual(a.settings([]));
    a.settings(["name", "b", "Laptop"]);
    b.settings(["favorite", "b", "on"]);
    const left = a.snapshot(), right = b.snapshot();
    a.merge(right);
    b.merge(left);
    expect(open("a").settings([])).toEqual(b.settings([]));
    expect(b.settings([])[0]).toMatchObject({ name: "Laptop", favorite: true });
    a.settings(["name", "b", "One"]);
    b.settings(["name", "b", "Two"]);
    const before = a.snapshot();
    a.merge(b.snapshot());
    b.merge(before);
    expect(a.settings([])).toEqual(b.settings([]));
    b.settings(["name", "b"]);
    b.merge(left);
    expect(b.settings([])[0]?.name).toBe("b");
    const body = { v: 1, acct, seq: 2, revoked: ["b".repeat(64)] } as const;
    const record = { ...body, revoked: [...body.revoked] };
    const sig = sign(revocationsText(record));
    a.acceptRevocations({ ...record, seq: 3, sig });
    expect(a.settings([])).toHaveLength(2);
    a.acceptRevocations({ ...record, sig });
    const older = { ...record, seq: 1, revoked: [] };
    a.acceptRevocations({ ...older, sig: sign(revocationsText(older)) });
    a.merge(left);
    expect(a.settings([])).toHaveLength(1);
    expect(() => a.merge({ ...left, update: "bad" })).toThrow();
    expect(a.settings([])).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("devices share which browsers belong to the account, and the latest choice about the server's relay", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex"), gone: Record<string, string[]> = { a: [], b: [] };
    const cred = (pk: string, iat: number, dev?: string, by = sk) => { const body = { v: 1 as const, acct, kind: dev ? "device" as const : "client" as const, pk: pk.repeat(64), ...(dev ? { dev } : {}), label: pk, iat }; return { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), by)).toString("hex") }; };
    const open = (dev: string) => new Replica(join(dir, dev), () => ({ acct, cred: cred(dev, 1, dev), revoked: { revoked: gone[dev] } as unknown as Revocations }), () => {});
    const a = open("a"), b = open("b"), names = (r: Replica) => r.snapshot().browsers!.map((c) => c.label).sort();
    a.addBrowsers([cred("1", 5), cred("2", 6)]); b.addBrowsers([cred("3", 7), cred("4", 8, undefined, ed25519.utils.randomSecretKey())]);
    expect(names(b)).toEqual(["3"]); // the other one was not signed by the account
    b.merge(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))); a.merge(b.snapshot());
    for (const r of [a, b]) expect(names(r)).toEqual(["1", "2", "3"]);
    expect(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))).toBeUndefined();
    gone.b = ["1".repeat(64)];
    expect(names(b)).toEqual(["2", "3"]);
    b.merge(a.snapshot()); expect(names(b)).toEqual(["2", "3"]); // a copy that did not hear yet does not bring it back

    const now = Date.now();
    a.serverRelay({ on: true, at: now - 50 }); b.serverRelay({ on: false, at: now - 90 });
    b.merge(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))); a.merge(b.snapshot());
    for (const r of [a, b]) expect(r.serverRelay()).toEqual({ on: true, at: now - 50 });
    a.serverRelay({ on: false, at: now + 86400_000 }); a.serverRelay("nonsense");
    expect(a.serverRelay()).toEqual({ on: true, at: now - 50 });

    a.addCreds([cred("c", 3, "c")]); a.addCreds([cred("d", 9, "c")]); // the same device added again, with a new key
    expect(a.settings([]).map((d) => [d.id, d.pk[0]])).toEqual([["a", "a"], ["c", "d"], ["b", "b"]].filter(([id]) => a.settings([]).some((x) => x.id === id)).sort());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every device keeps the newest recovery copy its account signed", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex"), sign = (t: string, by = sk) => Buffer.from(ed25519.sign(new TextEncoder().encode(t), by)).toString("hex");
    const open = (dev: string) => {
      const body = { v: 1, acct, kind: "device", pk: dev.repeat(64), dev, label: dev, iat: 1 } as const, cred = { ...body, sig: sign(credText(body)) };
      return new Replica(join(dir, dev), () => ({ acct, cred }), () => {});
    };
    const make = (iat: number, by = sk) => { const b = { v: 1 as const, acct, iat, wrapped: { salt: "c2FsdA==", iv: "aXZpdml2aXZpdml2", ct: "cm9vdA==" } }; return { ...b, sig: sign(recoveryText(b), by) }; };
    const a = open("a"), b = open("b"), first = make(10), second = make(20);
    a.addRecovery(first); b.merge(a.snapshot());
    expect(b.snapshot().recovery).toEqual(first);
    b.addRecovery(second); b.addRecovery(first); b.addRecovery(make(30, ed25519.utils.randomSecretKey())); b.addRecovery({ ...second, iat: 40 });
    expect(b.snapshot().recovery).toEqual(second);
    const delta = difference(b.snapshot(), summarize(b.snapshot()), summarize(a.snapshot()))!;
    expect(delta.recovery).toEqual(second);
    a.merge(delta); b.merge(a.snapshot());
    expect(a.snapshot().recovery).toEqual(second);
    expect(difference(a.snapshot(), summarize(a.snapshot()), summarize(b.snapshot()))).toBeUndefined();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the settings of a backup are merged: what was lost comes back, what is newer stays", () => {
  const dir = mkdtempSync(join(tmpdir(), "mesh-"));
  try {
    const sk = ed25519.utils.randomSecretKey(), acct = Buffer.from(ed25519.getPublicKey(sk)).toString("hex");
    const body = { v: 1, acct, kind: "device", pk: "a".repeat(64), dev: "a", label: "a", iat: 1 } as const;
    const cred = { ...body, sig: Buffer.from(ed25519.sign(new TextEncoder().encode(credText(body)), sk)).toString("hex") };
    const open = (file: string, of = acct) => new Replica(join(dir, file), () => ({ acct: of, cred }), () => {});
    const now = open("now"), chat = "c".repeat(16), other = "d".repeat(16);
    now.settings(["name", "a", "First"]); now.alerts({ chat: { id: chat, rule: "mute" } });
    copyFileSync(join(dir, "now"), join(dir, "backup"));
    now.settings(["name", "a", "Second"]); now.alerts({ chat: { id: chat, rule: "all" } }); now.alerts({ chat: { id: other, rule: "needed" } });
    now.take(join(dir, "backup"));
    expect(now.settings([])[0]!.name).toBe("Second");
    expect(now.alerts().chats).toEqual({ [other]: "needed" }); // removed since, and it stays so
    const fresh = open("fresh"); fresh.take(join(dir, "backup"));
    expect([fresh.settings([])[0]!.name, fresh.alerts().chats]).toEqual(["First", { [chat]: "mute" }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
