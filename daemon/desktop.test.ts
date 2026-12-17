import { expect, test } from "bun:test";
import { MediaStreamTrack, RTCPeerConnection } from "werift";
import { validDesktopSdp } from "../shared/protocol.ts";
import { VIDEO_CODECS } from "./desktop.ts";

// A Chrome-style recvonly offer, narrowed to H.264 by the web client's setCodecPreferences.
const offer = [
  "v=0", "o=- 4611731400430051336 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "a=msid-semantic: WMS",
  "m=video 9 UDP/TLS/RTP/SAVPF 102 103", "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuvwx", "a=ice-options:trickle",
  "a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
  "a=setup:actpass", "a=mid:0", "a=recvonly", "a=rtcp-mux", "a=rtcp-rsize",
  "a=rtpmap:102 H264/90000", "a=rtcp-fb:102 nack", "a=rtcp-fb:102 nack pli",
  "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
  "a=rtpmap:103 rtx/90000", "a=fmtp:103 apt=102", "",
].join("\r\n");

test("daemon answers a browser H.264 offer with an accepted sendonly H.264 track", async () => {
  expect(validDesktopSdp(offer)).toBe(true);
  const pc = new RTCPeerConnection({ iceServers: [], codecs: VIDEO_CODECS });
  try {
    await pc.setRemoteDescription({ type: "offer", sdp: offer });
    pc.addTrack(new MediaStreamTrack({ kind: "video" }));
    await pc.setLocalDescription(await pc.createAnswer());
    const sdp = pc.localDescription!.sdp;
    expect(sdp).toMatch(/^m=video [1-9]\d* UDP\/TLS\/RTP\/SAVPF 102\r?$/m);
    expect(sdp).toMatch(/^a=sendonly\r?$/m);
    expect(validDesktopSdp(sdp)).toBe(true);
  } finally {
    await pc.close();
  }
});
