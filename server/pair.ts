import { randomBytes } from "node:crypto";
import { browserApprovalText, verifySig } from "../shared/account.ts";
import { isInboxPublic, type InboxPublic } from "../shared/sealbox.ts";
import { isPqPublic } from "../shared/pqsig.ts";
import { rootOf, type Session } from "./auth.ts";
import { sawActivity } from "./usage.ts";
import { err, json, readJson } from "./http.ts";
import { hit } from "./ratelimit.ts";

/**
 * Trusting a new browser from one you already trust (web/accountkey.ts), with the server as a mailbox only:
 *   1. the new browser using a pairing link or session posts its public key and a one-time encryption key;
 *   2. the user enters the verification code from the new browser in a browser holding the account root;
 *   3. the two browsers exchange a challenge and proof through this mailbox;
 *   4. the approving browser posts the new browser's credential (signed by the account root) and the inbox key, sealed to that one-time key: unreadable here.
 * Requests live in memory for 10 minutes; nothing is stored.
 */
type Req = { id: string; userId: string; session: string; pk: string; pqpk: string; box: InboxPublic; label: string; at: number; challenge?: string; proof?: string; answer?: string };
const reqs = new Map<string, Req>();
const TTL_MS = 10 * 60_000, MAX_WAITING = 5000;
const prune = () => { const now = Date.now(); for (const [k, r] of reqs) if (now - r.at > TTL_MS) reqs.delete(k); };

export async function handlePair(req: Request, s: Session, path: string, ip = "", body?: Record<string, unknown>): Promise<Response | null> {
  prune();
  const mine = (id: unknown) => { const r = typeof id === "string" ? reqs.get(id) : undefined; return r && r.userId === s.userId ? r : undefined; };
  if (path === "/api/account/pair/requests" && req.method === "GET") // for trusted browsers: what waits for approval
    return json([...reqs.values()].filter((r) => r.userId === s.userId && !r.answer).map(({ id, pk, pqpk, box, label, at }) => ({ id, pk, pqpk, box, label, at })));
  if (req.method !== "POST") return null;
  const b = body ?? await readJson(req, path === "/api/account/pair/answer" ? 100_000 : undefined); // the recovery copy goes along
  if (path === "/api/account/pair/request") {
    if (!hit(`pair:${s.userId}`, 10, 15 * 60_000)) return err(429, "too many requests; try again later");
    if (typeof b?.pk !== "string" || !/^[0-9a-f]{64}$/.test(b.pk) || !isPqPublic(b?.pqpk) || !isInboxPublic(b?.box) || typeof b?.label !== "string" || b.label.length > 64 || /[\x00-\x1f\x7f|]/.test(b.label)) return err(400, "invalid request");
    if ([...reqs.values()].filter((r) => r.userId === s.userId).length >= 3) return err(409, "too many browsers waiting; finish or cancel one first");
    if (reqs.size >= MAX_WAITING) return err(503, "too many browsers are being added right now; try again shortly");
    const r: Req = { id: randomBytes(16).toString("hex"), userId: s.userId, session: s.principalId, pk: b.pk, pqpk: b.pqpk, box: { mlkem: b.box.mlkem, x25519: b.box.x25519 }, label: b.label, at: Date.now() };
    reqs.set(r.id, r);
    return json({ id: r.id });
  }
  if (path === "/api/account/pair/status") {
    const r = mine(b?.id);
    return r?.session === s.principalId ? json({ challenge: r.challenge, answer: r.answer ?? null }) : err(404, "this request expired; start again");
  }
  if (path === "/api/account/pair/challenge") {
    const r = mine(b?.id);
    if (!r || r.answer) return err(404, "Request expired.");
    if (typeof b.challenge !== "string" || !/^04[0-9a-f]{128}$/.test(b.challenge)) return err(400, "Invalid challenge.");
    if (r.challenge && r.challenge !== b.challenge) return err(409, "Start a new request on the other browser.");
    r.challenge = b.challenge;
    return json({ proof: r.proof });
  }
  if (path === "/api/account/pair/proof") {
    const r = mine(b?.id);
    if (!r || r.session !== s.principalId || !r.challenge || r.proof) return err(409, "Start a new request.");
    if (typeof b.proof !== "string" || !/^04[0-9a-f]{192}$/.test(b.proof)) return err(400, "Invalid proof.");
    r.proof = b.proof;
    return json({ ok: true });
  }
  if (path === "/api/account/pair/answer") {
    const r = mine(b?.id);
    if (!r || r.answer) return err(404, "that request is gone");
    if (typeof b?.sealed !== "string" || b.sealed.length > 96_000 || !/^s1\.[A-Za-z0-9+/]+={0,2}$/.test(b.sealed)) return err(400, "invalid answer");
    const root = rootOf(s.userId);
    if (!root || typeof b.sig !== "string" || !verifySig(root, browserApprovalText(r.id, b.sealed), b.sig)) {
      return err(403, "approval requires the account key");
    }
    r.answer = b.sealed;
    sawActivity(s.userId, "browser_pair_approved", ip);
    return json({ ok: true });
  }
  if (path === "/api/account/pair/cancel") {
    const r = mine(b?.id);
    if (r?.session === s.principalId) reqs.delete(r.id);
    return json({ ok: true });
  }
  return null;
}
