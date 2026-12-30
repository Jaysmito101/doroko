import { githubKey } from "./accountkey.ts";
import type { Vault } from "./githubclient.ts";
import type { api, rpc } from "./api.ts";

const enc = new TextEncoder();
type Change = { name: string; version: number; value: string | null };
type Copies = Record<string, string>;

export async function encryptChange(key: CryptoKey, slot: string, change: Change) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(slot) }, key, enc.encode(JSON.stringify(change)));
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(bytes)));
}

export async function decryptChange(key: CryptoKey, slot: string, value: string): Promise<Change> {
  const data = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(0, 12), additionalData: enc.encode(slot) }, key, data.slice(12));
  return JSON.parse(new TextDecoder().decode(bytes));
}

function records(vault: Vault) {
  const rows = new Map<string, string>();
  for (const [id, value] of Object.entries(vault.accounts)) rows.set("a:" + id, JSON.stringify(value));
  for (const [id, value] of Object.entries(vault.repos)) rows.set("r:" + id, JSON.stringify(value));
  return rows;
}

export async function githubApi(path: string, method: string, body: unknown, call: typeof api, peer: typeof rpc) {
  try {
    const { key, namespace } = await githubKey();
    const storage = "doroko.github." + namespace;
    return await navigator.locks.request(storage, async () => {
      const local: Copies = JSON.parse(localStorage.getItem(storage) ?? "{}");
      const devices = await call<{id: string; online: boolean}[]>("/api/devices").catch(() => null);
      const peers = devices?.ok ? devices.data.filter(d => d.online) : [];
      let source: string | undefined;
      let remote: Copies = {};
      for (const d of peers) {
        try { remote = await peer<Copies>(d.id, "vault.read"); source = d.id; break; }
        catch { /* An older or unreachable device cannot sync this vault. */ }
      }
      const result = await applyGithub(key, namespace, local, remote, location.origin, path, method, body);
      localStorage.setItem(storage, JSON.stringify(local));
      if (source) {
        for (const [slot, value] of Object.entries(local)) {
          if (remote[slot] !== value) await peer(source, "vault.write", { slot: slot.slice(7), value }).catch(() => {});
        }
      }
      return { ok: result.ok, status: result.status, data: await result.json() };
    });
  } catch (e) {
    return { ok: false, status: 503, data: { error: e instanceof Error ? e.message : "GitHub storage unavailable" } };
  }
}

export async function applyGithub(key: CryptoKey, namespace: string, local: Copies, remote: Copies, origin: string,
  path: string, method: string, body?: unknown) {
  const vault: Vault = { accounts: {}, repos: {} };
  const latest = new Map<string, Change>();
  // Each connection or workspace has its own encrypted record. Keep deletions
  // as versioned tombstones so an offline copy cannot undo a disconnect.
  for (const copies of [local, remote]) {
    for (const [slot, value] of Object.entries(copies)) {
      const change = await decryptChange(key, slot, value);
      const prior = latest.get(change.name);
      if (prior && prior.version > change.version) continue;
      latest.set(change.name, change);
      local[slot] = value;
    }
  }
  for (const {name, value} of latest.values()) {
    if (!value) continue;
    if (name.startsWith("a:")) vault.accounts[Number(name.slice(2))] = JSON.parse(value);
    else vault.repos[name.slice(2)] = JSON.parse(value);
  }
  const before = records(vault);
  const { handleGithub } = await import("./githubclient.ts");
  const result = await handleGithub(new Request(new URL(path, origin), {
    method, body: body === undefined ? undefined : JSON.stringify(body),
  }), vault);
  if (!result) throw new Error("Unknown GitHub operation");
  const after = records(vault);
  for (const name of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(name) === after.get(name)) continue;
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(namespace + name));
    const slot = "github:" + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    const version = Math.max(Date.now(), (latest.get(name)?.version ?? 0) + 1);
    local[slot] = await encryptChange(key, slot, { name, version, value: after.get(name) ?? null });
  }
  return result;
}
