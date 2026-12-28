import type { ThreadSummary, Turn } from "../shared/agentchat.ts";

const DB_NAME = "doroko-chats";
const DB_VERSION = 3;
const KEYS = "keys";
const CHATS = "chats";
const THREADS = "threads"; // whole conversations, one record per device + conversation
const SCHEDULES = "schedules"; // each device's calendar and queue (daemon/schedule.ts), for when it is offline
const THREADS_KEEP = 200; // least recently opened ones beyond this are dropped
const KEY_ID = "local-chat-cache";

type KeyRecord = { id: string; key: CryptoKey };
type ChatRecord = { deviceId: string; iv: ArrayBuffer; cipher: ArrayBuffer; savedAt: number };
type ThreadRecord = { id: string; iv: ArrayBuffer; cipher: ArrayBuffer; savedAt: number };
/** A conversation as last seen: its meta, every turn, and the device revision they are current to (the next poll asks only for newer). */
export type CachedThread = { meta: ThreadSummary; turns: Turn[]; rev: number; boot?: string };

let keyPromise: Promise<CryptoKey> | undefined;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEYS)) db.createObjectStore(KEYS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(CHATS)) db.createObjectStore(CHATS, { keyPath: "deviceId" });
      if (!db.objectStoreNames.contains(THREADS)) db.createObjectStore(THREADS, { keyPath: "id" }).createIndex("savedAt", "savedAt");
      if (!db.objectStoreNames.contains(SCHEDULES)) db.createObjectStore(SCHEDULES, { keyPath: "deviceId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open local chat cache"));
    request.onblocked = () => reject(new Error("Local chat cache is blocked"));
  });
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Local chat cache request failed"));
  });
}

function putKey(db: IDBDatabase, key: CryptoKey): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(KEYS, "readwrite");
    tx.objectStore(KEYS).add({ id: KEY_ID, key } satisfies KeyRecord);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Could not save local cache key"));
    tx.onerror = () => reject(tx.error ?? new Error("Could not save local cache key"));
  });
}

async function getOrCreateKey(db: IDBDatabase): Promise<CryptoKey> {
  const read = async () => await requestResult(db.transaction(KEYS, "readonly").objectStore(KEYS).get(KEY_ID)) as KeyRecord | undefined;
  const existing = await read();
  if (existing?.key) return existing.key;

  const generated = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  try {
    await putKey(db, generated);
    return generated;
  } catch {
    // Another tab may have created the shared non-extractable key at the same time.
    const winner = await read();
    if (winner?.key) return winner.key;
    throw new Error("Could not create local chat cache key");
  }
}

function cacheKey(db: IDBDatabase): Promise<CryptoKey> {
  if (!keyPromise) keyPromise = getOrCreateKey(db).catch((error) => { keyPromise = undefined; throw error; });
  return keyPromise;
}

function isThreadSummary(value: unknown): value is ThreadSummary {
  if (!value || typeof value !== "object") return false;
  const t = value as Record<string, unknown>;
  return typeof t.id === "string" && typeof t.agent === "string" && typeof t.ws === "string"
    && typeof t.title === "string" && typeof t.createdAt === "number" && typeof t.updatedAt === "number"
    && typeof t.turns === "number" && typeof t.running === "boolean";
}

/** Chat list summaries are encrypted at rest in this browser's IndexedDB. */
export async function readCachedChats(deviceId: string): Promise<ThreadSummary[] | null> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const record = await requestResult(db.transaction(CHATS, "readonly").objectStore(CHATS).get(deviceId)) as ChatRecord | undefined;
    if (!record) return null;
    const key = await cacheKey(db);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(record.iv) }, key, record.cipher);
    const value: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    return Array.isArray(value) ? value.filter(isThreadSummary).slice(0, 1000) : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** Replace a device's local copy after a successful live response. */
export async function writeCachedChats(deviceId: string, threads: ThreadSummary[], savedAt = Date.now()): Promise<void> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const key = await cacheKey(db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(threads.slice(0, 1000)));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    const record: ChatRecord = { deviceId, iv: iv.slice().buffer, cipher, savedAt };
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(CHATS, "readwrite");
      tx.objectStore(CHATS).put(record);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Could not save local chat list"));
      tx.onerror = () => reject(tx.error ?? new Error("Could not save local chat list"));
    });
  } catch {
    // A disabled or unavailable browser cache must not interrupt live device data.
  } finally {
    db?.close();
  }
}

/**
 * The list of a device that is switched off, as another device carries it (daemon/chatlists.ts): replaces this browser's copy when it is
 * newer, keeping what only the copy knows. Returns the list then.
 */
export async function takeCarriedChats(deviceId: string, at: number, threads: unknown): Promise<ThreadSummary[] | null> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const record = await requestResult(db.transaction(CHATS, "readonly").objectStore(CHATS).get(deviceId)) as ChatRecord | undefined;
    if (!Array.isArray(threads) || (record && record.savedAt >= at)) return null;
  } catch { return null; } finally { db?.close(); }
  const had = new Map((await readCachedChats(deviceId) ?? []).map((t) => [t.id, t]));
  const list = threads.filter(isThreadSummary).map((t) => { const { resolved: _, ...old } = had.get(t.id) ?? {} as Partial<ThreadSummary>; return { ...old, ...t }; });
  await writeCachedChats(deviceId, list, at);
  return list;
}

const done = (tx: IDBTransaction, what: string) => new Promise<void>((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error(what));
  tx.onerror = () => reject(tx.error ?? new Error(what));
});
const threadId = (deviceId: string, thread: string) => `${deviceId}:${thread}`;

function isCachedThread(value: unknown): value is CachedThread {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return isThreadSummary(v.meta) && Array.isArray(v.turns) && typeof v.rev === "number"
    && v.turns.every((t) => !!t && typeof t === "object" && typeof (t as Turn).id === "string" && typeof (t as Turn).rev === "number" && Array.isArray((t as Turn).blocks));
}

/** A whole conversation, encrypted at rest like the chat list. Shown at once when it is opened; the device then sends only what changed. */
export async function readCachedThread(deviceId: string, thread: string): Promise<CachedThread | null> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const record = await requestResult(db.transaction(THREADS, "readonly").objectStore(THREADS).get(threadId(deviceId, thread))) as ThreadRecord | undefined;
    if (!record) return null;
    const key = await cacheKey(db);
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(record.iv) }, key, record.cipher);
    const value: unknown = JSON.parse(new TextDecoder().decode(plaintext));
    return isCachedThread(value) && value.meta.id === thread ? value : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export async function writeCachedThread(deviceId: string, value: CachedThread): Promise<void> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const key = await cacheKey(db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(value)));
    const tx = db.transaction(THREADS, "readwrite");
    const store = tx.objectStore(THREADS);
    store.put({ id: threadId(deviceId, value.meta.id), iv: iv.slice().buffer, cipher, savedAt: Date.now() } satisfies ThreadRecord);
    const count = store.count();
    count.onsuccess = () => { // drop the least recently saved beyond the limit
      let extra = count.result - THREADS_KEEP;
      if (extra <= 0) return;
      store.index("savedAt").openKeyCursor().onsuccess = (e) => {
        const c = (e.target as IDBRequest<IDBCursor | null>).result;
        if (!c || extra-- <= 0) return;
        store.delete(c.primaryKey); c.continue();
      };
    };
    await done(tx, "Could not save local conversation");
  } catch {
    // A disabled or full browser cache must not interrupt live device data.
  } finally {
    db?.close();
  }
}

export async function removeCachedThread(deviceId: string, thread: string): Promise<void> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const tx = db.transaction(THREADS, "readwrite");
    tx.objectStore(THREADS).delete(threadId(deviceId, thread));
    await done(tx, "Could not remove local conversation");
  } catch { /* nothing cached */ } finally { db?.close(); }
}

/** Sign-out: every cached chat list and conversation, and the key, are deleted from this browser. */
export function clearChatCache(): Promise<void> {
  keyPromise = undefined;
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(DB_NAME);
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}

/** A device's calendar and queue as last seen, encrypted like the rest: shown while the device is offline. */
export async function readCachedSchedule<T>(deviceId: string): Promise<{ value: T; savedAt: number } | null> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const record = await requestResult(db.transaction(SCHEDULES, "readonly").objectStore(SCHEDULES).get(deviceId)) as ChatRecord | undefined;
    if (!record) return null;
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(record.iv) }, await cacheKey(db), record.cipher);
    return { value: JSON.parse(new TextDecoder().decode(plaintext)) as T, savedAt: record.savedAt };
  } catch { return null; } finally { db?.close(); }
}
export async function writeCachedSchedule(deviceId: string, value: unknown): Promise<void> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const key = await cacheKey(db), iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(value)));
    const tx = db.transaction(SCHEDULES, "readwrite");
    tx.objectStore(SCHEDULES).put({ deviceId, iv: iv.slice().buffer, cipher, savedAt: Date.now() } satisfies ChatRecord);
    await done(tx, "Could not save the local calendar");
  } catch { /* the live view still works */ } finally { db?.close(); }
}
