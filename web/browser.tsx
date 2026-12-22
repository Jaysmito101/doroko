import { useEffect, useRef, useState } from "preact/hooks";
import { proofFor } from "./accountkey.ts";
import { validDesktopSdp } from "../shared/protocol.ts";
import { parseCtlReply, type CtlReply } from "../shared/desktopquality.ts";
import { chooseVideoQuality, createVideoReceiver, makeVideoOffer, reportVideoStats, videoQualityOptions, type VideoStats } from "./video.ts";
import { VideoStatsPanel } from "./videostats.tsx";
import { initiateKeyExchange, type PqSession } from "../shared/pqc.ts";
import { api, toast, useLoad } from "./api.ts";
import { authenticate, forgetDeviceKey } from "./devicekeys.ts";
import { isTap, keyMessage, modsOf, toPage, wheelPixels } from "./browserlib.ts";
import type { Device } from "./devices.tsx";
import { Icon } from "./icons.tsx";
import { sendTerminal, subscribeTerminals } from "./live.ts";
import { usePageTitle } from "./prefs.ts";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Select } from "./ui.tsx";

/**
 * The remote browser: a headless browser on one of your devices, shown here and driven from here.
 * It always runs end-to-end encrypted (the tab and device exchange keys on their direct channel).
 * The page streams over WebRTC video, and input goes back as small messages. The page lives on the device: it reaches that device's own
 * services and network, and nothing it does touches this dashboard.
 */
type View = "idle" | "connecting" | "choosing" | "live" | "ended" | "error";
type PageState = { url: string; title: string; canBack: boolean; canForward: boolean };
const REQUIRED_PROTOCOL = 20;

export function BrowserPage() {
  usePageTitle("Browser");
  const devices = useLoad(async () => {
    const r = await api<Device[]>("/api/devices");
    if (!r.ok) throw new Error("Could not load devices");
    return r.data;
  }, [], 5000, (event) => event.t === "online");
  // linked from a chat's "Preview" chip: which device, and the local address to open (it still waits for Start)
  const [linked] = useState(() => {
    const q = new URLSearchParams(location.hash.split("?")[1] ?? "");
    const url = q.get("url") ?? "", dev = q.get("dev") ?? "";
    return { dev: /^[A-Za-z0-9_-]{1,64}$/.test(dev) ? dev : "", url: /^https?:\/\/[^\s]{1,300}$/i.test(url) ? url : "" };
  });
  const [deviceId, setDeviceId] = useState(linked.dev);
  const [view, setView] = useState<View>("idle");
  const [error, setError] = useState("");
  const [page, setPage] = useState<PageState>({ url: "", title: "", canBack: false, canForward: false });
  const [address, setAddress] = useState(linked.url);
  const [browsers, setBrowsers] = useState<{ id: string; name: string }[]>([]);
  const [browserId, setBrowserId] = useState("");
  const [note, setNote] = useState("");
  const [fullscreen, setFullscreen] = useState(false);
  const [keyChanged, setKeyChanged] = useState(""); // a device id whose key no longer matches what this browser remembers

  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const kbd = useRef<HTMLTextAreaElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [quality, setQuality] = useState<CtlReply | null>(null);
  const [rx, setRx] = useState<VideoStats | null>(null);
  const [showStats, setShowStats] = useState(false);
  const run = useRef<{ id: string; dev: string; kx?: ReturnType<typeof initiateKeyExchange>; pq?: PqSession; tx: Promise<void>; rx: Promise<void>; vp: { w: number; h: number }; pc?: RTCPeerConnection; ctl?: RTCDataChannel; videoTimer?: ReturnType<typeof setTimeout>; ping?: ReturnType<typeof setInterval> } | null>(null);
  const touch = useRef({ x: 0, y: 0, t: 0, px: 0, py: 0, down: false, moved: false });

  const all = devices.data ?? [];
  const device = all.find((d) => d.id === deviceId);
  useEffect(() => { if (!deviceId && all.length) setDeviceId(all.find((d) => d.online)?.id ?? all[0]!.id); }, [all.map((d) => d.id).join(",")]);
  const handler = useRef<(e: Parameters<Parameters<typeof subscribeTerminals>[0]>[0]) => void>(() => {});
  useEffect(() => subscribeTerminals((e) => handler.current(e)), []); // always the newest handler reads the current address
  useEffect(() => () => end(true), []); // leaving the page ends the session (and the browser on the device)
  useEffect(() => { const f = () => setFullscreen(document.fullscreenElement === root.current); document.addEventListener("fullscreenchange", f); return () => document.removeEventListener("fullscreenchange", f); }, []);

  /** Seal and send one message to the device, in order. */
  const say = (m: unknown) => {
    const r = run.current;
    if (!r?.pq) return;
    const pq = r.pq, id = r.id, dev = r.dev;
    const step = async () => { const env = await pq.encrypt("c", m); if (run.current?.id === id) sendTerminal({ t: "terminal", dev, session: id, action: "e2e", ...env }); };
    r.tx = r.tx.then(step, step);
  };

  const release = () => {
    const r = run.current;
    if (!r) return;
    run.current = null;
    clearInterval(r.ping);
    clearTimeout(r.videoTimer);
    r.pc?.close();
    if (video.current) video.current.srcObject = null;
    setVideoReady(false);
    setQuality(null); setRx(null);
    return r;
  };

  const end = (leaving = false) => {
    const r = release();
    if (!r) return;
    sendTerminal({ t: "terminal", dev: r.dev, session: r.id, action: "close" });
    if (!leaving) setView("ended");
  };

  const fail = (message: string) => {
    end();
    setView("error");
    setError(message);
  };

  const start = () => {
    if (!device?.online || run.current) return;
    setError(""); setNote(""); setPage({ url: "", title: "", canBack: false, canForward: false }); setView("connecting");
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    const kx = initiateKeyExchange();
    run.current = { id, dev: device.id, kx, tx: Promise.resolve(), rx: Promise.resolve(), vp: { w: 1024, h: 700 } };
    const dev = device.id;
    void proofFor(dev, "terminal", kx.offer).then((client) => {
      if (run.current?.id !== id) return;
      if (!sendTerminal({ t: "terminal", dev, session: id, action: "open", shell: "browser", cols: 80, rows: 24, e2e: kx.offer, ...(client ? { client } : {}) })) {
        run.current = null; setView("error"); setError("The dashboard connection is reconnecting. Try again in a moment.");
      }
    });
  };

  const size = () => {
    const el = stage.current;
    const w = Math.max(200, Math.min(4000, Math.floor(el?.clientWidth ?? 1024))), h = Math.max(200, Math.min(4000, Math.floor(el?.clientHeight ?? 700)));
    return { w, h };
  };

  const launchBrowser = (browser: string) => {
    const r = run.current;
    if (!r) return;
    const { w, h } = size();
    r.vp = { w, h };
    say({ k: "hello", w, h, dpr: Math.min(2, Math.max(1, window.devicePixelRatio || 1)), touch: matchMedia("(pointer: coarse)").matches, browser, ...(address.trim() ? { url: address.trim() } : {}) });
    setView("live");
    void startVideo();
  };

  const startVideo = async () => {
    const r = run.current;
    if (!r) return;
    const videoFailed = (message: string) => { if (run.current === r) fail(message); };
    try {
      const { pc, ctl } = createVideoReceiver();
      r.pc = pc;
      r.ctl = ctl;
      ctl.onmessage = (event) => {
        const state = parseCtlReply(event.data);
        if (state && run.current === r) setQuality(state);
      };
      pc.ontrack = (event) => {
        if (run.current !== r || r.pc !== pc || event.track.kind !== "video") return;
        const el = video.current;
        if (!el) return videoFailed("The remote video player could not start.");
        el.onloadeddata = () => { if (run.current === r) { clearTimeout(r.videoTimer); setVideoReady(true); } };
        el.srcObject = event.streams[0] ?? new MediaStream([event.track]);
        void el.play().catch(() => videoFailed("The remote video could not play."));
        event.track.onended = () => videoFailed("The remote video stream ended.");
      };
      pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") videoFailed("A direct WebRTC video connection could not be established."); };
      r.videoTimer = setTimeout(() => videoFailed("Timed out waiting for remote browser video."), 30_000);
      const sdp = await makeVideoOffer(pc);
      if (run.current !== r || r.pc !== pc) return;
      say({ k: "videoOffer", sdp });
    } catch (error) { videoFailed(error instanceof Error ? error.message : "The remote video connection could not start."); }
  };

  const onEvent = (e: Parameters<Parameters<typeof subscribeTerminals>[0]>[0]) => {
    const r = run.current;
    if (!r || e.session !== r.id) return;
    if (e.event === "error") { release(); setView("error"); setError(/no longer available|unknown shell/i.test(e.message) ? "That device's Doroko is too old for the remote browser. Update it, then try again." : e.message); return; }
    if (e.event === "exit") {
      const finish = () => { if (run.current === r) { release(); setView("ended"); } };
      r.rx = r.rx.then(finish, finish);
      return;
    }
    if (e.event === "ready") {
      if (!e.e2e || !r.kx) { end(); setView("error"); setError("The device did not offer an encrypted session."); return; }
      const answer = e.e2e, kx = r.kx, dev = all.find((d) => d.id === r.dev);
      // the device must prove it is the device: its signed handshake, checked against the key this browser remembers (required for the browser: every daemon that has it signs)
      void authenticate({ deviceId: r.dev, deviceName: dev?.name ?? "this device", kind: "terminal", scope: r.id, offer: kx.offer, answer, auth: (e as { auth?: unknown }).auth, requireSigned: true }).then((o) => {
        if (run.current !== r) return null;
        if (!o.ok) { setKeyChanged(o.changed ? r.dev : ""); throw Object.assign(new Error(o.message), { authFailed: true }); }
        return kx.finish(answer);
      }).then((pq) => {
        if (!pq || run.current !== r) return;
        r.pq = pq; r.kx = undefined;
        say({ k: "browsers" });
        r.ping = setInterval(() => say({ k: "ping" }), 30_000);
      }).catch((err) => { end(); setView("error"); setError((err as { authFailed?: boolean }).authFailed ? (err as Error).message : "The encrypted handshake with the device failed."); });
      return;
    }
    if (e.event !== "e2e" || !r.pq) return;
    const pq = r.pq;
    const step = async () => {
      let m: any;
      try { m = await pq.decrypt("s", e); } catch { if (run.current === r) { end(); setView("error"); setError("A message from the device did not authenticate; the session was closed."); } return; }
      if (run.current !== r || !m || typeof m !== "object") return;
      if (m.k === "browsers") {
        if (m.video !== true) return fail("Update Doroko on this device to stream the remote browser.");
        const choices = Array.isArray(m.browsers) ? m.browsers.filter((b: any) => b && typeof b.id === "string" && /^(custom|edge|chrome|chromium|brave)$/.test(b.id) && typeof b.name === "string" && b.name.length <= 80).slice(0, 5) : [];
        if (!choices.length) fail("No supported browser is available on this device.");
        else if (choices.length === 1) launchBrowser(choices[0].id);
        else { setBrowsers(choices); setBrowserId(choices[0].id); setView("choosing"); }
      }
      else if (m.k === "videoAnswer") {
        if (!r.pc || !validDesktopSdp(m.sdp)) return fail("The device sent an invalid WebRTC video answer.");
        try { await r.pc.setRemoteDescription({ type: "answer", sdp: m.sdp }); }
        catch { if (run.current === r) fail("The device's WebRTC video answer could not be applied."); }
      }
      else if (m.k === "videoError") fail(String(m.message ?? "The remote video stream failed.").slice(0, 300));
      else if (m.k === "state") { setPage({ url: String(m.url ?? ""), title: String(m.title ?? ""), canBack: m.canBack === true, canForward: m.canForward === true }); if (document.activeElement !== document.getElementById("browser-address")) setAddress(m.url === "about:blank" ? "" : String(m.url ?? "")); }
      else if (m.k === "viewport" && Number.isFinite(m.w) && Number.isFinite(m.h)) r.vp = { w: m.w, h: m.h };
      else if (m.k === "dialog") setNote(`The page showed a ${m.type}: "${String(m.message ?? "").slice(0, 120)}" (${m.accepted ? "dismissed for you" : "declined for you"})`);
      else if (m.k === "error") setNote(String(m.message ?? "").slice(0, 200));
      else if (m.k === "ended") { setNote(String(m.reason ?? "ended")); }
    };
    r.rx = r.rx.then(step, step);
  };

  handler.current = onEvent;

  useEffect(() => {
    const r = run.current;
    if (videoReady && r?.pc && r.ctl) return reportVideoStats(r.pc, r.ctl, setRx);
  }, [videoReady]);

  // the page is as big as the stage: tell the device when that changes
  useEffect(() => {
    const el = stage.current;
    if (!el || view !== "live" || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(() => { const { w, h } = size(); say({ k: "resize", w, h }); }, 250); });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(timer); };
  }, [view]);

  // ---------- input ----------
  const point = (ev: { clientX: number; clientY: number }) => {
    const c = video.current, r = run.current;
    if (!c || !r) return null;
    const b = c.getBoundingClientRect();
    return toPage(ev.clientX - b.left, ev.clientY - b.top, { w: b.width, h: b.height }, r.vp);
  };
  const mouse = (t: "move" | "down" | "up" | "wheel", ev: PointerEvent | WheelEvent, extra: Record<string, number> = {}) => {
    const p = point(ev); if (!p) return;
    say({ k: "mouse", t, x: p.x, y: p.y, b: (ev as PointerEvent).button === 2 ? 2 : (ev as PointerEvent).button === 1 ? 1 : 0, bs: (ev as PointerEvent).buttons ?? 0, c: Math.min(3, Math.max(1, (ev as MouseEvent).detail || 1)), m: modsOf(ev), ...extra });
  };
  const onDown = (ev: PointerEvent) => {
    ev.preventDefault(); kbd.current?.focus({ preventScroll: true });
    (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
    if (ev.pointerType === "touch") { touch.current = { x: ev.clientX, y: ev.clientY, px: ev.clientX, py: ev.clientY, t: Date.now(), down: true, moved: false }; return; }
    mouse("down", ev);
  };
  const onMove = (ev: PointerEvent) => {
    if (ev.pointerType === "touch") { // a finger scrolls the page; a tap clicks
      const t = touch.current; if (!t.down) return;
      const dx = ev.clientX - t.px, dy = ev.clientY - t.py;
      if (!t.moved && !isTap(ev.clientX - t.x, ev.clientY - t.y, 0)) t.moved = true;
      if (t.moved) { t.px = ev.clientX; t.py = ev.clientY; const p = point(ev); if (p) say({ k: "mouse", t: "wheel", x: p.x, y: p.y, dx: -Math.round(dx), dy: -Math.round(dy), m: 0 }); }
      return;
    }
    mouse("move", ev);
  };
  const onUp = (ev: PointerEvent) => {
    if (ev.pointerType === "touch") {
      const t = touch.current; t.down = false;
      if (!t.moved && isTap(ev.clientX - t.x, ev.clientY - t.y, Date.now() - t.t)) { mouse("move", ev); mouse("down", ev, { bs: 1, b: 0 }); mouse("up", ev, { bs: 0, b: 0 }); }
      return;
    }
    mouse("up", ev);
  };
  const onWheel = (ev: WheelEvent) => {
    ev.preventDefault();
    const { dx, dy } = wheelPixels(ev, run.current?.vp.h ?? 700);
    mouse("wheel", ev, { dx, dy });
  };
  const onKey = (down: boolean) => (ev: KeyboardEvent) => {
    if (view !== "live") return;
    if (ev.key === "Escape" && ev.shiftKey) { (ev.currentTarget as HTMLElement).blur(); return; } // Shift+Esc hands the keyboard back to the dashboard
    const m = keyMessage(ev, down);
    if (m) { ev.preventDefault(); say(m); }
  };
  const onText = (ev: Event) => { // input methods and phone keyboards: whole text at once
    const el = ev.currentTarget as HTMLTextAreaElement;
    const s = el.value; el.value = "";
    if (s && (ev as InputEvent).isComposing !== true) say({ k: "text", s: s.slice(0, 2000) });
  };
  const onPaste = (ev: ClipboardEvent) => { const s = ev.clipboardData?.getData("text/plain"); if (s) { ev.preventDefault(); say({ k: "text", s: s.slice(0, 2000) }); } };
  const go = (ev?: Event) => { ev?.preventDefault(); const a = address.trim(); if (!a) return; if (view === "live") { say({ k: "nav", to: "url", url: a }); kbd.current?.focus({ preventScroll: true }); } else start(); };

  const live = view === "live", busy = view === "connecting";
  const needsUpdate = !!device?.online && (device.protocol ?? 1) < REQUIRED_PROTOCOL;
  const toggleFull = () => { if (document.fullscreenElement) void document.exitFullscreen(); else void root.current?.requestFullscreen?.(); };

  return (
    <>
      <Header title="Browser" sub="A browser running on one of your devices, shown here: reach that device's own web apps and network" />
      <div class="page page-left browser-page">
        {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
        {!all.length && !devices.loading ? <Card><Empty icon="globe" title="No devices available">Enroll a device to open a browser on it.</Empty></Card> : <>
          {!live && !busy && <Card>
            {view === "choosing" ? <>
              <Field label="Browser on this device" id="browser-choice"><Select id="browser-choice" value={browserId} onChange={setBrowserId} options={browsers.map((b) => ({ value: b.id, label: b.name }))} /></Field>
              <Button primary icon="play" disabled={!browserId} onClick={() => launchBrowser(browserId)}>Open selected browser</Button>{" "}<Button onClick={() => end()}>Cancel</Button>
            </> : <>
            <div class="browser-start">
              <Field label="Device" id="browser-device">
                <Select id="browser-device" value={deviceId} disabled={devices.loading} onChange={setDeviceId} empty="Loading devices…"
                  options={all.map((d) => ({ value: d.id, label: d.name, hint: d.online ? "Online" : "Offline" }))} />
              </Field>
              <Field label="Address (optional)" id="browser-address-start">
                <input id="browser-address-start" class="input" value={address} placeholder="localhost:3000" autocapitalize="off" autocorrect="off" spellcheck={false} onInput={(e) => setAddress((e.target as HTMLInputElement).value)} onKeyDown={(e) => { if (e.key === "Enter") start(); }} />
              </Field>
              <Button primary icon="play" disabled={!device?.online || needsUpdate} onClick={start}>Open browser</Button>
            </div>
            {device && !device.online && <Notice tone="warn">{device.name} is offline.</Notice>}
            {needsUpdate && <Notice tone="warn">Update Doroko on {device?.name} to use the remote browser.</Notice>}
            {view === "error" && <Notice tone="danger" action={keyChanged ? <Button sm onClick={() => { forgetDeviceKey(keyChanged); setKeyChanged(""); setError(""); setView("idle"); toast("Key forgotten: check the new fingerprint when you connect"); }}>Forget old key</Button> : undefined}>{error}</Notice>}
            {view === "ended" && <Notice>The browser was closed{note ? `: ${note}` : ""}.</Notice>}
            <div class="browser-security"><Icon name="shield" size={15} /><span>End-to-end encrypted: only this tab and the device see the page over WebRTC. Off unless enabled on the device (<code>doroko browser on</code>). It runs on that device, so it can reach that device's own services (like <code>localhost:3000</code>) and its network. Each session starts with a clean profile that is deleted when it ends.</span></div>
            </>}
          </Card>}
          {(live || busy) && <div class={"browser-view" + (fullscreen ? " is-full" : "")} ref={root}>
            <div class="browser-bar">
              <IconButton icon="arrow-left" label="Back" disabled={!live || !page.canBack} onClick={() => say({ k: "nav", to: "back" })} />
              <IconButton icon="arrow-right" label="Forward" disabled={!live || !page.canForward} onClick={() => say({ k: "nav", to: "forward" })} />
              <IconButton icon="refresh" label="Reload" disabled={!live} onClick={() => say({ k: "nav", to: "reload" })} />
              <form class="browser-address" onSubmit={go}>
                <input id="browser-address" class="input" value={address} disabled={!live} placeholder={busy ? "Starting the browser…" : "Address"} autocapitalize="off" autocorrect="off" spellcheck={false} onInput={(e) => setAddress((e.target as HTMLInputElement).value)} onFocus={(e) => (e.target as HTMLInputElement).select()} aria-label="Address" />
              </form>
              {document.fullscreenEnabled && <IconButton icon={fullscreen ? "minimize" : "maximize"} label={fullscreen ? "Exit full screen" : "Full screen"} onClick={toggleFull} />}
              <Button sm danger icon="stop" onClick={() => end()}>Close</Button>
            </div>
            <div class="browser-sub">
              <span class="browser-lock" title="End-to-end encrypted"><Icon name="shield" size={13} /> {device?.name ?? "device"}</span>
              <span class="truncate">{page.title || (busy ? "Connecting…" : "")}</span>
              {live && quality && <Select sm inline id="browser-quality" label="Video quality" value={quality.auto ? "auto" : String(quality.tier)}
                onChange={(value) => chooseVideoQuality(run.current?.ctl, value)} options={videoQualityOptions(quality.tier)} />}
              {live && videoReady && <IconButton icon="info" label={showStats ? "Hide video statistics" : "Video statistics"} aria-pressed={showStats} onClick={() => setShowStats(!showStats)} />}
            </div>
            <div class="browser-stage" ref={stage} onClick={() => kbd.current?.focus({ preventScroll: true })}>
              <video ref={video} class="browser-video" muted playsInline aria-label="Remote browser" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onWheel={onWheel} onContextMenu={(e) => e.preventDefault()} />
              <textarea ref={kbd} class="browser-kbd" aria-label="Keyboard input for the remote browser (Shift+Esc leaves it)" autocapitalize="off" autocorrect="off" spellcheck={false} onKeyDown={onKey(true)} onKeyUp={onKey(false)} onInput={onText} onPaste={onPaste} />
              {videoReady && showStats && <VideoStatsPanel rx={rx} encoder={quality?.encoder} />}
              {!videoReady && <div class="browser-wait" role="status">{busy ? `Connecting to ${device?.name ?? "the device"}…` : "Starting browser video…"}</div>}
            </div>
            {note && <div class="browser-note"><Icon name="info" size={14} /><span>{note}</span><button type="button" class="link" onClick={() => setNote("")}>dismiss</button></div>}
          </div>}
        </>}
      </div>
    </>
  );
}
