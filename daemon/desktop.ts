import { createHash } from "node:crypto";
import screenshot from "screenshot-desktop";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import type { Logger } from "./log.ts";
import { remoteDesktopPolicy } from "./policy.ts";
import { validDesktopSdp, type DesktopDeviceMsg, type DesktopServerMsg } from "../shared/protocol.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const CHANNEL = "doroko-screen-v1";
const FRAME_CHUNK = 900; // Keep well below the SCTP MTU, including the frame header.
const MAX_FRAME = 2 * 1024 * 1024;
const MAX_CHANNEL_BUFFER = 512 * 1024;
const SESSION_LIMIT_MS = 15 * 60_000;
const FRAME_INTERVAL_MS = 900;

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type CaptureTarget = { id: string; sourceId?: string | number };
type DesktopRun = {
  session: string;
  target: CaptureTarget;
  logger: Logger;
  send: (message: DesktopDeviceMsg) => void;
  pc: RTCPeerConnection;
  channel?: RTCDataChannel;
  timeout: ReturnType<typeof setTimeout>;
  policyTimer: ReturnType<typeof setInterval>;
  streaming: boolean;
  stopped: boolean;
  sequence: number;
  lastHash: string;
};

let current: DesktopRun | null = null;
const opening = new Set<string>();
const cancelled = new Set<string>();

async function discover() {
  const displays = await screenshot.listDisplays();
  if (!displays.length) return [{ id: "default", name: "Default display", primary: true, target: { id: "default" } as CaptureTarget }];
  return displays.slice(0, 32).map((display, index) => {
    const id = String(display.id).slice(0, 128);
    const name = String(display.name || `Display ${index + 1}`).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100);
    const details = display as typeof display & { primary?: boolean; width?: number; height?: number };
    return {
      id,
      name,
      primary: details.primary === true,
      width: Number.isFinite(details.width) ? details.width : undefined,
      height: Number.isFinite(details.height) ? details.height : undefined,
      target: { id, sourceId: display.id } as CaptureTarget,
    };
  });
}

export async function listMonitors(): Promise<Monitor[]> {
  if (!remoteDesktopPolicy().enabled) throw new Error("Remote desktop is disabled on this device. Enable it locally with `doroko desktop on`.");
  const discovered = await discover();
  return discovered.map(({ target: _target, ...monitor }) => monitor);
}

function sendError(send: DesktopRun["send"] | ((message: DesktopDeviceMsg) => void), session: string, message: string) {
  send({ t: "desktop", session, event: "error", message: message.replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 500) });
}

function stop(run: DesktopRun) {
  if (run.stopped) return;
  run.stopped = true;
  clearTimeout(run.timeout);
  clearInterval(run.policyTimer);
  if (current === run) current = null;
  try { run.channel?.close(); } catch {}
  void run.pc.close().catch(() => {});
}

function fail(run: DesktopRun, message: string) {
  if (run.stopped) return;
  sendError(run.send, run.session, message);
  run.logger.warn(`remote desktop session ${run.session} ended: ${message.slice(0, 180)}`);
  stop(run);
}

function frameBytes(sequence: number, image: Uint8Array): Uint8Array[] {
  const count = Math.ceil(image.byteLength / FRAME_CHUNK);
  const packets: Uint8Array[] = [];
  for (let index = 0; index < count; index++) {
    const start = index * FRAME_CHUNK;
    const payload = image.subarray(start, Math.min(image.byteLength, start + FRAME_CHUNK));
    const packet = new Uint8Array(16 + payload.byteLength);
    packet.set([0x44, 0x52, 0x4b, 0x31], 0); // DRK1
    const header = new DataView(packet.buffer);
    header.setUint32(4, sequence, false);
    header.setUint16(8, index, false);
    header.setUint16(10, count, false);
    header.setUint32(12, image.byteLength, false);
    packet.set(payload, 16);
    packets.push(packet);
  }
  return packets;
}

async function stream(run: DesktopRun) {
  if (run.streaming) return;
  run.streaming = true;
  while (!run.stopped && current === run && run.channel?.readyState === "open") {
    if (!remoteDesktopPolicy().enabled) {
      fail(run, "Remote desktop was disabled locally.");
      return;
    }
    const started = Date.now();
    try {
      const image = await screenshot({
        filename: "",
        format: "jpg",
        ...(run.target.sourceId === undefined ? {} : { screen: run.target.sourceId }),
      });
      if (run.stopped || current !== run || run.channel?.readyState !== "open") return;
      if (!(image instanceof Uint8Array) || image.byteLength < 4) throw new Error("The operating system returned an invalid screenshot.");
      if (image.byteLength > MAX_FRAME) throw new Error("This monitor produced a screenshot larger than the 2 MB safety limit.");
      if (run.channel.bufferedAmount <= MAX_CHANNEL_BUFFER) {
        const hash = createHash("sha256").update(image).digest("hex");
        if (hash !== run.lastHash) {
          run.lastHash = hash;
          run.sequence = (run.sequence + 1) >>> 0;
          for (const packet of frameBytes(run.sequence, image)) {
            if (run.stopped || run.channel.readyState !== "open") return;
            run.channel.send(Buffer.from(packet));
          }
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(run, `Screen capture stopped: ${message}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(100, FRAME_INTERVAL_MS - (Date.now() - started))));
  }
}

async function open(message: Extract<DesktopServerMsg, { action: "open" }>, logger: Logger, send: DesktopRun["send"]) {
  if (!remoteDesktopPolicy().enabled) return sendError(send, message.session, "Remote desktop is disabled on this device. Enable it locally with `doroko desktop on`.");
  if (current || opening.size) return sendError(send, message.session, "This device already has an active remote desktop session.");
  if (!validDesktopSdp(message.sdp) || /^m=(?:audio|video)\s/m.test(message.sdp))
    return sendError(send, message.session, "The browser offer is invalid or requests media beyond a view-only data channel.");
  opening.add(message.session);
  try {
    const displays = await discover();
    if (cancelled.has(message.session)) return;
    const display = displays.find((item) => item.id === message.monitor);
    if (!display) return sendError(send, message.session, "That monitor is no longer available. Refresh the monitor list and try again.");
    const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }], sctp: { mtu: 1100 } });
    let run: DesktopRun;
    run = {
      session: message.session,
      target: display.target,
      logger,
      send,
      pc,
      timeout: setTimeout(() => fail(run, "Remote desktop stopped after 15 minutes. Start a new session to continue."), SESSION_LIMIT_MS),
      policyTimer: setInterval(() => {
        if (!remoteDesktopPolicy().enabled) fail(run, "Remote desktop was disabled locally.");
      }, 1000),
      streaming: false,
      stopped: false,
      sequence: 0,
      lastHash: "",
    };
    current = run;

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") fail(run, "A direct connection could not be established. Check that both networks allow WebRTC traffic.");
      else if (pc.connectionState === "closed" && !run.stopped) stop(run);
    };
    pc.ondatachannel = ({ channel }) => {
      if (channel.label !== CHANNEL || run.channel) {
        channel.close();
        if (!run.channel) fail(run, "The browser requested an unexpected WebRTC channel.");
        return;
      }
      run.channel = channel;
      channel.onopen = () => {
        logger.info(`remote desktop connected (${display.name})`);
        void stream(run);
      };
      channel.onmessage = () => fail(run, "This view-only session does not accept input from the browser.");
      channel.onclose = () => { if (!run.stopped) stop(run); };
    };

    await pc.setRemoteDescription({ type: "offer", sdp: message.sdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const sdp = pc.localDescription?.sdp;
    if (!validDesktopSdp(sdp)) throw new Error("The WebRTC answer was incomplete.");
    if (!remoteDesktopPolicy().enabled) throw new Error("Remote desktop was disabled locally.");
    if (current !== run || run.stopped) return;
    send({ t: "desktop", session: run.session, event: "answer", sdp });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (current?.session === message.session) fail(current, `Could not establish the direct desktop connection: ${reason}`);
    else if (!cancelled.has(message.session)) sendError(send, message.session, `Could not establish the direct desktop connection: ${reason}`);
  } finally {
    opening.delete(message.session);
    cancelled.delete(message.session);
  }
}

export function handleMessage(logger: Logger, message: DesktopServerMsg, send: DesktopRun["send"]) {
  if (message.action === "close") {
    if (current?.session === message.session) stop(current);
    else if (opening.has(message.session)) cancelled.add(message.session);
    return;
  }
  void open(message, logger, send).catch((error) => {
    const reason = error instanceof Error ? error.message : String(error);
    sendError(send, message.session, `Could not establish the direct desktop connection: ${reason}`);
    opening.delete(message.session);
    cancelled.delete(message.session);
  });
}

export function closeAll() {
  for (const session of opening) cancelled.add(session);
  if (current) stop(current);
}
