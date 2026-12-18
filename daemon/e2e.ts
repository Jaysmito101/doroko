import { acceptKeyExchange, type PqAnswer, type PqEnvelope, type PqOffer, type PqSession } from "../shared/pqc.ts";
import type { RpcResponse } from "../shared/rpc.ts";
import type { DeviceAuth } from "../shared/dashauth.ts";
import { authFor } from "./dashauth.ts";

/**
 * Per-daemon ephemeral post-quantum E2E sessions (ML-KEM-768 + X25519 + AES-256-GCM).
 * The server relays only opaque ciphertexts; only this daemon and the initiating browser tab hold the derived keys.
 */

const MAX_SESSIONS = 32;
const IDLE_MS = 30 * 60_000;

type Entry = { session: PqSession; at: number };
const sessions = new Map<string, Entry>();

function prune(now = Date.now()) {
  for (const [id, e] of sessions) {
    if (now - e.at > IDLE_MS) sessions.delete(id);
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

export async function openSession(offer: PqOffer): Promise<PqAnswer & { auth?: DeviceAuth }> {
  prune();
  const { answer, session } = await acceptKeyExchange(offer);
  sessions.set(answer.sid, { session, at: Date.now() });
  const auth = authFor("rpc", answer.sid, offer, answer); // the device signs its half: the tab checks it against the key it remembers
  return auth ? { ...answer, auth } : answer;
}

export async function runEncryptedRpc(
  env: PqEnvelope,
  exec: (method: string, params: unknown) => Promise<RpcResponse>,
): Promise<PqEnvelope> {
  const now = Date.now();
  const entry = sessions.get(env.sid);
  if (!entry || now - entry.at > IDLE_MS) {
    if (entry) sessions.delete(env.sid);
    throw new Error("unknown e2e session");
  }
  entry.at = now;
  const inner = await entry.session.decrypt<{ method?: unknown; params?: unknown }>("c", env);
  if (!inner || typeof inner.method !== "string" || inner.method === "e2e.open" || inner.method === "e2e.rpc") {
    throw new Error("invalid encrypted rpc method");
  }
  const res = await exec(inner.method, inner.params);
  return entry.session.encrypt("s", res);
}

export function closeAll() {
  sessions.clear();
}
