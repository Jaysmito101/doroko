import { nostrBoard } from "../shared/board.ts";
import { firstWay, meets, ordered, relayName, type MeetSettings, type MeetView, type Met, type Via } from "../shared/meet.ts";
import { Meeting } from "../shared/meeting.ts";
import type { Logger } from "./log.ts";
import { codec } from "./codec.ts";

/**
 * This device on the relays its owner chose (Account → Relay): it answers there to the setup of a channel, exactly like it answers the
 * server, and asks other devices the same way. With relays off nothing here ever connects anywhere.
 */
let settings: MeetSettings | null = null, on: { key: string; meeting: Meeting } | undefined, staleSince = 0;
const via = new Map<string, Via>();

/** Follow the settings: start, stop, or change over to other relays or a new secret. */
export function follow(next: MeetSettings | null, self: string, logger: Logger) {
  settings = next;
  const key = meets(next) ? JSON.stringify([next.relays, next.secret, self]) : "";
  if (key === (on?.key ?? "")) return;
  on?.meeting.close();
  on = undefined;
  if (!meets(next)) return;
  const answer = async (method: string, params: unknown) => (await import("./rpc.ts")).handleRpc(logger, method, params);
  on = { key, meeting: new Meeting({ secret: next.secret, boards: next.relays.map((url) => nostrBoard(url)), codec, self, answer }) };
  logger.info(`your devices and browsers can find this device through ${next.relays.map(relayName).join(", ")}`);
}
export const nudge = () => on?.meeting.nudge();
export function stop() { on?.meeting.close(); on = undefined; settings = null; }
/** Whether other devices can be looked for without the server. */
export const usable = () => !!on?.meeting.usable;
export const view = (): MeetView => ({ settings, relays: on?.meeting.status() ?? [] });

/**
 * A browser or device was removed: it still knows the secret, so there must be a new one. Every device notices at about the same time;
 * they take turns (`rank` among the owner's devices), so that normally only the first one makes it.
 */
export function due(seq: number, rank: number, now = Date.now()): boolean {
  if (!settings || settings.seq >= seq) { staleSince = 0; return false; }
  staleSince ||= now;
  return now - staleSince >= rank * 15_000;
}

/** One setup message to another device and its answer, by the relays and the server in the order the owner chose. */
export async function toDevice<T>(to: string, method: "peer.open" | "peer.rpc", params: unknown, server: () => Promise<T>, ms: number): Promise<T> {
  const m = on?.meeting;
  const r: Met<T> = await firstWay(ordered<T>(settings?.mode ?? "off", {
    ...(m ? { relay: () => m.ask<T>(to, method, params, ms) } : {}),
    server: async () => ({ value: await server(), via: { by: "server" } }),
  }));
  via.set(to, r.via);
  return r.value;
}
/** What the last answer from that device came through, as the network map names it. */
export const through = (to: string) => { const v = via.get(to); return v?.by === "relay" ? relayName(v.url) : "Server"; };
