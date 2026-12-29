import type * as Real from "../rtcrpc.ts";

/** Stands in for web/rtcrpc.ts in the sample: the top bar shows its devices as reached directly, and no connection is ever opened. */
export type { RtcInfo } from "../rtcrpc.ts";
export const onRtcChange: typeof Real.onRtcChange = () => () => {};
export const openDevices: typeof Real.openDevices = () => [];
export const relayedDevices: typeof Real.relayedDevices = () => [];
export const rtcInfo: typeof Real.rtcInfo = () => ({ state: "open", route: "direct", rtt: 12 });
export const rtcSpeed: typeof Real.rtcSpeed = () => undefined;
export const rtcSpeedTest: typeof Real.rtcSpeedTest = async () => ({ at: Date.now(), error: "This is a sample" });
export const forgetIce: typeof Real.forgetIce = () => {};
