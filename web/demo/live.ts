import { useEffect } from "preact/hooks";
import type * as Real from "../live.ts";
import { answer, devices, onNews } from "./sample.ts";

/** Stands in for web/live.ts in the sample (scripts/build-web.ts puts it there): what would go to a server or a device is answered here. */
export type LiveEvent = Real.LiveEvent;
export class ServerAway extends Error {}
const listeners = new Set<(e: LiveEvent) => void>();
onNews((dev, ws) => listeners.forEach((f) => f({ t: "changed", dev, ws, ev: "chat" })));

const later = <T>(v: T) => new Promise<T>((done) => setTimeout(() => done(structuredClone(v)), 20));
export const dashboardRpc: typeof Real.dashboardRpc = async (dev, method, params = {}) => later(answer(dev, method, params) as any);
export const dashboardApi: typeof Real.dashboardApi = async (path) => later(path.startsWith("/api/devices") ? { ok: true, status: 200, data: { latest: "", protocol: 0, devices } as any } : { ok: false, status: 404, data: {} as any });
export const devicePairRpc: typeof Real.devicePairRpc = async () => { throw new Error("not in the sample"); };

export const liveActive: typeof Real.liveActive = () => true;
export const deviceOnline: typeof Real.deviceOnline = () => true;
export const noteDevices: typeof Real.noteDevices = () => {};
export const devicesChanged: typeof Real.devicesChanged = () => {};
export const useLiveConnection: typeof Real.useLiveConnection = () => ({ connected: true, everConnected: true, away: false });
export const useWatch: typeof Real.useWatch = () => {};
export const useLiveEvents: typeof Real.useLiveEvents = (fn, deps = []) => useEffect(() => { listeners.add(fn); return () => { listeners.delete(fn); }; }, deps);
