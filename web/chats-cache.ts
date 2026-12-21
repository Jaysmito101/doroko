import type { ThreadSummary } from "../shared/agentchat.ts";

const DB_NAME = "doroko-chats";
const DB_VERSION = 1;
const KEYS = "keys";
const CHATS = "chats";
const KEY_ID = "local-chat-cache";

type KeyRecord = { id: string; key: CryptoKey };
type ChatRecord = { deviceId: string; iv: ArrayBuffer; cipher: ArrayBuffer; savedAt: number };

let keyPromise: Promise<CryptoKey> | undefined;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEYS)) db.createObjectStore(KEYS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(CHATS)) db.createObjectStore(CHATS, { keyPath: "deviceId" });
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
export async function writeCachedChats(deviceId: string, threads: ThreadSummary[]): Promise<void> {
  let db: IDBDatabase | undefined;
  try {
    db = await openDb();
    const key = await cacheKey(db);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(threads.slice(0, 1000)));
    const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    const record: ChatRecord = { deviceId, iv: iv.slice().buffer, cipher, savedAt: Date.now() };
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
