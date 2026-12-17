import { useEffect, useRef, useState } from "preact/hooks";
import { api, rpc, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { href } from "./router.ts";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Select } from "./ui.tsx";
import type { Device } from "./devices.tsx";
import { liveActive, sendDesktop, subscribeDesktop } from "./live.ts";
import type { DashEvent } from "../shared/protocol.ts";
import { validDesktopSdp } from "../shared/protocol.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const REQUIRED_PROTOCOL = 15;

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type DesktopEvent = Extract<DashEvent, { t: "desktop" }>;
type ActiveSession = { id: string; deviceId: string; pc: RTCPeerConnection; timeout?: ReturnType<typeof setTimeout> };
type ViewState = "idle" | "preparing" | "connecting" | "connected" | "error";

function sessionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Waits for ICE candidates (the offer is sent once, no trickle). Stops early once a public (srflx) candidate is in, or
 *  2.5s after the first candidate, instead of waiting out slow interfaces and STUN retries. */
function waitForIce(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let early: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer); clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === "complete") finish(); };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (!event.candidate) return;
      if (/ typ srflx /.test(event.candidate.candidate)) { clearTimeout(early); early = setTimeout(finish, 250); }
      else early ??= setTimeout(finish, 2500);
    };
    const timer = setTimeout(() => {
      clearTimeout(early);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCandidate);
      reject(new Error("The browser could not finish WebRTC network setup. Check that STUN traffic is allowed, then retry."));
    }, 20_000);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCandidate);
  });
}

export function RemoteDesktopPage() {
  const devices = useLoad(async () => {
    const result = await api<Device[]>("/api/devices");
    if (!result.ok) throw new Error("Could not load devices");
    return result.data;
  }, [], 5000, (event) => event.t === "online");
  const [deviceId, setDeviceId] = useState("");
  const [monitorId, setMonitorId] = useState("");
  const [viewState, setViewState] = useState<ViewState>("idle");
  const [error, setError] = useState("");
  const [videoStream, setVideoStream] = useState<MediaStream | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const selectedDevice = devices.data?.find((device) => device.id === deviceId);
  const availableDevices = devices.data ?? [];
  const desktopSupported = (selectedDevice?.protocol ?? 1) >= REQUIRED_PROTOCOL;
  const monitors = useLoad<Monitor[]>(() => selectedDevice?.online && desktopSupported ? rpc(deviceId, "desktop.monitors") : Promise.resolve([]), [deviceId, selectedDevice?.online, desktopSupported]);
  const viewer = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const active = useRef<ActiveSession | null>(null);

  useEffect(() => {
    if (!deviceId && availableDevices.length) setDeviceId(availableDevices.find((device) => device.online)?.id ?? availableDevices[0]!.id);
  }, [availableDevices.map((device) => device.id).join(",")]);
  useEffect(() => { setMonitorId(""); }, [deviceId]);
  useEffect(() => {
    const choices = monitors.data ?? [];
    if (choices.length && !choices.some((monitor) => monitor.id === monitorId)) setMonitorId(choices.find((monitor) => monitor.primary)?.id ?? choices[0]!.id);
    else if (!choices.length) setMonitorId("");
  }, [monitors.data, monitorId]);

  function clearPreview() {
    if (video.current) {
      video.current.pause();
      video.current.srcObject = null;
    }
    setVideoStream(null);
  }

  function finishSession(notify: boolean, nextState: ViewState = "idle", message = "") {
    const run = active.current;
    active.current = null;
    if (run) {
      clearTimeout(run.timeout);
      if (notify) sendDesktop({ t: "desktop", dev: run.deviceId, session: run.id, action: "close" });
      void run.pc.close();
    }
    clearPreview();
    setError(message);
    setViewState(nextState);
  }

  async function receiveSignal(event: DesktopEvent) {
    const run = active.current;
    if (!run || event.session !== run.id) return;
    if (event.event === "error") {
      finishSession(false, "error", event.message);
      return;
    }
    try {
      await run.pc.setRemoteDescription({ type: "answer", sdp: event.sdp });
      if (active.current === run) setViewState("connecting");
    } catch (cause) {
      finishSession(true, "error", cause instanceof Error ? cause.message : "The device returned an invalid WebRTC answer.");
    }
  }

  useEffect(() => {
    const unsubscribe = subscribeDesktop((event) => { void receiveSignal(event); });
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === viewer.current);
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => {
      unsubscribe();
      document.removeEventListener("fullscreenchange", syncFullscreen);
      finishSession(true);
    };
  }, []);

  useEffect(() => {
    const player = video.current;
    if (!player) return;
    player.srcObject = videoStream;
    if (videoStream) void player.play().catch((cause) => setError(cause instanceof Error ? cause.message : "The browser could not play the live video."));
    return () => { if (player.srcObject === videoStream) player.srcObject = null; };
  }, [videoStream]);

  async function start() {
    if (!selectedDevice?.online || !monitorId || active.current) return;
    setError("");
    setViewState("preparing");
    clearPreview();
    if (typeof RTCPeerConnection === "undefined") {
      finishSession(false, "error", "This browser does not support WebRTC remote desktop.");
      return;
    }
    const id = sessionId();
    let pc: RTCPeerConnection;
    try { pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }] }); }
    catch (cause) {
      finishSession(false, "error", cause instanceof Error ? cause.message : "Could not create a WebRTC connection.");
      return;
    }
    let h264: RTCRtpCodec[];
    try {
      h264 = RTCRtpReceiver.getCapabilities("video")?.codecs.filter((codec) =>
        codec.mimeType.toLowerCase() === "video/h264" && /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(codec.sdpFmtpLine ?? "")) ?? [];
    }
    catch (cause) {
      void pc.close();
      finishSession(false, "error", cause instanceof Error ? cause.message : "Could not inspect this browser's H.264 support.");
      return;
    }
    if (!h264.length) {
      void pc.close();
      finishSession(false, "error", "This browser does not have an H.264 WebRTC decoder available.");
      return;
    }
    const baseline = h264.filter((codec) => /profile-level-id=42/i.test(codec.sdpFmtpLine ?? ""));
    try {
      const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
      transceiver.setCodecPreferences(baseline.length ? baseline : h264);
    } catch (cause) {
      void pc.close();
      finishSession(false, "error", cause instanceof Error ? cause.message : "Could not prepare the H.264 video receiver.");
      return;
    }
    const run: ActiveSession = { id, deviceId, pc };
    active.current = run;
    pc.ontrack = (event) => {
      if (active.current !== run || event.track.kind !== "video") return;
      try { (event.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }).jitterBufferTarget = 0; } catch {} // live view: play frames as soon as they decode
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      setVideoStream(stream);
      event.track.onended = () => { if (active.current === run) finishSession(false, "error", "The device ended its live video stream."); };
    };
    pc.onconnectionstatechange = () => {
      if (active.current !== run) return;
      if (pc.connectionState === "failed") finishSession(true, "error", "A direct connection could not be established. This network may block peer-to-peer WebRTC.");
      else if (pc.connectionState === "disconnected") setViewState("connecting");
    };
    run.timeout = setTimeout(() => {
      if (active.current === run) finishSession(true, "error", "The device did not start live video in time. Check that remote desktop is enabled and FFmpeg is available on that device, then retry.");
    }, 60_000);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc);
      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error("The browser did not provide a WebRTC video offer.");
      if (!validDesktopSdp(sdp)) throw new Error("The browser offer did not contain a valid secure H.264 video track.");
      const message = { t: "desktop", dev: deviceId, session: id, action: "open", monitor: monitorId, sdp } as const;
      let sent = false;
      for (let attempt = 0; attempt < 40 && active.current === run; attempt++) {
        if (liveActive() && sendDesktop(message)) { sent = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!sent) throw new Error("The secure dashboard signaling connection is unavailable. Reconnect and try again.");
      setViewState("connecting");
    } catch (cause) {
      if (active.current === run) finishSession(true, "error", cause instanceof Error ? cause.message : "Could not start remote desktop.");
    }
  }

  const busy = viewState === "preparing" || viewState === "connecting";
  const currentMonitor = monitors.data?.find((monitor) => monitor.id === monitorId);
  const deviceNeedsUpdate = !!selectedDevice?.online && (selectedDevice.protocol ?? 1) < REQUIRED_PROTOCOL;
  const statusText = viewState === "preparing" ? "Preparing secure connection…"
    : viewState === "connecting" ? "Connecting directly to device…"
      : viewState === "connected" ? "Live · direct WebRTC video"
        : viewState === "error" ? "Connection ended" : "Not connected";

  return <>
    <Header title="Remote desktop" sub="View a device screen over a direct WebRTC connection" />
    <div class="page page-left remote-desktop-page">
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      {!availableDevices.length && !devices.loading ? <Card><Empty icon="desktop" title="No devices available">Enroll a device to view its screen here.</Empty></Card> : <>
        <Card class="remote-desktop-controls">
          <div class="remote-desktop-control-grid">
            <Field label="Device" id="desktop-device">
              <Select id="desktop-device" value={deviceId} disabled={devices.loading || !!active.current} onChange={setDeviceId} empty="Loading devices…"
                options={availableDevices.map((device) => ({ value: device.id, label: device.name, hint: device.online ? "Online" : "Offline" }))} />
            </Field>
            <Field label="Monitor" id="desktop-monitor">
              <Select id="desktop-monitor" value={monitorId} disabled={!selectedDevice?.online || !desktopSupported || monitors.loading || !!active.current} onChange={setMonitorId}
                empty={monitors.loading ? "Detecting monitors…" : "No displays available"}
                options={(monitors.data ?? []).map((monitor) => ({ value: monitor.id, label: monitor.name + (monitor.primary ? " · Primary" : ""), hint: monitor.width && monitor.height ? `${monitor.width} × ${monitor.height}` : undefined }))} />
            </Field>
            <div class="remote-desktop-actions">
              {active.current ? <Button danger icon="stop" onClick={() => finishSession(true)}>Stop viewing</Button>
                : <Button primary icon="play" disabled={!selectedDevice?.online || !monitorId || monitors.loading || deviceNeedsUpdate || busy} onClick={() => void start()}>
                  {busy ? "Connecting…" : "View screen"}
                </Button>}
              {monitors.data?.length ? <IconButton icon="refresh" label="Refresh monitors" disabled={!selectedDevice?.online || monitors.loading || !!active.current} onClick={() => void monitors.reload()} /> : null}
            </div>
          </div>
          {selectedDevice && !selectedDevice.online && <Notice tone="warn">{selectedDevice.name} is offline. Start the Doroko daemon on that device to view its screen.</Notice>}
          {deviceNeedsUpdate && <Notice tone="warn" action={<a class="btn btn-sm" href={href(["d", selectedDevice!.id])}>Open device</a>}>Update this device daemon to enable remote desktop.</Notice>}
          {monitors.error && <ErrorBox msg={monitors.error} retry={monitors.reload} />}
          {monitors.data?.length === 0 && selectedDevice?.online && desktopSupported && !monitors.loading && !monitors.error && <Notice tone="warn">No active display was detected on this device.</Notice>}
          <div class="remote-desktop-security"><Icon name="shield" size={15} /><span>View only · enabled locally on the device · encrypted peer-to-peer video; the server only relays setup.</span></div>
        </Card>

        <section class="remote-desktop-viewer" ref={viewer} aria-label="Remote screen viewer">
          <div class="remote-desktop-viewer-head">
            <div class="remote-desktop-viewer-title"><Icon name="desktop" size={18} /><span>{currentMonitor?.name ?? "Screen preview"}</span></div>
            <div class="remote-desktop-viewer-actions">
              <span class={`remote-desktop-state ${viewState}`} role="status"><i />{statusText}</span>
              {viewState === "connected" && document.fullscreenEnabled && typeof viewer.current?.requestFullscreen === "function" && <IconButton icon={fullscreen ? "minimize" : "maximize"} label={fullscreen ? "Exit full screen" : "Enter full screen"}
                onClick={() => fullscreen ? void document.exitFullscreen().catch((cause) => setError(cause instanceof Error ? cause.message : "Could not exit full screen.")) : void viewer.current?.requestFullscreen().catch((cause) => setError(cause instanceof Error ? cause.message : "Full screen is unavailable."))} />}
            </div>
          </div>
          <div class="remote-desktop-preview">
            {videoStream ? <video ref={video} autoPlay playsInline muted controls aria-label={`Live video of ${currentMonitor?.name ?? "the selected monitor"}`}
              onPlaying={() => {
                const run = active.current;
                if (run) { clearTimeout(run.timeout); setViewState("connected"); setError(""); }
              }} />
              : <div class="remote-desktop-placeholder">
                {busy ? <><span class="remote-desktop-loader" /><strong>Connecting to {selectedDevice?.name ?? "device"}</strong><span>Screen sharing starts after the device accepts the secure connection.</span></>
                  : viewState === "error" ? <><Icon name="alert" size={25} /><strong>Screen unavailable</strong><span>Review the connection message above and retry when ready.</span></>
                    : <><Icon name="desktop" size={30} /><strong>Your screen preview will appear here</strong><span>Select a device and monitor, then choose View screen.</span></>}
              </div>}
          </div>
          {error && <div class="remote-desktop-error" role="alert"><Icon name="alert" size={17} /><span>{error}</span><button type="button" aria-label="Dismiss message" onClick={() => setError("")}><Icon name="x" size={17} /></button></div>}
          <div class="remote-desktop-foot"><span>{selectedDevice?.name ?? "No device selected"}{currentMonitor ? ` · ${currentMonitor.name}` : ""}</span><span>H.264 · direct WebRTC · not recorded</span></div>
        </section>
      </>}
    </div>
  </>;
}
