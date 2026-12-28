import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { validDataChannelSdp } from "../shared/protocol.ts";
import { VIDEO_STUN } from "../shared/video.ts";

export const SHELL_CHANNEL = "doroko-shell";
const ICE_WAIT_MS = 8_000;

export function iceServers() {
  return process.env.DOROKO_P2P_NO_STUN === "1" ? [] : [{ urls: VIDEO_STUN }];
}

export function setLocalAndGather(pc: RTCPeerConnection, desc: RTCSessionDescriptionInit | { type: "answer"; sdp: string }, gather = iceServers().length > 0, turn = false) {
  if (!gather) return pc.setLocalDescription(desc as any);
  return new Promise<void>((resolve, reject) => {
    let early: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let stateSub: { unSubscribe: () => void } | undefined;
    let candSub: { unSubscribe: () => void } | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(early);
      stateSub?.unSubscribe();
      candSub?.unSubscribe();
      resolve();
    };
    const timer = setTimeout(finish, ICE_WAIT_MS);
    stateSub = pc.iceGatheringStateChange.subscribe((state) => { if (state === "complete") finish(); });
    candSub = pc.onIceCandidate.subscribe((candidate) => {
      if (!candidate?.candidate) return;
      // the relay's address comes last, and is the only one that works between strict networks: with a relay set up, wait for it a little
      if (/ typ relay /.test(candidate.candidate) || (!turn && / typ srflx /.test(candidate.candidate))) {
        clearTimeout(early);
        early = setTimeout(finish, 250);
      } else early ??= setTimeout(finish, turn ? 3000 : 1500);
    });
    void pc.setLocalDescription(desc as any).then(() => {
      if (pc.iceGatheringState === "complete") finish();
    }, (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(early);
      stateSub?.unSubscribe();
      candSub?.unSubscribe();
      reject(error);
    });
  });
}

/** One authenticated, reliable WebRTC DataChannel for an interactive shell. */
export class ShellRtcConnection {
  readonly pc = new RTCPeerConnection({ iceServers: iceServers() });
  private channel?: RTCDataChannel;
  private closed = false;
  private opened = false;

  constructor(private callbacks: {
    onOpen: () => void;
    onMessage: (raw: unknown) => void;
    onClose: () => void;
    onFailure: () => void;
  }) {
    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      if (this.pc.connectionState === "failed") callbacks.onFailure();
      else if (this.pc.connectionState === "closed") callbacks.onClose();
    };
    this.pc.onDataChannel.subscribe((channel) => this.attach(channel));
  }

  private attach(channel: RTCDataChannel) {
    if (this.closed || channel.label !== SHELL_CHANNEL || this.channel) {
      try { channel.close(); } catch {}
      return;
    }
    this.channel = channel;
    channel.stateChange.subscribe((state) => {
      if (this.closed) return;
      if (state === "open" && !this.opened) {
        this.opened = true;
        this.callbacks.onOpen();
      } else if (state === "closed") this.callbacks.onClose();
    });
    channel.onMessage.subscribe((raw) => {
      if (!this.closed) this.callbacks.onMessage(raw);
    });
    if (channel.readyState === "open" && !this.opened) {
      this.opened = true;
      this.callbacks.onOpen();
    }
  }

  async answer(offerSdp: string) {
    if (this.closed) throw new Error("shell WebRTC connection is closed");
    if (!validDataChannelSdp(offerSdp)) throw new Error("invalid secure shell WebRTC offer");
    await this.pc.setRemoteDescription({ type: "offer", sdp: offerSdp });
    const answer = await this.pc.createAnswer();
    await setLocalAndGather(this.pc, answer);
    const sdp = this.pc.localDescription?.sdp;
    if (!validDataChannelSdp(sdp)) throw new Error("daemon could not create a secure shell WebRTC answer");
    return sdp;
  }

  get isOpen() { return !this.closed && this.channel?.readyState === "open"; }

  send(raw: string) {
    if (!this.isOpen) return false;
    this.channel!.send(raw);
    return true;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.channel?.close(); } catch {}
    try { this.pc.close(); } catch {}
  }
}
