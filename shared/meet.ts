/**
 * How a browser and a device, or two devices, meet before they have a channel of their own. Each way there (another of the owner's
 * devices, a relay, the Doroko server) only carries one sealed setup message and its answer; whoever asks does not care which one did.
 * None of them is trusted: the handshake inside proves both ends, the same for every way, so a bad way can only fail to deliver.
 */
export type Via = { by: "device"; id: string } | { by: "relay"; url: string } | { by: "server" };
export type Met<T> = { value: T; via: Via };
/** One way to carry this message there and bring its answer back. */
export type Way<T> = () => Promise<Met<T>>;

/**
 * The first answer any way brings. The next one starts when the last is slow (`hedgeMs`) or fails, and the earlier ones keep running.
 * `final`: an error that is the other end's own answer, which another way would only bring again.
 */
export function firstWay<T>(ways: Way<T>[], o: { hedgeMs?: number; final?: (e: unknown) => boolean } = {}): Promise<Met<T>> {
  return new Promise((resolve, reject) => {
    let next = 0, running = 0, settled = false, hedge: ReturnType<typeof setTimeout> | undefined;
    const end = (f: () => void) => { settled = true; clearTimeout(hedge); f(); };
    const start = () => {
      clearTimeout(hedge);
      const way = ways[next++];
      if (!way || settled) return;
      running++;
      if (next < ways.length) hedge = setTimeout(start, o.hedgeMs ?? 2500);
      Promise.resolve().then(way).then((r) => { if (!settled) end(() => resolve(r)); }, (e) => {
        running--;
        if (settled) return;
        if (o.final?.(e) || (next >= ways.length && !running)) end(() => reject(e));
        else if (next < ways.length) start();
      });
    };
    if (ways.length) start(); else reject(new Error("There is no way to reach that device right now."));
  });
}

// ---------------- the owner's choice (Account → Relay), a setting the devices share ----------------
/** `relays`: relays first, then the server. `server`: the other way round. `off`: no relay is ever contacted. */
export type MeetMode = "relays" | "server" | "off";
/**
 * `secret`: 32 random bytes only the owner's devices and trusted browsers have; labels and keys on the relays come from it
 * (shared/meeting.ts). `seq`: the list of removed keys it was made under: once that grows, a device makes a new one.
 */
export type MeetSettings = { mode: MeetMode; relays: string[]; secret: string; seq: number };
export type RelayState = { url: string; state: "idle" | "connecting" | "open" | "failing"; ms?: number; error?: string };
/** What a trusted browser is given, with how the relays look from the device that answers. */
export type MeetView = { settings: MeetSettings | null; relays: RelayState[]; /** 32 random-looking bytes only this device and the browser that asks have, for finding it after the secret changed (daemon/catchup.ts). */ catchup?: string };

/** Public Nostr relays that take short-lived messages from anyone. Independent of each other, and of Doroko. */
export const PUBLIC_RELAYS = ["wss://relay.primal.net", "wss://nos.lol", "wss://nostr.mom", "wss://offchain.pub"];
export const MAX_MEET_RELAYS = 6;

/** The address of a relay in one form, or null. Unencrypted only on this very machine. */
export function relayUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 200 || /[\s\x00-\x1f\x7f]/.test(v.trim())) return null;
  try {
    const u = new URL(v.trim()), local = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (!(u.protocol === "wss:" || (u.protocol === "ws:" && local)) || !u.hostname || u.username || u.password || u.hash || u.search) return null;
    return u.href.replace(/\/+$/, "");
  } catch { return null; }
}
export const relayName = (url: string) => url.replace(/^wss?:\/\//, "");
/** A list as typed or received: valid addresses, each once. Null when one is not valid, or there are too many. */
export function relayList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_MEET_RELAYS) return null;
  const list = v.map(relayUrl);
  return list.every((u) => u !== null) ? [...new Set(list as string[])] : null;
}
export const isMeetMode = (v: unknown): v is MeetMode => v === "relays" || v === "server" || v === "off";
export function parseMeet(v: unknown): MeetSettings | null {
  const m = v as Partial<MeetSettings> | null, relays = m && typeof m === "object" ? relayList(m.relays) : null;
  return m && relays && isMeetMode(m.mode) && typeof m.secret === "string" && /^[0-9a-f]{64}$/.test(m.secret) && Number.isSafeInteger(m.seq) && m.seq! >= -1
    ? { mode: m.mode, relays, secret: m.secret, seq: m.seq! } : null;
}
/** Whether relays are in use at all. */
export const meets = (m: MeetSettings | null | undefined): m is MeetSettings => !!m && m.mode !== "off" && m.relays.length > 0;
/** The ways in the order the owner chose. `device`: through devices that are connected already, always the nearest. `behind`: relays again, for when this side missed a change. */
export function ordered<T>(mode: MeetMode, w: { device?: Way<T>[]; relay?: Way<T>; server?: Way<T> | undefined; behind?: Way<T> | undefined }): Way<T>[] {
  const relay = mode === "off" || !w.relay ? [] : [w.relay], server = w.server ? [w.server] : [];
  return [...(w.device ?? []), ...(mode === "server" ? [...server, ...relay] : [...relay, ...server]), ...(mode === "off" || !w.behind ? [] : [w.behind])];
}
export const viaName = (v: Via, device: (id: string) => string) => v.by === "server" ? "the server" : v.by === "relay" ? relayName(v.url) : device(v.id);
