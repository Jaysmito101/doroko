import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { validDataChannelSdp } from "../shared/protocol.ts";
import { Reassembler, toFrames, type RtcIceServer } from "../shared/rtcrpc.ts";
import { iceServers, setLocalAndGather } from "./shellrtc.ts";

/**
 * The wire under a channel between two of the owner's devices (daemon/peer.ts): a WebRTC DataChannel, direct when the networks allow it and
 * through a standard TURN server otherwise. Nothing on it is trusted: every request, reply and stream frame is sealed with the channel's own
 * post-quantum keys (from the signed, account-checked handshake), and the DTLS fingerprints were exchanged inside that sealed channel, so a
 * relay in between sees only ciphertext. The Doroko server carries the setup and nothing after it.
 */
export const PEER_CHANNEL = "doroko-peer";
const CONNECT_MS = 20_000;

export type Wire = {
  send(msg: unknown): void;
  close(): void;
  readonly transport?: string;
  readonly open: boolean;
  onMessage(fn: (msg: unknown) => void): void;
  onClose(fn: () => void): void;
};
export type PeerTransport = {
  /** This device's TURN servers (short-lived credentials from the server; none when it has no TURN configured). */
  ice(): Promise<RtcIceServer[]>;
  /** The side that opens the channel: an offer now, the wire once the answer is in. */
  offer(ice: RtcIceServer[]): Promise<{ sdp: string; cancel(): void; finish(answer: string): Promise<Wire> }>;
  /** The other side: its answer, and the wire when the channel opens. */
  answer(sdp: string, ice: RtcIceServer[]): Promise<{ sdp: string; wire: Promise<Wire> }>;
};

function wrap(pc: RTCPeerConnection, ch: RTCDataChannel): Wire {
  const asm = new Reassembler();
  const onMsg: ((m: unknown) => void)[] = [], onEnd: (() => void)[] = [];
  let frame = 0, closed = false;
  const end = () => { if (closed) return; closed = true; try { ch.close(); } catch {} try { pc.close(); } catch {} for (const f of onEnd) try { f(); } catch {} };
  ch.stateChange.subscribe((s) => { if (s === "closed") end(); });
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" || pc.connectionState === "closed") end(); };
  ch.onMessage.subscribe((raw) => {
    if (closed) return;
    const whole = asm.add(typeof raw === "string" ? raw : Buffer.from(raw as Uint8Array).toString("utf8"));
    if (whole === "bad") return end();
    if (whole === null) return;
    let m: unknown;
    try { m = JSON.parse(whole); } catch { return end(); }
    for (const f of onMsg) try { f(m); } catch {}
  });
  return {
    send(msg) { if (closed || ch.readyState !== "open") throw new Error("the channel to the other device closed"); for (const f of toFrames(JSON.stringify(msg), frame++)) ch.send(f); },
    close: end,
    get transport() {
      const pair = pc.iceTransports[0]?.connection.nominated;
      if (!pair) return "WebRTC";
      const { localCandidate: local, remoteCandidate: remote } = pair;
      if (local.type === "relay" || remote.type === "relay") return "TURN relay";
      const privateHost = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|f[cd][\da-f]{2}:|fe80:)/i;
      return privateHost.test(local.host) && privateHost.test(remote.host) ? "LAN / private" : "Direct WebRTC";
    },
    get open() { return !closed && ch.readyState === "open"; },
    onMessage(fn) { onMsg.push(fn); },
    onClose(fn) { if (closed) fn(); else onEnd.push(fn); },
  };
}

const servers = (ice: RtcIceServer[]) => [...iceServers(), ...ice.filter((s) => s.urls.startsWith("turn"))];
function opened(pc: RTCPeerConnection, ch: RTCDataChannel): Promise<Wire> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { try { pc.close(); } catch {} reject(new Error("could not reach the other device directly or through a relay (both networks may block it: a TURN server can be configured on the Doroko server)")); }, CONNECT_MS);
    const done = () => { clearTimeout(t); resolve(wrap(pc, ch)); };
    if (ch.readyState === "open") return done();
    ch.stateChange.subscribe((s) => { if (s === "open") done(); else if (s === "closed") { clearTimeout(t); reject(new Error("the channel to the other device closed while opening")); } });
  });
}

export function webrtcTransport(ice: () => Promise<RtcIceServer[]>): PeerTransport {
  return {
    ice,
    async offer(turn) {
      const list = servers(turn);
      const pc = new RTCPeerConnection({ iceServers: list as any });
      const ch = pc.createDataChannel(PEER_CHANNEL, { ordered: true });
      await setLocalAndGather(pc, await pc.createOffer(), list.length > 0);
      const sdp = pc.localDescription?.sdp;
      if (!validDataChannelSdp(sdp)) { pc.close(); throw new Error("could not make a channel offer"); }
      return {
        sdp,
        cancel() { void pc.close(); },
        async finish(answer) {
          if (!validDataChannelSdp(answer)) { pc.close(); throw new Error("the other device sent an invalid channel answer"); }
          await pc.setRemoteDescription({ type: "answer", sdp: answer });
          return opened(pc, ch);
        },
      };
    },
    async answer(offer, turn) {
      if (!validDataChannelSdp(offer)) throw new Error("invalid channel offer");
      const list = servers(turn);
      const pc = new RTCPeerConnection({ iceServers: list as any });
      const wire = new Promise<Wire>((resolve, reject) => {
        const t = setTimeout(() => { try { pc.close(); } catch {} reject(new Error("the channel did not open")); }, CONNECT_MS + 5_000);
        pc.onDataChannel.subscribe((ch) => {
          if (ch.label !== PEER_CHANNEL) { try { ch.close(); } catch {} return; }
          clearTimeout(t);
          opened(pc, ch).then(resolve, reject);
        });
      });
      wire.catch(() => {});
      await pc.setRemoteDescription({ type: "offer", sdp: offer });
      await setLocalAndGather(pc, await pc.createAnswer(), list.length > 0);
      const sdp = pc.localDescription?.sdp;
      if (!validDataChannelSdp(sdp)) { pc.close(); throw new Error("could not make a channel answer"); }
      return { sdp, wire };
    },
  };
}
