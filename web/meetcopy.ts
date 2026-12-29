import { nostrBoard } from "../shared/board.ts";
import { meets, parseMeet, type MeetSettings } from "../shared/meet.ts";
import { askBehind, Meeting, type Behind } from "../shared/meeting.ts";
import { readCachedSchedule, writeCachedSchedule } from "./chats-cache.ts";
import { streamCodec } from "./codec.ts";

/**
 * This browser's copy of how the owner's devices are found (web/meet.ts keeps it fresh): it needs that before it reaches any of them.
 * Encrypted at rest like its other copies, and gone when it signs out.
 */
const COPY = "@meet";
let settings: MeetSettings | null | undefined, on: { key: string; meeting: Meeting } | undefined, forgets = 0;

export async function meetSettings(): Promise<MeetSettings | null> {
  if (settings !== undefined) return settings;
  const at = forgets, saved = parseMeet((await readCachedSchedule<unknown>(COPY).catch(() => null))?.value);
  return at === forgets && settings === undefined ? settings = saved : settings ?? null;
}
export async function saveMeet(v: unknown) {
  const next = parseMeet(v), at = forgets;
  if (JSON.stringify(next) === JSON.stringify(await meetSettings()) || at !== forgets) return;
  settings = next;
  await meeting(); // leaves relays that are not to be used any more at once
  await writeCachedSchedule(COPY, next);
}
/** The relays, ready to ask a device something; undefined while they are not in use. Nothing connects before something is asked. */
export async function meeting(): Promise<Meeting | undefined> {
  const s = await meetSettings(), key = meets(s) ? JSON.stringify([s.relays, s.secret]) : "";
  if (key !== (on?.key ?? "")) {
    on?.meeting.close();
    on = meets(s) ? { key, meeting: new Meeting({ secret: s.secret, boards: s.relays.map((url) => nostrBoard(url)), codec: streamCodec }) } : undefined;
  }
  return on?.meeting;
}
/** For each device: what it gave this browser to find it with after a change this browser missed. Only what a device says about itself is kept here. */
const KEYS = "@meet-behind";
let keys: Promise<Record<string, Behind>> | undefined;
const behindKeys = () => keys ??= readCachedSchedule<Record<string, Behind>>(KEYS).then((r) => r?.value ?? {}, () => ({})) as Promise<Record<string, Behind>>;
export async function saveBehind(dev: string, key: unknown, relays: string[]) {
  const all = await behindKeys(), at = forgets, had = all[dev];
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key) || !relays.length || (had?.secret === key && had.relays.join() === relays.join())) return;
  all[dev] = { secret: key, relays };
  if (at === forgets) await writeCachedSchedule(KEYS, all);
}
/** The last way to a device, when it does not answer the usual one: this browser may have been closed while the secret changed. */
export async function behindWay<T>(dev: string, method: string, params: unknown, ms: number) {
  const now = await meeting(), using = (await meetSettings())?.relays ?? [], b = (await behindKeys())[dev];
  return now && b ? () => askBehind<T>(now, using, b, streamCodec, dev, method, params, ms) : undefined;
}
function forget() { forgets++; settings = undefined; keys = undefined; on?.meeting.close(); on = undefined; }
if (typeof addEventListener === "function") {
  addEventListener("doroko:unauth", forget);
  addEventListener("online", () => on?.meeting.nudge());
}
