// Wire protocol shared by server and daemon. All inbound messages are validated.
export const HEARTBEAT_MS = 15_000;
export const MAX_WS_BYTES = 16 * 1024;

export type DeviceHello = { t: "hello"; version: string; hostname: string; os: string; arch: string };
export type DeviceBeat = { t: "beat" };
export type DeviceMsg = DeviceHello | DeviceBeat;

const short = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

export function parseDeviceMsg(raw: unknown): DeviceMsg | null {
  if (typeof raw !== "string" || raw.length > MAX_WS_BYTES) return null;
  let m: any;
  try { m = JSON.parse(raw); } catch { return null; }
  if (!m || typeof m !== "object") return null;
  if (m.t === "beat") return { t: "beat" };
  if (m.t === "hello" && short(m.version, 32) && short(m.hostname, 128) && short(m.os, 32) && short(m.arch, 32))
    return { t: "hello", version: m.version, hostname: m.hostname, os: m.os, arch: m.arch };
  return null;
}

export const validName = (v: unknown): v is string => short(v, 64);
export const validOs = (v: unknown): v is string => short(v, 32);
