import { expect, test } from "bun:test";
import { MediaStreamTrack, RTCPeerConnection } from "werift";
import { parseDesktopInput, validDesktopSdp } from "../shared/protocol.ts";
import { VIDEO_CODECS } from "./desktop.ts";

// A Chrome-style recvonly offer, narrowed to H.264 by the web client's setCodecPreferences.
const offer = [
  "v=0", "o=- 4611731400430051336 2 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1", "a=msid-semantic: WMS",
  "m=video 9 UDP/TLS/RTP/SAVPF 102 103", "c=IN IP4 0.0.0.0", "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuvwx", "a=ice-options:trickle",
  "a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
  "a=setup:actpass", "a=mid:0", "a=recvonly", "a=rtcp-mux", "a=rtcp-rsize",
  "a=rtpmap:102 H264/90000", "a=rtcp-fb:102 nack", "a=rtcp-fb:102 nack pli",
  "a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42001f",
  "a=rtpmap:103 rtx/90000", "a=fmtp:103 apt=102",
  // the input data channel the dashboard always adds
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd", "a=ice-pwd:abcdefghijklmnopqrstuvwx", "a=ice-options:trickle",
  "a=fingerprint:sha-256 AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99",
  "a=setup:actpass", "a=mid:1", "a=sctp-port:5000", "a=max-message-size:262144", "",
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
    expect(sdp).toMatch(/^m=application [1-9]\d* UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m);
    expect(validDesktopSdp(sdp)).toBe(true);
  } finally {
    await pc.close();
  }
});

test("desktop SDP allows one input data channel but nothing else", () => {
  expect(validDesktopSdp(offer.replace(/m=application[\s\S]*$/, ""))).toBe(true);
  expect(validDesktopSdp(offer.replace("m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "m=audio 9 UDP/TLS/RTP/SAVPF 111"))).toBe(false);
  expect(validDesktopSdp(offer + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n")).toBe(false);
});

test("remote input is strictly validated", () => {
  expect(parseDesktopInput('{"t":"move","x":0.5,"y":1}')).toEqual({ t: "move", x: 0.5, y: 1 });
  expect(parseDesktopInput('{"t":"move","x":1.5,"y":0}')).toBeNull();
  expect(parseDesktopInput('{"t":"button","b":2,"down":true}')).toEqual({ t: "button", b: 2, down: true });
  expect(parseDesktopInput('{"t":"button","b":3,"down":true}')).toBeNull();
  expect(parseDesktopInput('{"t":"wheel","dx":0,"dy":99999}')).toEqual({ t: "wheel", dx: 0, dy: 2400 });
  expect(parseDesktopInput('{"t":"key","code":"KeyA","down":false}')).toEqual({ t: "key", code: "KeyA", down: false });
  expect(parseDesktopInput('{"t":"key","code":"a b; rm","down":true}')).toBeNull();
  expect(parseDesktopInput('{"t":"text","text":"hi\\u0000\\nthere"}')).toEqual({ t: "text", text: "hi\nthere" });
  expect(parseDesktopInput(JSON.stringify({ t: "text", text: "x".repeat(300) }))).toBeNull();
  expect(parseDesktopInput("not json")).toBeNull();
});
