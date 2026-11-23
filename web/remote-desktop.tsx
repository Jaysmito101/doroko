import { useEffect, useRef, useState } from "preact/hooks";
import { api, rpc, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { href } from "./router.ts";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice } from "./ui.tsx";
import type { Device } from "./devices.tsx";
import { liveActive, sendDesktop, subscribeDesktop } from "./live.ts";
import type { DashEvent } from "../shared/protocol.ts";
import { validDesktopSdp } from "../shared/protocol.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const CHANNEL = "doroko-screen-v1";
const CHUNK_BYTES = 900;
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type DesktopEvent = Extract<DashEvent, { t: "desktop" }>;
type FrameAssembly = { sequence: number; size: number; count: number; parts: (Uint8Array | undefined)[]; received: number; createdAt: number };
type ActiveSession = { id: string; deviceId: string; pc: RTCPeerConnection; channel: RTCDataChannel; timeout?: ReturnType<typeof setTimeout> };
type ViewState = "idle" | "preparing" | "connecting" | "connected" | "error";

function sessionId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function waitForIce(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", done);
      resolve();
    };
    const timer = setTimeout(() => {
      pc.removeEventListener("icegatheringstatechange", done);
      reject(new Error("The browser could not finish WebRTC network setup. Check that STUN traffic is allowed, then retry."));
    }, 20_000);
    pc.addEventListener("icegatheringstatechange", done);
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
  const [previewUrl, setPreviewUrl] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const selectedDevice = devices.data?.find((device) => device.id === deviceId);
  const availableDevices = devices.data ?? [];
  const desktopSupported = (selectedDevice?.protocol ?? 1) >= 14;
  const monitors = useLoad<Monitor[]>(() => selectedDevice?.online && desktopSupported ? rpc(deviceId, "desktop.monitors") : Promise.resolve([]), [deviceId, selectedDevice?.online, desktopSupported]);
  const viewer = useRef<HTMLElement>(null);
  const active = useRef<ActiveSession | null>(null);
  const frame = useRef<FrameAssembly | null>(null);
  const blobUrl = useRef("");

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
    if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
    blobUrl.current = "";
    setPreviewUrl("");
    frame.current = null;
  }

  function finishSession(notify: boolean, nextState: ViewState = "idle", message = "") {
    const run = active.current;
    active.current = null;
    if (run) {
      clearTimeout(run.timeout);
      if (notify) sendDesktop({ t: "desktop", dev: run.deviceId, session: run.id, action: "close" });
      run.channel.close();
      run.pc.close();
    }
    clearPreview();
    setError(message);
    setViewState(nextState);
  }

  function onFrame(data: unknown) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 16 || data.byteLength > CHUNK_BYTES + 16) return;
    const bytes = new Uint8Array(data);
    if (bytes[0] !== 0x44 || bytes[1] !== 0x52 || bytes[2] !== 0x4b || bytes[3] !== 0x31) return;
    const header = new DataView(data);
    const sequence = header.getUint32(4, false);
    const index = header.getUint16(8, false);
    const count = header.getUint16(10, false);
    const size = header.getUint32(12, false);
    if (!size || size > MAX_FRAME_BYTES || !count || count > 3000 || count !== Math.ceil(size / CHUNK_BYTES) || index >= count) return;
    const payload = bytes.subarray(16);
    const expectedLength = index === count - 1 ? size - index * CHUNK_BYTES : CHUNK_BYTES;
    if (payload.byteLength !== expectedLength) return;

    let current = frame.current;
    if (!current || current.sequence !== sequence || Date.now() - current.createdAt > 10_000) {
      current = { sequence, size, count, parts: new Array(count), received: 0, createdAt: Date.now() };
      frame.current = current;
    }
    if (current.size !== size || current.count !== count || current.parts[index]) return;
    current.parts[index] = payload.slice();
    current.received++;
    if (current.received !== count) return;

    const image = new Uint8Array(size);
    let offset = 0;
    for (const part of current.parts) {
      if (!part) { frame.current = null; return; }
      image.set(part, offset);
      offset += part.byteLength;
    }
    frame.current = null;
    const nextUrl = URL.createObjectURL(new Blob([image], { type: "image/jpeg" }));
    if (blobUrl.current) URL.revokeObjectURL(blobUrl.current);
    blobUrl.current = nextUrl;
    setPreviewUrl(nextUrl);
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
    const channel = pc.createDataChannel(CHANNEL, { ordered: true });
    channel.binaryType = "arraybuffer";
    const run: ActiveSession = { id, deviceId, pc, channel };
    active.current = run;
    channel.onmessage = (event) => onFrame(event.data);
    channel.onopen = () => {
      if (active.current !== run) return;
      clearTimeout(run.timeout);
      setViewState("connected");
      setError("");
    };
    channel.onclose = () => { if (active.current === run) finishSession(true, "error", "The direct screen connection closed."); };
    pc.onconnectionstatechange = () => {
      if (active.current !== run) return;
      if (pc.connectionState === "failed") finishSession(true, "error", "A direct connection could not be established. This network may block peer-to-peer WebRTC.");
      else if (pc.connectionState === "disconnected") setViewState("connecting");
    };
    run.timeout = setTimeout(() => {
      if (active.current === run) finishSession(true, "error", "The device did not establish a direct connection in time. Check that remote desktop is enabled on that device and try again.");
    }, 60_000);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIce(pc);
      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error("The browser did not provide a WebRTC offer.");
      if (!validDesktopSdp(sdp)) throw new Error("The browser offer was too large or included media beyond a view-only data channel.");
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
  const deviceNeedsUpdate = !!selectedDevice?.online && (selectedDevice.protocol ?? 1) < 14;
  const statusText = viewState === "preparing" ? "Preparing secure connection…"
    : viewState === "connecting" ? "Connecting directly to device…"
      : viewState === "connected" ? "Live · direct WebRTC connection"
        : viewState === "error" ? "Connection ended" : "Not connected";

  return <>
    <Header title="Remote desktop" sub="View a device screen over a direct WebRTC connection" />
    <div class="page page-left remote-desktop-page">
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      {!availableDevices.length && !devices.loading ? <Card><Empty icon="desktop" title="No devices available">Enroll a device to view its screen here.</Empty></Card> : <>
        <Card class="remote-desktop-controls">
          <div class="remote-desktop-control-grid">
            <Field label="Device" id="desktop-device">
              <select id="desktop-device" value={deviceId} disabled={devices.loading || !!active.current}
                onChange={(event) => setDeviceId((event.currentTarget as HTMLSelectElement).value)}>
                {availableDevices.map((device) => <option value={device.id} key={device.id}>{device.name} · {device.online ? "Online" : "Offline"}</option>)}
              </select>
            </Field>
            <Field label="Monitor" id="desktop-monitor" hint={selectedDevice && !desktopSupported ? "Update the device daemon to detect displays." : monitors.loading ? "Detecting displays on the selected device…" : "Choose which display to view."}>
              <select id="desktop-monitor" value={monitorId} disabled={!selectedDevice?.online || !desktopSupported || monitors.loading || !monitors.data?.length || !!active.current}
                onChange={(event) => setMonitorId((event.currentTarget as HTMLSelectElement).value)}>
                {monitors.loading && <option value="">Detecting monitors…</option>}
                {!monitors.loading && !monitors.data?.length && <option value="">No displays available</option>}
                {monitors.data?.map((monitor) => <option value={monitor.id} key={monitor.id}>
                  {monitor.name}{monitor.primary ? " · Primary" : ""}{monitor.width && monitor.height ? ` · ${monitor.width} × ${monitor.height}` : ""}
                </option>)}
              </select>
            </Field>
            <div class="remote-desktop-actions">
              {active.current ? <Button danger icon="stop" onClick={() => finishSession(true)}>Stop viewing</Button>
                : <Button primary icon="play" disabled={!selectedDevice?.online || !monitorId || monitors.loading || deviceNeedsUpdate || busy} onClick={() => void start()}>
                  {busy ? "Connecting…" : "View screen"}
                </Button>}
              {monitors.data?.length ? <Button icon="refresh" disabled={!selectedDevice?.online || monitors.loading || !!active.current} onClick={() => void monitors.reload()}>Refresh monitors</Button> : null}
            </div>
          </div>
          {selectedDevice && !selectedDevice.online && <Notice tone="warn">{selectedDevice.name} is offline. Start the Doroko daemon on that device to view its screen.</Notice>}
          {deviceNeedsUpdate && <Notice tone="warn" action={<a class="btn btn-sm" href={href(["d", selectedDevice!.id])}>Open device</a>}>Update this device daemon to enable remote desktop.</Notice>}
          {monitors.error && <ErrorBox msg={monitors.error} retry={monitors.reload} />}
          {monitors.data?.length === 0 && selectedDevice?.online && desktopSupported && !monitors.loading && !monitors.error && <Notice tone="warn">No active display was detected on this device.</Notice>}
          <div class="remote-desktop-security"><Icon name="shield" size={17} /><span>View only. Screen sharing is off by default and must be enabled locally on the device. Screen frames use an encrypted direct WebRTC connection; the server carries setup messages only. STUN and the device peer can see network candidate addresses.</span></div>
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
            {previewUrl ? <img src={previewUrl} alt={`Live view of ${currentMonitor?.name ?? "the selected monitor"}`} draggable={false} />
              : <div class="remote-desktop-placeholder">
                {busy ? <><span class="remote-desktop-loader" /><strong>Connecting to {selectedDevice?.name ?? "device"}</strong><span>Screen sharing starts after the device accepts the secure connection.</span></>
                  : viewState === "error" ? <><Icon name="alert" size={25} /><strong>Screen unavailable</strong><span>Review the connection message above and retry when ready.</span></>
                    : <><Icon name="desktop" size={30} /><strong>Your screen preview will appear here</strong><span>Select a device and monitor, then choose View screen.</span></>}
              </div>}
          </div>
          {error && <div class="remote-desktop-error" role="alert"><Icon name="alert" size={17} /><span>{error}</span><button type="button" aria-label="Dismiss message" onClick={() => setError("")}><Icon name="x" size={17} /></button></div>}
          <div class="remote-desktop-foot"><span>{selectedDevice?.name ?? "No device selected"}{currentMonitor ? ` · ${currentMonitor.name}` : ""}</span><span>View-only · updates about once/sec · no recording</span></div>
        </section>
      </>}
    </div>
  </>;
}
