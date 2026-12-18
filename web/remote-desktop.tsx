import { useEffect, useRef, useState } from "preact/hooks";
import { api, rpc, toast, useLoad } from "./api.ts";
import { Icon } from "./icons.tsx";
import { href } from "./router.ts";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Select } from "./ui.tsx";
import type { Device } from "./devices.tsx";
import { liveActive, sendDesktop, subscribeDesktop } from "./live.ts";
import type { DashEvent, DesktopInput } from "../shared/protocol.ts";
import { validDesktopSdp } from "../shared/protocol.ts";
import { TIERS, parseCtlReply, type CtlReply } from "../shared/desktopquality.ts";

const STUN = "stun:stun.cloudflare.com:3478";
const REQUIRED_PROTOCOL = 16;
const MAX_ZOOM = 5;

type Monitor = { id: string; name: string; primary: boolean; width?: number; height?: number };
type DesktopEvent = Extract<DashEvent, { t: "desktop" }>;
type ActiveSession = { id: string; deviceId: string; pc: RTCPeerConnection; dc: RTCDataChannel; ctl: RTCDataChannel; timeout?: ReturnType<typeof setTimeout> };
type ViewState = "idle" | "preparing" | "connecting" | "connected" | "error";
type TouchMode = "trackpad" | "touch";
type Mod = "ControlLeft" | "AltLeft" | "ShiftLeft" | "MetaLeft";
type Point = { x: number; y: number };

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

const coarsePointer = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Keys a phone keyboard lacks. Modifiers latch: they stay held for the next key, tap or click. */
const KEY_BAR: { label: string; code: string; name?: string; mod?: Mod }[] = [
  { label: "Esc", code: "Escape" }, { label: "Tab", code: "Tab" },
  { label: "Ctrl", code: "ControlLeft", mod: "ControlLeft" }, { label: "Alt", code: "AltLeft", mod: "AltLeft" },
  { label: "Shift", code: "ShiftLeft", mod: "ShiftLeft" }, { label: "Win", code: "MetaLeft", name: "Windows key", mod: "MetaLeft" },
  { label: "←", code: "ArrowLeft", name: "Left arrow" }, { label: "↑", code: "ArrowUp", name: "Up arrow" },
  { label: "↓", code: "ArrowDown", name: "Down arrow" }, { label: "→", code: "ArrowRight", name: "Right arrow" },
  { label: "Enter", code: "Enter" }, { label: "Bksp", code: "Backspace", name: "Backspace" }, { label: "Del", code: "Delete", name: "Delete" },
  { label: "Home", code: "Home" }, { label: "End", code: "End" }, { label: "PgUp", code: "PageUp", name: "Page up" }, { label: "PgDn", code: "PageDown", name: "Page down" },
  ...Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, code: `F${i + 1}` })),
];
/** With a modifier latched, typed characters become key presses so shortcuts (Ctrl+C, Win+R) work. */
const charCode = (ch: string) => /^[a-z]$/i.test(ch) ? "Key" + ch.toUpperCase() : /^[0-9]$/.test(ch) ? "Digit" + ch : null;
const IME_SENTINEL = "__";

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
  const [canControl, setCanControl] = useState(false);
  const [controlOn, setControlOn] = useState(true);
  const [touchMode, setTouchMode] = useState<TouchMode>("trackpad");
  const [keysOpen, setKeysOpen] = useState(false);
  const [mods, setMods] = useState<Mod[]>([]);
  const [zoomed, setZoomed] = useState(false);
  const [touch] = useState(coarsePointer);
  const [quality, setQuality] = useState<CtlReply | null>(null); // what the device is encoding now
  const [rx, setRx] = useState<{ fps: number; kbps: number; loss: number; w: number; h: number } | null>(null); // what this browser is receiving
  const selectedDevice = devices.data?.find((device) => device.id === deviceId);
  const availableDevices = devices.data ?? [];
  const desktopSupported = (selectedDevice?.protocol ?? 1) >= REQUIRED_PROTOCOL;
  const monitors = useLoad<Monitor[]>(() => selectedDevice?.online && desktopSupported ? rpc(deviceId, "desktop.monitors") : Promise.resolve([]), [deviceId, selectedDevice?.online, desktopSupported]);
  const viewer = useRef<HTMLElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const cursorDot = useRef<HTMLDivElement>(null);
  const ime = useRef<HTMLTextAreaElement>(null);
  const active = useRef<ActiveSession | null>(null);
  const controlling = canControl && controlOn && viewState === "connected";
  const controlRef = useRef(false);
  controlRef.current = controlling;
  const modeRef = useRef<TouchMode>(touchMode);
  modeRef.current = touchMode;
  const modsRef = useRef<Mod[]>([]);
  const view = useRef({ z: 1, tx: 0, ty: 0 });
  const cursor = useRef<Point>({ x: 0.5, y: 0.5 });
  const pendingMove = useRef<Point | null>(null);
  const moveFrame = useRef(0);

  useEffect(() => {
    if (!deviceId && availableDevices.length) setDeviceId(availableDevices.find((device) => device.online)?.id ?? availableDevices[0]!.id);
  }, [availableDevices.map((device) => device.id).join(",")]);
  useEffect(() => { setMonitorId(""); }, [deviceId]);
  useEffect(() => {
    const choices = monitors.data ?? [];
    if (choices.length && !choices.some((monitor) => monitor.id === monitorId)) setMonitorId(choices.find((monitor) => monitor.primary)?.id ?? choices[0]!.id);
    else if (!choices.length) setMonitorId("");
  }, [monitors.data, monitorId]);

  // ---------- input to the device ----------
  const sendInput = (message: DesktopInput) => {
    const dc = active.current?.dc;
    if (!controlRef.current || dc?.readyState !== "open") return;
    try { dc.send(JSON.stringify(message)); } catch {}
  };
  const flushMove = () => {
    moveFrame.current = 0;
    const point = pendingMove.current;
    pendingMove.current = null;
    if (point) sendInput({ t: "move", x: point.x, y: point.y });
  };
  const queueMove = (point: Point) => {
    pendingMove.current = point;
    if (!moveFrame.current) moveFrame.current = requestAnimationFrame(flushMove);
  };
  const moveNow = (point: Point) => { cancelAnimationFrame(moveFrame.current); moveFrame.current = 0; pendingMove.current = null; sendInput({ t: "move", x: point.x, y: point.y }); };
  const releaseMods = () => {
    if (!modsRef.current.length) return;
    for (const mod of modsRef.current) sendInput({ t: "key", code: mod, down: false });
    modsRef.current = []; setMods([]);
  };
  const toggleMod = (mod: Mod) => {
    const on = modsRef.current.includes(mod);
    sendInput({ t: "key", code: mod, down: !on });
    modsRef.current = on ? modsRef.current.filter((item) => item !== mod) : [...modsRef.current, mod];
    setMods(modsRef.current);
  };
  const pressKey = (code: string) => { sendInput({ t: "key", code, down: true }); sendInput({ t: "key", code, down: false }); releaseMods(); };
  const click = (button: 0 | 2, point: Point) => {
    moveNow(point);
    sendInput({ t: "button", b: button, down: true });
    sendInput({ t: "button", b: button, down: false });
    releaseMods();
  };
  const sendText = (text: string) => {
    if (!text) return;
    if (modsRef.current.length) {
      for (const ch of text) { const code = charCode(ch); if (code) pressKey(code); else { sendInput({ t: "text", text: ch }); releaseMods(); } }
      return;
    }
    for (let at = 0; at < text.length; at += 200) sendInput({ t: "text", text: text.slice(at, at + 200) });
  };

  // ---------- geometry: the video picture inside the (zoomed) stage ----------
  const picture = () => {
    const el = video.current;
    if (!el || !el.videoWidth || !el.videoHeight) return null;
    const rect = el.getBoundingClientRect();
    const scale = Math.min(rect.width / el.videoWidth, rect.height / el.videoHeight);
    const width = el.videoWidth * scale, height = el.videoHeight * scale;
    return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height };
  };
  const toRemote = (clientX: number, clientY: number): Point | null => {
    const box = picture();
    if (!box) return null;
    return { x: clamp((clientX - box.left) / box.width, 0, 1), y: clamp((clientY - box.top) / box.height, 0, 1) };
  };
  const applyView = () => {
    const el = canvas.current, area = stage.current;
    if (!el || !area) return;
    const v = view.current, w = area.clientWidth, h = area.clientHeight;
    v.z = clamp(v.z, 1, MAX_ZOOM);
    v.tx = clamp(v.tx, w - w * v.z, 0);
    v.ty = clamp(v.ty, h - h * v.z, 0);
    el.style.transform = `translate(${v.tx}px, ${v.ty}px) scale(${v.z})`;
    setZoomed(v.z > 1.01);
    placeCursor();
  };
  const zoomAt = (factor: number, clientX: number, clientY: number) => {
    const area = stage.current?.getBoundingClientRect();
    if (!area) return;
    const v = view.current, next = clamp(v.z * factor, 1, MAX_ZOOM), cx = clientX - area.left, cy = clientY - area.top;
    v.tx = cx - (cx - v.tx) * (next / v.z);
    v.ty = cy - (cy - v.ty) * (next / v.z);
    v.z = next;
    applyView();
  };
  const resetView = () => { view.current = { z: 1, tx: 0, ty: 0 }; applyView(); };
  /** Trackpad mode draws its own cursor so movement feels immediate; the remote cursor in the video follows a frame later. */
  const placeCursor = () => {
    const dot = cursorDot.current, box = picture(), area = stage.current?.getBoundingClientRect();
    if (!dot || !box || !area) return;
    dot.style.transform = `translate(${box.left - area.left + cursor.current.x * box.width}px, ${box.top - area.top + cursor.current.y * box.height}px)`;
  };
  const followCursor = () => {
    const box = picture(), area = stage.current?.getBoundingClientRect();
    if (!box || !area || view.current.z <= 1.01) return placeCursor();
    const x = box.left + cursor.current.x * box.width, y = box.top + cursor.current.y * box.height, margin = 48;
    if (x < area.left + margin) view.current.tx += area.left + margin - x;
    else if (x > area.right - margin) view.current.tx -= x - (area.right - margin);
    if (y < area.top + margin) view.current.ty += area.top + margin - y;
    else if (y > area.bottom - margin) view.current.ty -= y - (area.bottom - margin);
    applyView();
  };

  // ---------- session lifecycle ----------
  function clearPreview() {
    if (video.current) { video.current.pause(); video.current.srcObject = null; }
    setVideoStream(null);
  }

  function finishSession(notify: boolean, nextState: ViewState = "idle", message = "") {
    const run = active.current;
    if (run) {
      if (run.dc.readyState === "open") { try { run.dc.send(JSON.stringify({ t: "release" })); } catch {} }
      active.current = null;
      clearTimeout(run.timeout);
      if (notify) sendDesktop({ t: "desktop", dev: run.deviceId, session: run.id, action: "close" });
      void run.pc.close();
    }
    modsRef.current = []; setMods([]);
    setCanControl(false); setKeysOpen(false); setQuality(null); setRx(null);
    view.current = { z: 1, tx: 0, ty: 0 }; setZoomed(false);
    if (document.fullscreenElement && document.fullscreenElement === viewer.current) void document.exitFullscreen().catch(() => {});
    clearPreview();
    setError(message);
    setViewState(nextState);
  }

  async function receiveSignal(event: DesktopEvent) {
    const run = active.current;
    if (!run || event.session !== run.id) return;
    if (event.event === "error") { finishSession(false, "error", event.message); return; }
    try {
      await run.pc.setRemoteDescription({ type: "answer", sdp: event.sdp });
      if (active.current === run) { setCanControl(event.control); setViewState("connecting"); }
    } catch (cause) {
      finishSession(true, "error", cause instanceof Error ? cause.message : "The device returned an invalid WebRTC answer.");
    }
  }

  useEffect(() => {
    const unsubscribe = subscribeDesktop((event) => { void receiveSignal(event); });
    const syncFullscreen = () => {
      const on = document.fullscreenElement === viewer.current;
      setFullscreen(on);
      const keyboard = (navigator as Navigator & { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard;
      // In fullscreen, Chrome can hand keys like Esc, Alt+Tab and the Windows key to the page instead of the browser.
      if (on && controlRef.current) void keyboard?.lock?.().catch(() => {}); else keyboard?.unlock?.();
      requestAnimationFrame(applyView);
    };
    const onResize = () => requestAnimationFrame(applyView);
    document.addEventListener("fullscreenchange", syncFullscreen);
    window.addEventListener("resize", onResize);
    return () => {
      unsubscribe();
      document.removeEventListener("fullscreenchange", syncFullscreen);
      window.removeEventListener("resize", onResize);
      finishSession(true);
    };
  }, []);

  useEffect(() => {
    const player = video.current;
    if (!player) return;
    player.srcObject = videoStream;
    player.disablePictureInPicture = true;
    if (videoStream) void player.play().catch((cause) => setError(cause instanceof Error ? cause.message : "The browser could not play the live video."));
    return () => { if (player.srcObject === videoStream) player.srcObject = null; };
  }, [videoStream]);

  useEffect(() => { if (!controlling) { releaseMods(); setKeysOpen(false); } else if (!touch) stage.current?.focus(); }, [controlling]);

  // Every 2 s: measure what is really arriving and tell the device, which lowers or raises the picture quality to suit the connection.
  useEffect(() => {
    if (viewState !== "connected") return;
    let last: { t: number; rcv: number; lost: number; frames: number; bytes: number } | null = null;
    const timer = setInterval(async () => {
      const run = active.current;
      if (!run || run.pc.connectionState !== "connected") return;
      try {
        const report = await run.pc.getStats();
        let v: any = null;
        report.forEach((r: any) => { if (r.type === "inbound-rtp" && (r.kind === "video" || r.mediaType === "video")) v = r; });
        if (!v) return;
        const now = performance.now();
        const cur = { t: now, rcv: v.packetsReceived ?? 0, lost: Math.max(0, v.packetsLost ?? 0), frames: v.framesDecoded ?? 0, bytes: v.bytesReceived ?? 0 };
        if (last && now - last.t > 500) {
          const secs = (now - last.t) / 1000, got = cur.rcv - last.rcv, lost = Math.max(0, cur.lost - last.lost);
          const sample = { loss: got + lost > 0 ? Math.min(100, (lost / (got + lost)) * 100) : 0, fps: Math.min(240, (cur.frames - last.frames) / secs), kbps: ((cur.bytes - last.bytes) * 8) / secs / 1000 };
          setRx({ ...sample, w: v.frameWidth ?? 0, h: v.frameHeight ?? 0 });
          if (run.ctl.readyState === "open") run.ctl.send(JSON.stringify({ t: "stats", loss: +sample.loss.toFixed(2), fps: +sample.fps.toFixed(1), kbps: Math.round(sample.kbps) }));
        }
        last = cur;
      } catch { /* the next tick tries again */ }
    }, 2000);
    return () => clearInterval(timer);
  }, [viewState]);
  const chooseQuality = (value: string) => {
    const run = active.current;
    if (run?.ctl.readyState !== "open") return;
    try { run.ctl.send(JSON.stringify({ t: "quality", level: value === "auto" ? "auto" : Number(value) })); } catch {}
  };

  async function start() {
    if (!selectedDevice?.online || !monitorId || active.current) return;
    setError("");
    setViewState("preparing");
    clearPreview();
    if (typeof RTCPeerConnection === "undefined") { finishSession(false, "error", "This browser does not support WebRTC remote desktop."); return; }
    const id = sessionId();
    let pc: RTCPeerConnection;
    try { pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }] }); }
    catch (cause) { finishSession(false, "error", cause instanceof Error ? cause.message : "Could not create a WebRTC connection."); return; }
    let h264: RTCRtpCodec[];
    try {
      h264 = RTCRtpReceiver.getCapabilities("video")?.codecs.filter((codec) =>
        codec.mimeType.toLowerCase() === "video/h264" && /(?:^|;)\s*packetization-mode=1(?:;|$)/i.test(codec.sdpFmtpLine ?? "")) ?? [];
    } catch (cause) {
      void pc.close();
      finishSession(false, "error", cause instanceof Error ? cause.message : "Could not inspect this browser's H.264 support.");
      return;
    }
    if (!h264.length) { void pc.close(); finishSession(false, "error", "This browser does not have an H.264 WebRTC decoder available."); return; }
    const baseline = h264.filter((codec) => /profile-level-id=42/i.test(codec.sdpFmtpLine ?? ""));
    let dc: RTCDataChannel, ctl: RTCDataChannel;
    try {
      const transceiver = pc.addTransceiver("video", { direction: "recvonly" });
      transceiver.setCodecPreferences(baseline.length ? baseline : h264);
      dc = pc.createDataChannel("input", { ordered: true });
      ctl = pc.createDataChannel("ctl", { ordered: true }); // quality only: never carries input
    } catch (cause) {
      void pc.close();
      finishSession(false, "error", cause instanceof Error ? cause.message : "Could not prepare the H.264 video receiver.");
      return;
    }
    const run: ActiveSession = { id, deviceId, pc, dc, ctl };
    active.current = run;
    ctl.onmessage = (event) => { const r = parseCtlReply(event.data); if (r && active.current === run) setQuality(r); };
    pc.ontrack = (event) => {
      if (active.current !== run || event.track.kind !== "video") return;
      try { (event.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }).jitterBufferTarget = 0; } catch {} // live view: play frames as soon as they decode
      setVideoStream(event.streams[0] ?? new MediaStream([event.track]));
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
      await pc.setLocalDescription(await pc.createOffer());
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

  // ---------- pointer: mouse passthrough, touch gestures ----------
  type Gesture =
    | { kind: "one"; id: number; start: Point; last: Point; lastAt: number; t0: number; moved: boolean; hold: boolean; drag: boolean; timer?: ReturnType<typeof setTimeout> }
    | { kind: "two"; startDist: number; lastDist: number; startC: Point; lastC: Point; t0: number; mode: "" | "pinch" | "scroll"; wheel: number }
    | { kind: "done" };
  const touches = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture>({ kind: "done" });
  const centroid = (): Point => {
    const pts = [...touches.current.values()];
    return { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length };
  };
  const spread = () => { const [a, b] = [...touches.current.values()]; return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0; };

  const onPointerDown = (event: PointerEvent) => {
    const area = stage.current;
    if (!area || !videoStream) return;
    if (event.pointerType === "mouse") {
      if (!controlRef.current || event.button > 2) return;
      event.preventDefault();
      area.focus({ preventScroll: true });
      area.setPointerCapture(event.pointerId);
      const point = toRemote(event.clientX, event.clientY);
      if (!point) return;
      moveNow(point);
      sendInput({ t: "button", b: event.button as 0 | 1 | 2, down: true });
      return;
    }
    event.preventDefault();
    area.setPointerCapture(event.pointerId);
    touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const g = gesture.current;
    if (touches.current.size === 1) {
      const p = { x: event.clientX, y: event.clientY };
      const one: Gesture = { kind: "one", id: event.pointerId, start: p, last: p, lastAt: performance.now(), t0: performance.now(), moved: false, hold: false, drag: false };
      one.timer = setTimeout(() => {
        if (gesture.current !== one || one.moved || !controlRef.current) return;
        navigator.vibrate?.(12);
        if (modeRef.current === "trackpad") { one.hold = true; moveNow(cursor.current); sendInput({ t: "button", b: 0, down: true }); }
        else { const point = toRemote(one.start.x, one.start.y); if (point) click(2, point); gesture.current = { kind: "done" }; }
      }, 450);
      gesture.current = one;
    } else if (touches.current.size === 2) {
      if (g.kind === "one") { clearTimeout(g.timer); if (g.hold || g.drag) sendInput({ t: "button", b: 0, down: false }); }
      const c = centroid(), d = spread();
      gesture.current = { kind: "two", startDist: d, lastDist: d, startC: c, lastC: c, t0: performance.now(), mode: "", wheel: 0 };
    } else gesture.current = { kind: "done" };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "mouse") {
      if (!controlRef.current || !videoStream) return;
      const point = toRemote(event.clientX, event.clientY);
      if (point) queueMove(point);
      return;
    }
    if (!touches.current.has(event.pointerId)) return;
    touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const g = gesture.current;
    if (g.kind === "one" && event.pointerId === g.id) {
      const p = { x: event.clientX, y: event.clientY }, dx = p.x - g.last.x, dy = p.y - g.last.y;
      const now = performance.now(), dt = Math.max(1, now - g.lastAt);
      g.last = p; g.lastAt = now;
      if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) > 8) { g.moved = true; clearTimeout(g.timer); }
      if (!g.moved) return;
      if (!controlRef.current) { // view only: one finger pans a zoomed picture
        view.current.tx += dx; view.current.ty += dy; applyView();
        return;
      }
      if (modeRef.current === "trackpad") {
        const box = picture();
        if (!box) return;
        const speed = Math.hypot(dx, dy) / dt, gain = 1.1 + Math.min(2.6, speed * 1.4); // pointer acceleration
        cursor.current = { x: clamp(cursor.current.x + dx * gain / box.width, 0, 1), y: clamp(cursor.current.y + dy * gain / box.height, 0, 1) };
        queueMove(cursor.current);
        followCursor();
      } else {
        if (!g.drag) {
          const from = toRemote(g.start.x, g.start.y);
          if (!from) return;
          g.drag = true; moveNow(from); sendInput({ t: "button", b: 0, down: true });
        }
        const point = toRemote(p.x, p.y);
        if (point) queueMove(point);
      }
      return;
    }
    if (g.kind === "two" && touches.current.size === 2) {
      const c = centroid(), d = spread();
      if (!g.mode) {
        if (Math.abs(d - g.startDist) > 28) g.mode = "pinch";
        else if (Math.hypot(c.x - g.startC.x, c.y - g.startC.y) > 10) g.mode = controlRef.current ? "scroll" : "pinch";
      }
      if (g.mode === "pinch") {
        if (g.lastDist > 0) zoomAt(d / g.lastDist, c.x, c.y);
        view.current.tx += c.x - g.lastC.x; view.current.ty += c.y - g.lastC.y; applyView();
      } else if (g.mode === "scroll") {
        g.wheel += (c.y - g.lastC.y) * -3;
        const step = Math.trunc(g.wheel / 30) * 30;
        if (step) { g.wheel -= step; sendInput({ t: "wheel", dx: 0, dy: -step }); }
      }
      g.lastC = c; g.lastDist = d;
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (event.pointerType === "mouse") {
      if (!controlRef.current || event.button > 2) return;
      sendInput({ t: "button", b: event.button as 0 | 1 | 2, down: false });
      if (event.button === 0) releaseMods();
      return;
    }
    if (!touches.current.delete(event.pointerId)) return;
    const g = gesture.current;
    if (g.kind === "one" && event.pointerId === g.id) {
      clearTimeout(g.timer);
      gesture.current = { kind: "done" };
      if (!controlRef.current) return;
      if (g.hold || g.drag) { sendInput({ t: "button", b: 0, down: false }); releaseMods(); return; }
      if (!g.moved && performance.now() - g.t0 < 350) {
        if (modeRef.current === "trackpad") click(0, cursor.current);
        else { const point = toRemote(g.start.x, g.start.y); if (point) { cursor.current = point; click(0, point); } }
      }
      return;
    }
    if (g.kind === "two" && touches.current.size === 0) {
      gesture.current = { kind: "done" };
      if (controlRef.current && !g.mode && performance.now() - g.t0 < 350) { // two-finger tap: right click
        const point = modeRef.current === "trackpad" ? cursor.current : toRemote(g.startC.x, g.startC.y);
        if (point) click(2, point);
      }
    } else if (g.kind === "two" && touches.current.size === 1) g.mode = g.mode || "pinch"; // one finger lifted: wait for the other
    else if (touches.current.size === 0) gesture.current = { kind: "done" };
  };

  useEffect(() => {
    const area = stage.current;
    if (!area) return;
    const onWheel = (event: WheelEvent) => {
      if (!videoStream) return;
      if (event.ctrlKey && !controlRef.current) { event.preventDefault(); zoomAt(event.deltaY < 0 ? 1.15 : 1 / 1.15, event.clientX, event.clientY); return; }
      if (!controlRef.current) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 360 : 1.2; // ~120 per notch, Windows' wheel unit
      sendInput({ t: "wheel", dx: event.deltaX * unit, dy: event.deltaY * unit });
    };
    area.addEventListener("wheel", onWheel, { passive: false });
    return () => area.removeEventListener("wheel", onWheel);
  }, [videoStream]);

  // ---------- keyboard ----------
  const onKey = (event: KeyboardEvent, down: boolean) => {
    if (!controlRef.current || event.isComposing || !event.code) return;
    event.preventDefault();
    sendInput({ t: "key", code: event.code, down });
  };
  const onImeInput = () => {
    const box = ime.current;
    if (!box) return;
    const value = box.value;
    if (value.length < IME_SENTINEL.length && IME_SENTINEL.startsWith(value)) {
      for (let i = value.length; i < IME_SENTINEL.length; i++) pressKey("Backspace");
    } else if (value.startsWith(IME_SENTINEL)) sendText(value.slice(IME_SENTINEL.length));
    else sendText(value.replace(/_/g, ""));
    box.value = IME_SENTINEL;
    box.setSelectionRange(IME_SENTINEL.length, IME_SENTINEL.length);
  };
  const onImeKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return;
    const special = event.key.length > 1 && event.key !== "Unidentified" && event.key !== "Process" && event.key !== "Dead";
    if (special && event.key !== "Backspace" && event.key !== "Enter") { event.preventDefault(); pressKey(event.code || event.key); return; }
    if (modsRef.current.length && event.key.length === 1) { const code = charCode(event.key); if (code) { event.preventDefault(); pressKey(code); } }
  };
  const openKeyboard = () => {
    const box = ime.current;
    if (!box) return;
    if (document.activeElement === box) { box.blur(); return; }
    box.value = IME_SENTINEL;
    box.focus({ preventScroll: true });
    box.setSelectionRange(IME_SENTINEL.length, IME_SENTINEL.length);
  };
  const pasteText = async () => {
    try { sendText(await navigator.clipboard.readText()); }
    catch { toast("Clipboard access is unavailable", true); }
  };

  const toggleFullscreen = () => {
    if (fullscreen) void document.exitFullscreen().catch((cause) => setError(cause instanceof Error ? cause.message : "Could not exit full screen."));
    else void viewer.current?.requestFullscreen({ navigationUI: "hide" }).catch((cause) => setError(cause instanceof Error ? cause.message : "Full screen is unavailable."));
  };

  const busy = viewState === "preparing" || viewState === "connecting";
  const live = !!active.current || busy;
  const currentMonitor = monitors.data?.find((monitor) => monitor.id === monitorId);
  const deviceNeedsUpdate = !!selectedDevice?.online && (selectedDevice.protocol ?? 1) < REQUIRED_PROTOCOL;
  const statusText = viewState === "preparing" ? "Preparing…" : viewState === "connecting" ? "Connecting…"
    : viewState === "connected" ? (controlling ? "Live · control" : "Live · view only") : viewState === "error" ? "Ended" : "Not connected";
  const showKeys = controlling && (touch || keysOpen);
  const fullscreenAvailable = document.fullscreenEnabled;

  return <>
    <Header title="Remote desktop" sub="View and control a device screen over a direct WebRTC connection" />
    <div class={`page page-left remote-desktop-page${live ? " is-live" : ""}`}>
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      {!availableDevices.length && !devices.loading ? <Card><Empty icon="desktop" title="No devices available">Enroll a device to view its screen here.</Empty></Card> : <>
        {!live && <Card class="remote-desktop-controls">
          <div class="remote-desktop-control-grid">
            <Field label="Device" id="desktop-device">
              <Select id="desktop-device" value={deviceId} disabled={devices.loading} onChange={setDeviceId} empty="Loading devices…"
                options={availableDevices.map((device) => ({ value: device.id, label: device.name, hint: device.online ? "Online" : "Offline" }))} />
            </Field>
            <Field label="Monitor" id="desktop-monitor">
              <Select id="desktop-monitor" value={monitorId} disabled={!selectedDevice?.online || !desktopSupported || monitors.loading} onChange={setMonitorId}
                empty={monitors.loading ? "Detecting monitors…" : "No displays available"}
                options={(monitors.data ?? []).map((monitor) => ({ value: monitor.id, label: monitor.name + (monitor.primary ? " · Primary" : ""), hint: monitor.width && monitor.height ? `${monitor.width} × ${monitor.height}` : undefined }))} />
            </Field>
            <div class="remote-desktop-actions">
              <Button primary icon="play" disabled={!selectedDevice?.online || !monitorId || monitors.loading || deviceNeedsUpdate} onClick={() => void start()}>Connect</Button>
              {monitors.data?.length ? <IconButton icon="refresh" label="Refresh monitors" disabled={!selectedDevice?.online || monitors.loading} onClick={() => void monitors.reload()} /> : null}
            </div>
          </div>
          {selectedDevice && !selectedDevice.online && <Notice tone="warn">{selectedDevice.name} is offline. Start the Doroko daemon on that device to view its screen.</Notice>}
          {deviceNeedsUpdate && <Notice tone="warn" action={<a class="btn btn-sm" href={href(["d", selectedDevice!.id])}>Open device</a>}>Update this device's daemon to use remote desktop.</Notice>}
          {monitors.error && <ErrorBox msg={monitors.error} retry={monitors.reload} />}
          {monitors.data?.length === 0 && selectedDevice?.online && desktopSupported && !monitors.loading && !monitors.error && <Notice tone="warn">No active display was detected on this device.</Notice>}
          <div class="remote-desktop-security"><Icon name="shield" size={15} /><span>Off unless enabled on the device (<code>doroko desktop on</code>; control needs <code>doroko desktop control on</code>). Video and input travel peer-to-peer, encrypted; the server only relays setup.</span></div>
        </Card>}

        <section class={`remote-desktop-viewer${fullscreen ? " is-fullscreen" : ""}`} ref={viewer} aria-label="Remote screen viewer">
          <div class="remote-desktop-viewer-head">
            <div class="remote-desktop-viewer-title">
              <span class={`remote-desktop-state ${viewState}`} role="status" title={statusText}><i /></span>
              <span class="remote-desktop-name">{selectedDevice?.name ?? "Screen"}{currentMonitor ? ` · ${currentMonitor.name}` : ""}</span>
              <span class="remote-desktop-status-text">{statusText}</span>
            </div>
            <div class="remote-desktop-viewer-actions">
              {viewState === "connected" && canControl && <button type="button" class={`rd-tool${controlOn ? " is-on" : ""}`} aria-pressed={controlOn} title={controlOn ? "Control on: your input goes to the device" : "View only"} onClick={() => setControlOn(!controlOn)}>
                <Icon name="pointer" size={16} /><span>{controlOn ? "Control" : "View"}</span></button>}
              {viewState === "connected" && quality && <Select sm inline id="desktop-quality" value={quality.auto ? "auto" : String(quality.tier)} onChange={chooseQuality}
                options={[{ value: "auto", label: "Auto", hint: `now ${TIERS[quality.tier]!.name}` }, ...TIERS.map((t, i) => ({ value: String(i), label: t.name, hint: `${t.maxWidth}px · ${t.fps} fps` }))]} />}
              {controlling && touch && <button type="button" class="rd-tool" title={touchMode === "trackpad" ? "Trackpad: drag to move the pointer, tap to click" : "Touch: tap where you want to click"} onClick={() => setTouchMode(touchMode === "trackpad" ? "touch" : "trackpad")}>
                <Icon name={touchMode === "trackpad" ? "mouse" : "pointer"} size={16} /><span>{touchMode === "trackpad" ? "Trackpad" : "Touch"}</span></button>}
              {controlling && (touch
                ? <IconButton icon="keyboard" label="Show keyboard" onClick={openKeyboard} />
                : <IconButton icon="keyboard" label={keysOpen ? "Hide special keys" : "Special keys"} aria-pressed={keysOpen} onClick={() => setKeysOpen(!keysOpen)} />)}
              {zoomed && <IconButton icon="minimize" label="Reset zoom" onClick={resetView} />}
              {viewState === "connected" && fullscreenAvailable && <IconButton icon={fullscreen ? "minimize" : "maximize"} label={fullscreen ? "Exit full screen" : "Full screen"} onClick={toggleFullscreen} />}
              {live && <Button sm danger icon="stop" onClick={() => finishSession(true)}>Stop</Button>}
            </div>
          </div>
          <div class={`remote-desktop-stage${controlling ? " is-control" : ""}${videoStream ? " has-video" : ""}`} ref={stage} tabIndex={videoStream ? 0 : -1}
            aria-label={controlling ? "Remote screen. Mouse and keyboard input go to the device." : "Remote screen"}
            onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
            onContextMenu={(event) => { if (videoStream) event.preventDefault(); }}
            onKeyDown={(event) => onKey(event, true)} onKeyUp={(event) => onKey(event, false)}
            onBlur={() => { if (controlRef.current && !touch) sendInput({ t: "release" }); }}>
            {videoStream ? <div class="remote-desktop-canvas" ref={canvas}>
              <video ref={video} autoPlay playsInline muted disableRemotePlayback aria-label={`Live video of ${currentMonitor?.name ?? "the selected monitor"}`}
                onPlaying={() => {
                  const run = active.current;
                  if (run) { clearTimeout(run.timeout); setViewState("connected"); setError(""); requestAnimationFrame(applyView); }
                }} />
            </div>
              : <div class="remote-desktop-placeholder">
                {busy ? <><span class="remote-desktop-loader" /><strong>Connecting to {selectedDevice?.name ?? "device"}</strong><span>Starting a direct, encrypted connection.</span></>
                  : viewState === "error" ? <><Icon name="alert" size={25} /><strong>Screen unavailable</strong><span>See the message below, then connect again.</span></>
                    : <><Icon name="desktop" size={30} /><strong>Choose a device and monitor</strong><span>Then select Connect. On a phone, use full screen in landscape for the best view.</span></>}
              </div>}
            {viewState === "connected" && <div class="rd-badge" role="status" aria-label="Remote desktop is live"><i aria-hidden="true" /><b>LIVE</b>
              {rx && <span>{rx.w ? `${rx.h}p · ` : ""}{Math.round(rx.fps)} fps · {rx.kbps >= 1000 ? (rx.kbps / 1000).toFixed(1) + " Mbps" : Math.round(rx.kbps) + " kbps"}{rx.loss >= 1 ? ` · ${rx.loss.toFixed(0)}% loss` : ""}</span>}</div>}
            {controlling && touch && touchMode === "trackpad" && videoStream && <div class="remote-desktop-cursor" ref={cursorDot} aria-hidden="true" />}
            <textarea ref={ime} class="remote-desktop-ime" aria-label="Type on the remote device" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellcheck={false}
              onInput={onImeInput} onKeyDown={onImeKey} onBlur={() => { if (ime.current) ime.current.value = IME_SENTINEL; }} />
          </div>
          {showKeys && <div class="remote-desktop-keys" role="toolbar" aria-label="Special keys">
            {KEY_BAR.map((key) => <button type="button" key={key.code} class={"rd-key" + (key.mod && mods.includes(key.mod) ? " is-on" : "")} aria-label={key.name ?? key.label}
              aria-pressed={key.mod ? mods.includes(key.mod) : undefined}
              onPointerDown={(event) => event.preventDefault() /* keep the phone keyboard and focus where they are */}
              onClick={() => key.mod ? toggleMod(key.mod) : pressKey(key.code)}>{key.label}</button>)}
            <button type="button" class="rd-key" onPointerDown={(event) => event.preventDefault()} onClick={() => void pasteText()}>Paste</button>
          </div>}
          {viewState === "connected" && !canControl && <div class="remote-desktop-hint"><Icon name="info" size={15} /><span>View only. To allow control, run <code>doroko desktop control on</code> on {selectedDevice?.name ?? "the device"}.</span></div>}
          {controlling && touch && <div class="remote-desktop-hint"><span>{touchMode === "trackpad" ? "Drag to move · tap to click · hold to drag · two-finger tap: right click · two fingers: scroll · pinch: zoom" : "Tap to click · drag to select · hold: right click · two fingers: scroll · pinch: zoom"}</span></div>}
          {error && <div class="remote-desktop-error" role="alert"><Icon name="alert" size={17} /><span>{error}</span><button type="button" aria-label="Dismiss message" onClick={() => setError("")}><Icon name="x" size={17} /></button></div>}
        </section>
      </>}
    </div>
  </>;
}
