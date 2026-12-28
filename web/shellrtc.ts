import { VIDEO_STUN } from "../shared/video.ts";
import { validDataChannelSdp } from "../shared/protocol.ts";

export const SHELL_CHANNEL = "doroko-shell";

export function createShellPeer() {
  if (typeof RTCPeerConnection === "undefined") throw new Error("This browser does not support WebRTC.");
  const pc = new RTCPeerConnection({ iceServers: [{ urls: VIDEO_STUN }] });
  try {
    const channel = pc.createDataChannel(SHELL_CHANNEL, { ordered: true });
    channel.binaryType = "arraybuffer";
    return { pc, channel };
  } catch (error) {
    pc.close();
    throw error;
  }
}

function waitForIce(pc: RTCPeerConnection, turn: boolean) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let early: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === "complete") finish(); };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) return;
      // the relay's address comes last, and is the only one that works between strict networks: with a relay set up, wait for it a little
      if (/ typ relay /.test(event.candidate.candidate) || (!turn && / typ srflx /.test(event.candidate.candidate))) {
        clearTimeout(early);
        early = setTimeout(finish, 250);
      } else early ??= setTimeout(finish, turn ? 3500 : 2500);
    };
    const timer = setTimeout(() => {
      clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      reject(new Error("WebRTC network setup timed out. Check that STUN traffic is allowed, then retry."));
    }, 20_000);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

export async function makeShellOffer(pc: RTCPeerConnection, turn = false) {
  await pc.setLocalDescription(await pc.createOffer());
  await waitForIce(pc, turn);
  const sdp = pc.localDescription?.sdp;
  if (!validDataChannelSdp(sdp)) throw new Error("The WebRTC offer did not contain a secure shell DataChannel.");
  return sdp;
}
