// Backups of several devices in one file: each device encrypts its own part, and this tab only puts the parts together (shared/backup.ts).
import { BACKUP_FROM, newSalt, partKey, passwordKey, type BackupPiece } from "../shared/backup.ts";
import { rpc } from "./api.ts";

export type BackupDevice = { id: string; name: string; online: boolean; protocol?: number };
/** Why a device cannot be backed up now, or "". */
export const notNow = (d: BackupDevice) => !d.online ? "Offline, so not included" : (d.protocol ?? 1) < BACKUP_FROM ? "Needs an update of Doroko first" : "";
export type Progress = { got: number; state: "waiting" | "saving" | "done" | "failed"; error?: string; files?: number; left?: string[] };
type Call = <T>(dev: string, method: string, params: Record<string, unknown>) => Promise<T>;

const bytesOf = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One device's part, whole or not at all. */
export async function takePart(dev: string, key: Uint8Array, salt: string, say: (p: Progress) => void, stopped: () => boolean, call: Call = rpc): Promise<Blob> {
  const part = newSalt(), { id } = await call<{ id: string }>(dev, "backup.start", { key: partKey(key, part), salt, part });
  try {
    const pieces: Uint8Array<ArrayBuffer>[] = [];
    for (let at = 0, bad = 0; ;) {
      if (stopped()) throw new Error("Stopped");
      let p: BackupPiece;
      try { p = await call<BackupPiece>(dev, "backup.read", { id, offset: at }); bad = 0; }
      catch (e) { if (++bad > 4 || /no longer there|changed while|could not be read|ENOSPC/.test((e as Error).message)) throw e; await pause(1000 * bad); continue; } // the connection may come back
      const b = bytesOf(p.data);
      if (b.length) { pieces.push(b); at += b.length; }
      if (p.done && at === p.size) { say({ got: at, state: "done", files: p.files, left: p.left }); return new Blob(pieces); }
      if (p.done && !b.length) throw new Error("The device sent less than it said");
      say({ got: at, state: "saving", files: p.files });
      if (!b.length) await pause(250); // the device is still writing it
    }
  } finally { void call(dev, "backup.end", { id }).catch(() => {}); }
}

/** All of them at once; one that fails leaves the others alone. Null when none worked. */
export async function backUp(devs: BackupDevice[], password: string, say: (dev: string, p: Progress) => void, stopped: () => boolean, call: Call = rpc): Promise<Blob | null> {
  for (const d of devs) say(d.id, { got: 0, state: "waiting" });
  const salt = newSalt(), key = await passwordKey(password, salt);
  const parts = await Promise.all(devs.map(async (d) => {
    try { return await takePart(d.id, key, salt, (p) => say(d.id, p), stopped, call); }
    catch (e) { say(d.id, { got: 0, state: "failed", error: (e as Error).message }); return null; }
  }));
  const good = parts.filter((p) => p !== null);
  return good.length && !stopped() ? new Blob(good, { type: "application/octet-stream" }) : null;
}
