import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, revocationsText, type Revocations } from "../shared/account.ts";
import { Replica } from "./replica.ts";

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
