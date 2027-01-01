import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import * as Y from "yjs";
import { isRule, parsePush, parseQuiet, type AlertRule, type AlertSettings, type PushTarget } from "../shared/alerts.ts";
import { credValid, isAccountCred, revocationsValid, type AccountCred, type PqRoot, type PqRootKey, type Revocations } from "../shared/account.ts";
import { cleanRecovery, newerRecovery, recoveryValid, type RecoveryCopy } from "../shared/recovery.ts";
import { parseMeet, PUBLIC_RELAYS, type MeetMode, type MeetSettings } from "../shared/meet.ts";
import { MAX_RELAYS, parseRelay, parseRelayChoice, type RelayChoice, type TurnRelay } from "../shared/turn.ts";

type Account = { acct: string; cred: AccountCred; revoked?: Revocations; pqRoot?: PqRoot };
/**
 * One notification between the devices: `s` its sealed text, `r` read, `x` cleared (the text is gone; the mark keeps an offline device from
 * bringing it back). Read and cleared only ever go one way, so copies merge in any order. They live beside the Yjs document, not in it:
 * that one keeps a trace of everything ever deleted, and filled up for good after about a thousand notifications.
 */
type Note = { id: number; s?: string; r?: 1; x?: 1 };
type Snapshot = { members: AccountCred[]; update: string; notices?: Note[]; seen?: Seen;
  /** The browsers trusted for the account, as far as any device met them; and whether the Doroko server may carry traffic (the latest choice counts). */
  browsers?: AccountCred[]; relay?: RelayChoice;
  /** The account's recovery copy, which only the recovery code opens: every device keeps the newest. */
  recovery?: RecoveryCopy };
const BROWSERS = 100;
/** Signatures that checked out before: every read goes over all of them, and a post-quantum one takes milliseconds. */
const checkedCreds = new Set<string>();
function signedBy(c: AccountCred, acct: string, kind: "device" | "client", pqRoot: PqRootKey): boolean {
  if (!isAccountCred(c) || c.acct !== acct || c.kind !== kind) return false;
  const k = digest(JSON.stringify([acct, kind, pqRoot, c.pk, c.dev, c.label, c.iat, c.sig, c.pq?.pk, c.pq?.sig]));
  if (checkedCreds.has(k)) return true;
  if (!credValid(c, acct, kind, null, pqRoot)) return false;
  if (checkedCreds.size >= 2000) checkedCreds.clear();
  checkedCreds.add(k);
  return true;
}
function goodRecovery(v: unknown, acct: string, pqRoot: PqRootKey): RecoveryCopy | undefined {
  if (!v) return;
  const text = JSON.stringify(v), k = text.length < 100_000 ? digest(JSON.stringify(["recovery", acct, pqRoot, text])) : "";
  if (!k || (!checkedCreds.has(k) && !recoveryValid(v, acct, pqRoot))) return;
  if (checkedCreds.size >= 2000) checkedCreds.clear();
  checkedCreds.add(k);
  return cleanRecovery(v as RecoveryCopy);
}
const laterChoice = (a: RelayChoice | undefined, b: unknown, now = Date.now()): RelayChoice | undefined => { const c = parseRelayChoice(b); return c && c.at < now + 5 * 60_000 && c.at > (a?.at ?? 0) ? c : a; };
/** Up to when the person has read each conversation, on whichever browser; `since`: when they began to keep track. Merged by the latest (`since`: the earliest). */
export type Seen = { since?: number; at: Record<string, number> };
const SEEN = 400;
function mergeSeen(lists: (Seen | undefined)[], now = Date.now()): Seen {
  const at = new Map<string, number>(), ok = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v < now + 86400_000;
  let since = Infinity;
  for (const s of lists) {
    if (ok(s?.since)) since = Math.min(since, s.since);
    for (const [id, v] of Object.entries(s?.at ?? {})) if (/^[0-9a-f]{16}$/.test(id) && ok(v) && v > (at.get(id) ?? 0)) at.set(id, v);
  }
  // the longest unread go first; sorted by id, so equal records are equal text
  const kept = [...at].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, SEEN).sort((a, b) => a[0] < b[0] ? -1 : 1);
  return { ...(since < Infinity ? { since } : {}), at: Object.fromEntries(kept) };
}
const NOTES = { chars: 110_000, cleared: 500, ms: 30 * 86400_000 };
const isSealed = (v: unknown): v is string => typeof v === "string" && v.length <= 16_000 && /^s1\.[A-Za-z0-9+/]{1000,}={0,2}$/.test(v);
const isNoteId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && /^[0-9]{16}$/.test(String(v));
/** Merge copies, then keep what fits: unread before read, newest first, a month at most. */
function mergeNotes(lists: Note[][], now = Date.now()): Note[] {
  const all = new Map<number, Note>();
  for (const n of lists.flat()) {
    if (!isNoteId(n?.id) || n.s !== undefined && !isSealed(n.s)) throw new Error("Invalid sealed notice");
    if (n.id / 4096 < now - NOTES.ms || n.id / 4096 > now + 86400_000) continue;
    const had = all.get(n.id), x = n.x === 1 || had?.x === 1, s = had?.s ?? n.s;
    all.set(n.id, x ? { id: n.id, x: 1 } : { id: n.id, ...(s ? { s } : {}), ...(n.r === 1 || had?.r ? { r: 1 as const } : {}) });
  }
  const rows = [...all.values()].sort((a, b) => b.id - a.id), cleared = rows.filter((n) => n.x).slice(0, NOTES.cleared);
  let size = 0;
  const kept = rows.filter((n) => n.s).sort((a, b) => (a.r ?? 0) - (b.r ?? 0) || b.id - a.id).filter((n) => (size += n.s!.length) <= NOTES.chars);
  return [...kept, ...cleared].sort((a, b) => b.id - a.id);
}
const label = (v: unknown) => typeof v === "string" && /^[^\x00-\x1f\x7f]{1,64}$/u.test(v);
const key = /^(name|group|favorite):[a-f0-9]{64}$/;
const ALERTS = { chats: 500, push: 20 };
/** The person's choices about alerts are settings like any other, the same on every device. */
function isAlert(k: string, v: unknown): boolean {
  if (k === "alert:quiet") return !!parseQuiet(v);
  if (/^alert:chat:[0-9a-f]{16}$/.test(k)) return v === "needed" || v === "mute";
  if (!/^alert:push:[0-9a-f]{16}$/.test(k) || typeof v !== "string" || v.length > 2000) return false;
  try { return !!parsePush(JSON.parse(v)); } catch { return false; }
}

const TURN_KEY = /^turn:[0-9a-f]{16}$/;
/** A TURN relay of the owner's (shared/turn.ts), the same on every device. */
function relayOf(v: unknown): TurnRelay | null {
  if (typeof v !== "string" || v.length > 3000) return null;
  try { return parseRelay(JSON.parse(v)); } catch { return null; }
}
/** How the owner's devices and browsers find each other (shared/meet.ts): one setting, so its secret always goes with its list of relays. */
function meetOf(v: unknown): MeetSettings | null {
  if (typeof v !== "string" || v.length > 3000) return null;
  try { return parseMeet(JSON.parse(v)); } catch { return null; }
}

/**
 * The settings stay with the device when it moves to another account: what it takes along the first time it writes for that one. Left out is
 * what belongs to the account before: its GitHub vault and notifications (sealed for its browsers), its browsers' push targets, and how its
 * devices and browsers find each other, with a secret they all know.
 */
const CARRIED = (k: string, v: unknown) => key.test(k) ? (k.startsWith("favorite:") ? v === "yes" : label(v)) : TURN_KEY.test(k) ? !!relayOf(v) : !k.startsWith("alert:push:") && isAlert(k, v);
function carry(doc: Y.Doc, from: Snapshot) {
  const old = new Y.Doc();
  Y.applyUpdate(old, Buffer.from(from.update, "base64"));
  for (const [k, v] of old.getMap<string>("preferences")) if (CARRIED(k, v)) {
    // Every device that moves writes the same setting as the same edit. So one that moves later repeats what the others have, and does not
    // undo what was changed or removed there since.
    const one = new Y.Doc();
    one.clientID = parseInt(digest(JSON.stringify([k, v])).slice(0, 8), 16);
    one.getMap<string>("preferences").set(k, v);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(one));
  }
}

export type Summary = { vector: string; members: string; history: string; /** The browsers, the relay choice and the recovery copy. */ people?: string; /** Notifications: how they all stand, and whose text is here. */ notices?: string; have?: number[] };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export function summarize(s: Snapshot): Summary {
  return {
    vector: Buffer.from(Y.encodeStateVectorFromUpdate(Buffer.from(s.update, "base64"))).toString("base64"),
    members: digest(JSON.stringify(s.members.map(c => c.sig + (c.pq?.pk ?? "")))),
    people: digest(JSON.stringify([(s.browsers ?? []).map(c => c.sig + (c.pq?.pk ?? "")), s.relay ?? null, s.recovery?.sig ?? null])),
    // State vectors alone cannot detect deletions.
    history: digest(s.update),
    notices: digest(JSON.stringify([(s.notices ?? []).map(n => [n.id, n.r ?? 0, n.x ?? 0]), s.seen?.since ?? 0, Object.entries(s.seen?.at ?? {})])),
    have: (s.notices ?? []).filter(n => n.s).map(n => n.id),
  };
}

export function difference(s: Snapshot, local: Summary, remote?: Summary) {
  if (!remote) return s;
  if (remote.history === local.history && remote.members === local.members && remote.notices === local.notices && remote.people === local.people) return undefined;
  return {
    members: remote.members === local.members ? [] : s.members,
    update: Buffer.from(Y.diffUpdate(Buffer.from(s.update, "base64"), Buffer.from(remote.vector, "base64"))).toString("base64"),
    ...(remote.people === local.people ? {} : { browsers: s.browsers ?? [], ...(s.relay ? { relay: s.relay } : {}), ...(s.recovery ? { recovery: s.recovery } : {}) }),
    ...(remote.notices === local.notices ? {} : { notices: (s.notices ?? []).map(({ s: text, ...n }) => text && !remote.have?.includes(n.id) ? { ...n, s: text } : n), ...(s.seen ? { seen: s.seen } : {}) }),
  };
}

/** One per device: a device that was added again has a newer credential, for a new key. */
export function newest(members: AccountCred[]): AccountCred[] {
  const by = new Map<string, AccountCred>();
  for (const c of members) { const had = by.get(c.dev!); if (!had || c.iat > had.iat) by.set(c.dev!, c); }
  return members.filter(c => by.get(c.dev!) === c);
}

// CLI and daemon can both write while disconnected. Serialize read/merge/write across processes.
const MAX_HISTORY = 1024 * 1024;
export class Replica {
  /** Told when anything here changed, whether by this device or by another's copy. */
  onChange: () => void = () => {};
  // Every author costs room in the document's history for good, so one per run of the daemon and not one per edit. Never kept across runs:
  // an author whose earlier edits were lost (a restored backup) would write different things under the same numbers.
  private author = { id: new Y.Doc().clientID, clock: 0 };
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

  private transaction(incoming?: Partial<Snapshot>, edit?: (prefs: Y.Map<string>, members: AccountCred[], notes: Note[]) => void, read?: Seen, behind = false) {
    const a = this.current();
    const db = new Database(this.file);
    try {
      db.exec("PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS replicas(root TEXT PRIMARY KEY, data TEXT)");
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.query("SELECT data FROM replicas WHERE root=?").get(a.acct) as { data: string } | null;
        const saved: Snapshot | undefined = row ? JSON.parse(row.data) : undefined;
        const doc = new Y.Doc();
        let carriedSeen: Seen | undefined;
        const prefs = doc.getMap<string>("preferences");
        if (!row) try { // the row written last is of the account this device was in until now
          const last = db.query("SELECT data FROM replicas ORDER BY rowid DESC LIMIT 1").get() as { data: string } | null, from: Snapshot | null = last && JSON.parse(last.data);
          if (from) { carry(doc, from); carriedSeen = from.seen; }
        } catch { /* settings that cannot be read do not keep the device out of its new account */ }
        const devices = new Map<string, AccountCred>(), clients = new Map<string, AccountCred>(), pqRoot = a.pqRoot?.pk ?? null, lists: Note[][] = [], seens: (Seen | undefined)[] = [read, carriedSeen];
        let relay: RelayChoice | undefined, recovery: RecoveryCopy | undefined, meet: string | undefined;
        for (const source of [saved, incoming]) {
          if (!source) continue;
          if (source === incoming) meet = prefs.get("meet");
          const { members: devs = [], browsers = [], update } = source;
          if (!Array.isArray(devs) || devs.length > 400 || !Array.isArray(browsers) || browsers.length > 400 || (update !== undefined && (typeof update !== "string" || update.length > MAX_HISTORY)) || (source.notices !== undefined && (!Array.isArray(source.notices) || source.notices.length > 2000))) throw new Error("Invalid replica");
          for (const [creds, kind, into] of [[devs, "device", devices], [browsers, "client", clients]] as const) for (const c of creds) {
            if (!signedBy(c, a.acct, kind, pqRoot) || a.revoked?.revoked.includes(c.pk)) continue;
            const old = into.get(c.pk);
            if (!old || c.iat > old.iat || (c.iat === old.iat && c.sig > old.sig)) {
              into.set(c.pk, { v: 1, acct: a.acct, kind, ...(c.dev ? { dev: c.dev } : {}), pk: c.pk, label: c.label, iat: c.iat, sig: c.sig, ...(c.pq ? { pq: { pk: c.pq.pk, sig: c.pq.sig } } : {}) });
            }
          }
          if (update !== undefined) Y.applyUpdate(doc, Buffer.from(update, "base64"));
          relay = laterChoice(relay, source.relay);
          recovery = newerRecovery(recovery, goodRecovery(source.recovery, a.acct, pqRoot));
          lists.push(source.notices ?? []); seens.push(source.seen);
        }
        if (Y.getState(doc.store, this.author.id) !== this.author.clock) this.author = { id: new Y.Doc().clientID, clock: 0 };
        doc.clientID = this.author.id;
        // said again after what came, so that it is the last word there as well
        if (behind && meet !== undefined && prefs.get("meet") !== meet) prefs.set("meet", meet);
        // Notifications of 0.4.63 and before were kept among the settings: they move out once.
        for (const k of [...prefs.keys()].filter(k => /^(notice|read):[0-9]{16}$/.test(k))) {
          const s = prefs.get(k);
          if (k.startsWith("notice:") && isSealed(s)) lists.push([{ id: Number(k.slice(7)), s, ...(prefs.has("read:" + k.slice(7)) ? { r: 1 as const } : {}) }]);
        }
        for (const k of [...prefs.keys()]) if (/^(notice|read):/.test(k)) prefs.delete(k);
        devices.set(a.cred.pk, { ...a.cred });
        const members = [...devices.values()].sort((x,y) => x.pk.localeCompare(y.pk));
        const edits: Note[] = mergeNotes(lists);
        edit?.(prefs, members, edits);
        const notices = mergeNotes([edits]);
        if (doc.share.size !== 1 || doc.store.pendingStructs || doc.store.pendingDs || members.length > 400) throw new Error("Invalid replica state");
        for (const [k,v] of prefs) {
          if (isAlert(k, v) || (TURN_KEY.test(k) && relayOf(v)) || (k === "meet" && meetOf(v))) continue;
          if (/^github:[a-f0-9]{64}$/.test(k) && typeof v === "string" && /^[A-Za-z0-9+/=]{40,65536}$/.test(v)) continue;
          if (!key.test(k) || (k.startsWith("favorite:") ? v !== "yes" : !label(v))) throw new Error("Invalid preference");
        }
        const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
        if (update.length > MAX_HISTORY) throw new Error("Preference history too large");
        const browsers = [...clients.values()].sort((x, y) => y.iat - x.iat || x.pk.localeCompare(y.pk)).slice(0, BROWSERS);
        const snapshot: Snapshot = { members, update, notices, seen: mergeSeen(seens), browsers, ...(relay ? { relay } : {}), ...(recovery ? { recovery } : {}) };
        const data = JSON.stringify(snapshot);
        if (row?.data !== data) db.query("INSERT OR REPLACE INTO replicas VALUES (?,?)").run(a.acct, data);
        db.exec("COMMIT");
        this.author.clock = Y.getState(doc.store, this.author.id);
        if (row?.data !== data) queueMicrotask(() => this.onChange());
        return { snapshot, prefs };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally { db.close(true); }
  }

  /** Forget the settings of every account this device was in, so that the next one starts without them. */
  forget() {
    const db = new Database(this.file);
    try { db.exec("PRAGMA busy_timeout=2000; PRAGMA secure_delete=ON; DROP TABLE IF EXISTS replicas"); } finally { db.close(true); }
  }

  snapshot() { return this.transaction().snapshot; }
  /** What a backup of this file had for the same account (daemon/backup.ts). It is merged like a copy from another device, so nothing newer is undone. */
  take(file: string) {
    const db = new Database(file);
    let row: { data: string } | null;
    try { row = db.query("SELECT data FROM replicas WHERE root=?").get(this.current().acct) as { data: string } | null; } finally { db.close(true); }
    if (row) this.merge(JSON.parse(row.data), true);
  }
  /**
   * `behind`: whoever sends it has not heard of the latest removal, so how to find each other may come from the one that was removed: what
   * this device has of that stays.
   */
  merge(value: unknown, behind = false) { this.transaction(value as Snapshot, undefined, undefined, behind); }

  /** Browsers that proved they belong to the account here. Nothing is written for those known already. */
  addBrowsers(creds: AccountCred[]) {
    const known = new Set(this.snapshot().browsers!.map(c => c.sig));
    if (creds.some(c => !known.has(c.sig))) this.transaction({ browsers: creds });
  }
  /** Credentials a browser knows of. */
  addCreds(creds: AccountCred[]) { this.transaction({ members: creds.filter(c => c.kind === "device"), browsers: creds.filter(c => c.kind === "client") }); }
  /** A recovery copy a browser brought. */
  addRecovery(recovery: RecoveryCopy) { this.transaction({ recovery }); }
  /** Whether the Doroko server may carry traffic, after `said`: a choice heard from the server, which has it from one of the browsers. */
  serverRelay(said?: unknown): RelayChoice | undefined {
    const now = this.snapshot().relay, next = laterChoice(now, said);
    return next === now ? now : this.transaction({ relay: next }).snapshot.relay;
  }

  addNotice(id: number, sealed: string) {
    this.transaction(undefined, (_, __, notes) => { notes.push({ id, s: sealed }); });
  }

  inbox(ids: number[] = [], clear = false) {
    const { snapshot } = this.transaction(undefined, (_, __, notes) => {
      for (const n of notes) if (ids.includes(n.id) && !n.x) { if (clear) { delete n.s; n.x = 1; } else n.r = 1; }
    });
    return snapshot.notices!.filter((n) => n.s).map((n) => ({ id: n.id, sealed: n.s!, read: n.r === 1 }));
  }

  /** What the person has read, after adding what a browser knows. `changed`: the others should hear of it. */
  seen(add?: Seen): Seen & { changed: boolean } {
    const before = add ? JSON.stringify(this.snapshot().seen) : "", { snapshot } = add ? this.transaction(undefined, undefined, add) : this.transaction();
    return { ...snapshot.seen!, changed: !!add && JSON.stringify(snapshot.seen) !== before };
  }

  /** The person's choices about alerts, after `change`. */
  alerts(change?: { quiet?: string | null; chat?: { id: string; rule: AlertRule }; push?: { id: string; to: PushTarget }; drop?: string }): AlertSettings & { targets: Map<string, PushTarget> } {
    const { prefs } = this.transaction(undefined, map => {
      if (!change) return;
      const put = (k: string, v: string | null) => { if (v === null) { if (map.has(k)) map.delete(k); } else if (map.get(k) !== v) map.set(k, v); };
      if (change.quiet !== undefined) put("alert:quiet", change.quiet);
      if (change.chat && isRule(change.chat.rule)) put("alert:chat:" + change.chat.id, change.chat.rule === "all" ? null : change.chat.rule);
      if (change.push) put("alert:push:" + change.push.id, JSON.stringify(change.push.to));
      if (change.drop) put("alert:push:" + change.drop, null);
      for (const [prefix, most] of [["alert:chat:", ALERTS.chats], ["alert:push:", ALERTS.push]] as const)
        if ([...map.keys()].filter(k => k.startsWith(prefix)).length > most) throw new Error(prefix === "alert:push:" ? "Too many browsers get alerts already: turn some off first" : "Too many chats have their own rule already");
    });
    const chats: AlertSettings["chats"] = {}, targets = new Map<string, PushTarget>(), revoked = this.current().revoked?.revoked ?? [];
    for (const [k, v] of prefs) {
      if (k.startsWith("alert:chat:")) chats[k.slice(11)] = v as "needed" | "mute";
      // a browser that was signed out of the account gets nothing any more
      if (k.startsWith("alert:push:")) { const to = parsePush(JSON.parse(v)); if (to && !revoked.includes(to.by)) targets.set(k.slice(11), to); }
    }
    return { quiet: prefs.get("alert:quiet") ?? null, chats, push: [...targets].map(([id, t]) => ({ id, label: t.label })), targets };
  }

  /** The owner's TURN relays by id, after `change`. */
  turn(change?: { add: TurnRelay } | { remove: string }): Map<string, TurnRelay> {
    const { prefs } = this.transaction(undefined, map => {
      if (!change) return;
      if ("remove" in change) { if (map.has("turn:" + change.remove)) map.delete("turn:" + change.remove); return; }
      if ([...map.keys()].filter(k => TURN_KEY.test(k)).length >= MAX_RELAYS) throw new Error(`At most ${MAX_RELAYS} relays: remove one first`);
      map.set("turn:" + randomBytes(8).toString("hex"), JSON.stringify(change.add));
    });
    return new Map([...prefs].filter(([k]) => TURN_KEY.test(k)).map(([k, v]) => [k.slice(5), relayOf(v)!]));
  }

  /** How devices find each other, after `change`. The secret is made when it is first set, and again (`renew`) once a key was removed since. */
  meet(change?: { mode?: MeetMode; relays?: string[] } | { first: MeetSettings } | "renew"): MeetSettings | null {
    const seq = this.current().revoked?.seq ?? -1, secret = () => randomBytes(32).toString("hex");
    const { prefs } = this.transaction(undefined, map => {
      if (!change) return;
      const had = meetOf(map.get("meet"));
      if (change === "renew") { if (had && had.seq !== seq) map.set("meet", JSON.stringify({ ...had, secret: secret(), seq })); return; }
      if ("first" in change) { if (!had) map.set("meet", JSON.stringify(change.first)); return; } // chosen in the browser that set up the first device
      const next = { mode: change.mode ?? had?.mode ?? "off", relays: change.relays ?? had?.relays ?? PUBLIC_RELAYS, secret: had?.secret ?? secret(), seq: had?.seq ?? seq };
      if (JSON.stringify(next) !== JSON.stringify(had)) map.set("meet", JSON.stringify(next));
    });
    return meetOf(prefs.get("meet"));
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
      const matches = newest(members).filter(c => c.dev === id);
      if (matches.length !== 1) throw new Error("Choose a unique device id from doroko mesh");
      const k = field + ":" + matches[0]!.pk;
      const value = rest.join(" ");
      if ((field === "name" || field === "group") && label(value)) map.set(k, value);
      else if (field === "favorite" && value === "on") map.set(k, "yes");
      else if ((field === "favorite" && value === "off") || ((field === "name" || field === "group") && !value)) map.delete(k);
      else throw new Error("usage: doroko mesh name|group <id> [name] or doroko mesh favorite <id> on|off");
    });
    return newest(snapshot.members).map(c => ({
      id: c.dev!, group: prefs.get("group:" + c.pk), alias: prefs.get("name:" + c.pk), name: prefs.get("name:" + c.pk) ?? c.label, own: c.label, favorite: prefs.has("favorite:" + c.pk), pk: c.pk,
    })).sort((a,b) => Number(b.favorite) - Number(a.favorite) || a.id.localeCompare(b.id));
  }
}
