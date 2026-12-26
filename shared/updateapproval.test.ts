import { expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { credText, revocationsText, type AccountCred } from "./account.ts";
import { parseServerMsg } from "./protocol.ts";
import { signManifest } from "./release.ts";
import { validateRpc } from "./rpc.ts";
import { APPROVAL_TTL_MS, approvalProblem, releaseHash, updateApprovalText, type UpdateApproval } from "./updateapproval.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = () => { const sk = ed25519.utils.randomSecretKey(); return { sk, pk: hex(ed25519.getPublicKey(sk)), sign: (t: string) => hex(ed25519.sign(new TextEncoder().encode(t), sk)) }; };
const root = key(), other = key(), browser = key(), relKey = key();
const now = Date.now();
const release = (seq: number, sha = "a") => signManifest({ version: "1.0.0", protocol: 26, minDaemonProtocol: 26, releaseSeq: seq, issuedAt: now, expiresAt: now + 60_000, platforms: { "linux-x64": { sha256: sha.repeat(64), size: 5 } } }, "k1", hex(relKey.sk));
const cred = (r = root, kind: "client" | "device" = "client", pk = browser.pk): AccountCred => { const b = { v: 1 as const, acct: r.pk, kind, pk, ...(kind === "device" ? { dev: "devA" } : {}), label: "x", iat: now }; return { ...b, sig: r.sign(credText(b)) }; };
const signed = release(5);
const approve = (over: Partial<Omit<UpdateApproval, "client">> = {}, c = cred(), by = browser): UpdateApproval => { const a = { v: 1 as const, dev: "devA", version: "1.0.0", release: releaseHash(signed), iat: now, ...over }; return { ...a, client: { cred: c, sig: by.sign(updateApprovalText(a)) } }; };
const want = { dev: "devA", signed, acct: root.pk, revoked: null, pqRoot: null, now };

test("an approval covers one release on one device, for a while, from a trusted browser of that account only", () => {
  expect(approvalProblem(approve(), want)).toBeNull();
  for (const none of [undefined, null, {}, true]) expect(approvalProblem(none, want)).toMatch(/need approval/);
  expect(approvalProblem(approve(), { ...want, dev: "devB" })).toMatch(/another device/);
  expect(approvalProblem(approve(), { ...want, signed: release(6) })).toMatch(/different release/);
  expect(approvalProblem(approve(), { ...want, signed: release(5, "b") })).toMatch(/different release/); // same version, other bytes
  expect(approvalProblem(approve(), { ...want, now: now + APPROVAL_TTL_MS + 1 })).toMatch(/expired/);
  expect(approvalProblem(approve({ iat: now + 3600_000 }), want)).toMatch(/future/);
  expect(approvalProblem({ ...approve(), iat: now - 1 }, want)).toMatch(/trusted browser/); // changed after signing
  expect(approvalProblem(approve({}, cred(other)), want)).toMatch(/trusted browser/);
  expect(approvalProblem(approve({}, cred(), other), want)).toMatch(/trusted browser/);
  expect(approvalProblem(approve({}, cred(root, "device")), want)).toMatch(/trusted browser/); // a device cannot approve
  const r = { v: 1 as const, acct: root.pk, seq: 1, revoked: [browser.pk] };
  expect(approvalProblem(approve(), { ...want, revoked: { ...r, sig: root.sign(revocationsText(r)) } })).toMatch(/trusted browser/);
});

test("CLI approvals are bound to a single invocation, separate from remote approvals", () => {
  const cliRequest = crypto.randomUUID();
  const a = approve();
  const cli = { ...a, client: { ...a.client, sig: browser.sign(updateApprovalText(a, cliRequest)) } };
  expect(approvalProblem(cli, { ...want, cliRequest })).toBeNull();
  expect(approvalProblem(cli, { ...want, cliRequest: crypto.randomUUID() })).toMatch(/trusted browser/);
  expect(approvalProblem(cli, want)).toMatch(/trusted browser/);
  expect(approvalProblem(a, { ...want, cliRequest })).toMatch(/trusted browser/);
  expect(approvalProblem(cli, { ...want, cliRequest, signed: release(6) })).toMatch(/different release/);
});

test("it travels through the RPC and the refusal message; junk does not", () => {
  const a = approve();
  expect(validateRpc("daemon.update", { approval: { ...a, extra: 1 } })).toEqual({ force: false, approval: a });
  expect(validateRpc("daemon.update", { approval: "yes" })).toBeNull();
  const m = { t: "incompatible", minProtocol: 26, latest: "1.0.0" };
  expect(parseServerMsg(JSON.stringify({ ...m, approval: a }))).toEqual({ ...m, approval: a } as any);
  expect(parseServerMsg(JSON.stringify({ ...m, approval: { v: 1 } }))).toEqual(m as any);
});
