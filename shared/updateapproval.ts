import { sha256 } from "@noble/hashes/sha2.js";
import { clientAllowed, isClientProof, type ClientProof, type PqRootKey, type Revocations } from "./account.ts";
import { canonicalManifest, type SignedRelease } from "./release.ts";

/**
 * A trusted browser approves a signed release for a specific device. A CLI approval also covers
 * a fresh request ID so it cannot authorize another invocation or a dashboard-initiated install.
 */
export type UpdateApproval = { v: 1; dev: string; version: string; release: string; iat: number; client: ClientProof };

/** Long enough for a device that is switched off when its update is approved. */
export const APPROVAL_TTL_MS = 7 * 86400_000;
const SKEW_MS = 10 * 60_000;

/** What identifies a release: the hash of exactly the bytes its signature covers. */
export const releaseHash = (r: Pick<SignedRelease, "manifest">) =>
  Array.from(sha256(new TextEncoder().encode(canonicalManifest(r.manifest))), (b) => b.toString(16).padStart(2, "0")).join("");

export const updateApprovalText = (a: Omit<UpdateApproval, "client">, cliRequest?: string) => {
  const text = `doroko-update-v1|${a.dev}|${a.version}|${a.release}|${a.iat}`;
  return cliRequest === undefined ? text : `${text}|cli|${cliRequest}`;
};

/** The id `doroko update` gives its request in a terminal. */
export const isCliRequest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);

export function isUpdateApproval(v: unknown): v is UpdateApproval {
  if (!v || typeof v !== "object") return false;
  const a = v as Record<string, unknown>;
  return a.v === 1 && typeof a.dev === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(a.dev)
    && typeof a.version === "string" && /^[0-9A-Za-z.+-]{1,32}$/.test(a.version)
    && typeof a.release === "string" && /^[0-9a-f]{64}$/.test(a.release)
    && Number.isSafeInteger(a.iat) && (a.iat as number) > 0 && isClientProof(a.client);
}
/** Only the known fields (what is stored and passed on). */
export const cleanApproval = (a: UpdateApproval): UpdateApproval => {
  const c = a.client.cred;
  return { v: 1, dev: a.dev, version: a.version, release: a.release, iat: a.iat,
    client: { cred: { v: 1, acct: c.acct, kind: c.kind, pk: c.pk, ...(c.dev !== undefined ? { dev: c.dev } : {}), label: c.label, iat: c.iat, sig: c.sig, ...(c.pq ? { pq: { pk: c.pq.pk, sig: c.pq.sig } } : {}) }, sig: a.client.sig, ...(a.client.pq ? { pq: a.client.pq } : {}) } };
};

/** Why this approval does not cover installing `signed` on device `dev` of account `acct`, or null when it does. */
export function approvalProblem(a: unknown, want: { dev: string; signed: SignedRelease; acct: string; revoked: Revocations | null; pqRoot: PqRootKey; now?: number; cliRequest?: string }): string | null {
  if (!isUpdateApproval(a)) return "updates need approval from one of your trusted browsers";
  const now = want.now ?? Date.now();
  if (a.dev !== want.dev) return "that update approval is for another device";
  if (a.version !== want.signed.manifest.version || a.release !== releaseHash(want.signed)) return "that update approval is for a different release; approve this one in the dashboard";
  if (a.iat > now + SKEW_MS) return "that update approval is dated in the future (check this device's clock)";
  if (now - a.iat > APPROVAL_TTL_MS) return "that update approval expired; approve the update again in the dashboard";
  if (!clientAllowed(a.client, want.acct, want.revoked, updateApprovalText(a, want.cliRequest), want.pqRoot)) return "that update approval was not signed by a trusted browser of this device's account";
  return null;
}
