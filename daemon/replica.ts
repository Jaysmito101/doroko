import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import * as Y from "yjs";
import { credValid, revocationsValid, type AccountCred, type PqRoot, type Revocations } from "../shared/account.ts";

type Account = { acct: string; cred: AccountCred; revoked?: Revocations; pqRoot?: PqRoot };
type Snapshot = { members: AccountCred[]; update: string };
const label = (v: unknown) => typeof v === "string" && /^[^\x00-\x1f\x7f]{1,64}$/u.test(v);
const key = /^(name|group|favorite):[a-f0-9]{64}$/;

export type Summary = { vector: string; members: string; history: string };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function summarize(s: Snapshot): Summary {
  return {
    vector: Buffer.from(Y.encodeStateVectorFromUpdate(Buffer.from(s.update, "base64"))).toString("base64"),
    members: digest(JSON.stringify(s.members.map(c => c.sig + (c.pq?.pk ?? "")))),
    // State vectors alone cannot detect deletions.
    history: digest(s.update),
  };
}

export function difference(s: Snapshot, local: Summary, remote?: Summary) {
  if (!remote) return s;
  if (remote.history === local.history && remote.members === local.members) return undefined;
  return {
    members: remote.members === local.members ? [] : s.members,
    update: Buffer.from(Y.diffUpdate(Buffer.from(s.update, "base64"), Buffer.from(remote.vector, "base64"))).toString("base64"),
  };
}

// CLI and daemon can both write while disconnected. Serialize read/merge/write across processes.
export class Replica {
  constructor(private file: string, private account: () => Account | null, private revoke: (r: Revocations) => void) {}

  private current() {
    const a = this.account();
    if (!a || a.revoked?.revoked.includes(a.cred.pk)) throw new Error("An authorized device is required");
    return a;
  }

  acceptRevocations(r: unknown) {
    const a = this.current();
    if (!revocationsValid(r, a.acct, a.pqRoot?.pk ?? null) || r.seq <= (a.revoked?.seq ?? -1)) return;
    if (a.revoked?.revoked.some(pk => !r.revoked.includes(pk))) return;
    this.revoke({ v: 1, acct: a.acct, seq: r.seq, revoked: r.revoked, sig: r.sig, ...(r.pq ? { pq: r.pq } : {}) });
  }

  private transaction(incoming?: Snapshot, edit?: (prefs: Y.Map<string>, members: AccountCred[]) => void) {
    const a = this.current();
    const db = new Database(this.file);
    try {
      db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS replicas(root TEXT PRIMARY KEY, data TEXT)");
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.query("SELECT data FROM replicas WHERE root=?").get(a.acct) as { data: string } | null;
        const saved: Snapshot | undefined = row ? JSON.parse(row.data) : undefined;
        const doc = new Y.Doc();
        const prefs = doc.getMap<string>("preferences");
        const devices = new Map<string, AccountCred>();
        for (const source of [saved, incoming]) {
          if (!source) continue;
          if (!Array.isArray(source.members) || source.members.length > 400 || typeof source.update !== "string" || source.update.length > 262144) throw new Error("Invalid replica");
          for (const c of source.members) {
            if (!credValid(c, a.acct, "device", a.revoked, a.pqRoot?.pk ?? null)) continue;
            const old = devices.get(c.pk);
            if (!old || c.iat > old.iat || (c.iat === old.iat && c.sig > old.sig)) {
              devices.set(c.pk, { v: 1, acct: a.acct, kind: "device", dev: c.dev, pk: c.pk, label: c.label, iat: c.iat, sig: c.sig, ...(c.pq ? { pq: { pk: c.pq.pk, sig: c.pq.sig } } : {}) });
            }
          }
          Y.applyUpdate(doc, Buffer.from(source.update, "base64"));
        }
        devices.set(a.cred.pk, { ...a.cred });
        const members = [...devices.values()].sort((x,y) => x.pk.localeCompare(y.pk));
        edit?.(prefs, members);
        if (doc.share.size !== 1 || doc.store.pendingStructs || doc.store.pendingDs || members.length > 400) throw new Error("Invalid replica state");
        // Bound the sealed payload before encoding, including after concurrent offline inserts.
        const notices = [...prefs.keys()].filter(k => /^notice:[0-9]{16}$/.test(k)).sort().reverse();
        let size = 0;
        for (const k of notices) {
          const value = prefs.get(k);
          if (typeof value !== "string" || value.length > 16000 || !/^s1\.[A-Za-z0-9+/]{1000,}={0,2}$/.test(value)) throw new Error("Invalid sealed notice");
          if ((size += value.length) > 90000) {
            prefs.delete(k);
            prefs.delete("read:" + k.slice(7));
          }
        }
        for (const [k,v] of prefs) {
          if (/^notice:[0-9]{16}$/.test(k)) continue;
          if (/^read:[0-9]{16}$/.test(k) && v === "yes") {
            if (!prefs.has("notice:" + k.slice(5))) prefs.delete(k);
            continue;
          }
          if (/^github:[a-f0-9]{64}$/.test(k) && typeof v === "string" && /^[A-Za-z0-9+/=]{40,65536}$/.test(v)) continue;
          if (!key.test(k) || (k.startsWith("favorite:") ? v !== "yes" : !label(v))) throw new Error("Invalid preference");
        }
        const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
        if (update.length > 262144) throw new Error("Preference history too large");
        const snapshot = { members, update };
        const data = JSON.stringify(snapshot);
        if (row?.data !== data) db.query("INSERT OR REPLACE INTO replicas VALUES (?,?)").run(a.acct, data);
        db.exec("COMMIT");
        return { snapshot, prefs };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally { db.close(true); }
  }

  snapshot() { return this.transaction().snapshot; }
  merge(value: unknown) { this.transaction(value as Snapshot); }

  addNotice(id: number, sealed: string) {
    this.transaction(undefined, map => map.set("notice:" + id, sealed));
  }

  inbox(ids: number[] = [], clear = false) {
    const { prefs } = this.transaction(undefined, map => {
      for (const id of ids) {
        if (!map.has("notice:" + id)) continue;
        if (clear) {
          map.delete("notice:" + id);
          map.delete("read:" + id);
        } else if (!map.has("read:" + id)) map.set("read:" + id, "yes");
      }
    });
    return [...prefs].filter(([k]) => k.startsWith("notice:")).map(([k, sealed]) =>
      ({ id: Number(k.slice(7)), sealed, read: prefs.has("read:" + k.slice(7)) }));
  }

  vault(slot?: string, value?: string) {
    const { prefs } = this.transaction(undefined, map => {
      if (slot && value && map.get("github:" + slot) !== value) map.set("github:" + slot, value);
    });
    return Object.fromEntries([...prefs].filter(([k]) => k.startsWith("github:")));
  }

  settings(args: string[]) {
    const { snapshot, prefs } = this.transaction(undefined, (map, members) => {
      if (!args.length) return;
      const [field, id, ...rest] = args;
      const matches = members.filter(c => c.dev === id);
      if (matches.length !== 1) throw new Error("Choose a unique device id from doroko mesh");
      const k = field + ":" + matches[0]!.pk;
      const value = rest.join(" ");
      if ((field === "name" || field === "group") && label(value)) map.set(k, value);
      else if (field === "favorite" && value === "on") map.set(k, "yes");
      else if ((field === "favorite" && value === "off") || ((field === "name" || field === "group") && !value)) map.delete(k);
      else throw new Error("usage: doroko mesh name|group <id> [name] or doroko mesh favorite <id> on|off");
    });
    return snapshot.members.map(c => ({
      id: c.dev!, group: prefs.get("group:" + c.pk), alias: prefs.get("name:" + c.pk), name: prefs.get("name:" + c.pk) ?? c.label, favorite: prefs.has("favorite:" + c.pk), pk: c.pk,
    })).sort((a,b) => Number(b.favorite) - Number(a.favorite) || a.id.localeCompare(b.id));
  }
}
