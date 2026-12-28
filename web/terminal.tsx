import { Terminal } from "@xterm/xterm";
import { proofFor } from "./accountkey.ts";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { useEffect, useRef, useState } from "preact/hooks";
import { rpc, api, toast, useLoad } from "./api.ts";
import { isPqEnvelope } from "../shared/pqc.ts";
import { termCols, termRows, validDataChannelSdp } from "../shared/protocol.ts";
import { sendTerminal, subscribeTerminals } from "./live.ts";
import { Icon } from "./icons.tsx";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Select } from "./ui.tsx";
import type { Device } from "./devices.tsx";
import { initiateKeyExchange, type PqSession } from "../shared/pqc.ts";
import { authenticate } from "./devicekeys.ts";
import type { TerminalInputChunk } from "../shared/protocol.ts";
import { rtcRoute } from "./rtcrpc.ts";
import { createShellPeer, makeShellOffer } from "./shellrtc.ts";

type Shell = { id: string; label: string };
type TerminalEvent = Parameters<Parameters<typeof subscribeTerminals>[0]>[0];
type ShellE2E = {
  kx?: ReturnType<typeof initiateKeyExchange>;
  sess?: PqSession;
  tx: Promise<void>;
  rx: Promise<void>;
  pc?: RTCPeerConnection;
  dc?: RTCDataChannel;
  rtcTimer?: ReturnType<typeof setTimeout>;
  closing?: boolean;
  /** No path of its own to the device: the same sealed frames go through the dashboard's channel to it, which found one. */
  inline?: boolean;
};

function disposeShellE2E(e2e: ShellE2E | null) {
  if (!e2e) return;
  e2e.closing = true;
  clearTimeout(e2e.rtcTimer);
  dropShellPeer(e2e);
}
function dropShellPeer({ dc, pc }: ShellE2E) {
  if (dc) dc.onopen = dc.onclose = dc.onerror = dc.onmessage = null;
  if (pc) pc.onconnectionstatechange = null;
  try { dc?.close(); } catch {}
  try { pc?.close(); } catch {}
}

export function RemoteShellPage() {
  const devices = useLoad(async () => {
    const result = await api<Device[]>("/api/devices");
    if (!result.ok) throw new Error("Could not load devices");
    return result.data;
  }, [], 5000, (event) => event.t === "online");
  const [deviceId, setDeviceId] = useState("");
  const [shellId, setShellId] = useState("");
  const availableDevices = devices.data ?? [];
  const selectedDevice = availableDevices.find((device) => device.id === deviceId);
  const shells = useLoad<Shell[]>(() => selectedDevice?.online ? rpc(deviceId, "terminal.shells") : Promise.resolve([]), [deviceId, selectedDevice?.online]);

  useEffect(() => {
    if (!deviceId && availableDevices.length) setDeviceId(availableDevices.find((device) => device.online)?.id ?? availableDevices[0]!.id);
  }, [availableDevices.length, availableDevices.map((device) => device.id).join(",")]);
  useEffect(() => { setShellId(""); }, [deviceId]);
  useEffect(() => {
    const choices = shells.data ?? [];
    if (choices.length && !choices.some((shell) => shell.id === shellId)) setShellId(choices[0]!.id);
    else if (!choices.length) setShellId("");
  }, [shells.data, shellId]);

  // Keeping this listener mounted also holds the authenticated websocket open while shell discovery finishes.
  useEffect(() => subscribeTerminals(() => {}), []);

  return <>
    <Header title="Remote shell" sub="Interactive shell on an enrolled device" />
    <div class="page page-left terminal-page">
      {devices.error && <ErrorBox msg={devices.error} retry={devices.reload} />}
      <Card class="terminal-workspace">
        <div class="terminal-session-controls">
        {!availableDevices.length && !devices.loading ? <Empty icon="terminal" title="No devices available">Add and enroll a device to open a remote shell.</Empty> : <>
          <div class="terminal-control-grid">
            <Field label="Device" id="terminal-device">
              <Select id="terminal-device" value={deviceId} onChange={setDeviceId} empty="No devices"
                options={availableDevices.map((device) => ({ value: device.id, label: device.name, hint: device.online ? "Online" : "Offline" }))} />
            </Field>
            <Field label="Shell" id="terminal-shell">
              <Select id="terminal-shell" value={shellId} onChange={setShellId} disabled={!selectedDevice?.online || shells.loading}
                empty={shells.loading ? "Detecting shells…" : shells.error ? "Shell detection failed" : "No shell detected"}
                options={(shells.data ?? []).map((shell) => ({ value: shell.id, label: shell.label }))} />
            </Field>
          </div>
          {selectedDevice && !selectedDevice.online && <Notice tone="warn">{selectedDevice.name} is offline. Start the Doroko daemon on that device to connect.</Notice>}
          {shells.error && <ErrorBox msg={shells.error} retry={shells.reload} />}
          {selectedDevice?.online && !shells.loading && !shells.error && !shells.data?.length && <Notice>No supported shell was found in the device account’s PATH.</Notice>}
          <p class="terminal-permissions"><Icon name="info" size={15} /> Runs as the device's Doroko daemon account, with its permissions.</p>
        </>}
        </div>
      {selectedDevice?.online && shellId && <TerminalPanel key={`${deviceId}:${shellId}`} devId={deviceId} canInline={(selectedDevice.protocol ?? 1) >= 51} deviceName={selectedDevice.name} shellId={shellId} shellLabel={shells.data?.find((shell) => shell.id === shellId)?.label ?? shellId} />}
      {selectedDevice?.online && !shellId && !shells.loading && !!shells.data?.length && <div class="terminal-placeholder">Choose a detected shell to open an interactive session.</div>}
      </Card>
    </div>
  </>;
}

function TerminalPanel({ devId, canInline, deviceName, shellId, shellLabel }: { devId: string; canInline: boolean; deviceName: string; shellId: string; shellLabel: string }) {
  const card = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const sessionRef = useRef("");
  const e2eRef = useRef<ShellE2E | null>(null);
  const input = useRef<TerminalInputChunk[]>([]);
  const inputTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [session, setSession] = useState("");
  const [state, setState] = useState<"closed" | "connecting" | "open" | "error">("closed");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchPosition, setSearchPosition] = useState({ index: -1, count: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const slot = useRef<HTMLDivElement>(null);
  const [typing, setTyping] = useState(false);
  const sendKeys = useRef<(data: string) => void>(() => {});
  const mods = useRef({ ctrl: false, alt: false });
  const [modState, setModState] = useState({ ctrl: false, alt: false });
  const setMods = (next: { ctrl: boolean; alt: boolean }) => { mods.current = next; setModState(next); };

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === card.current);
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  // On a phone, typing gives the terminal the part of the screen the keyboard leaves (visual viewport), in one step, instead of the page
  // scrolling and resizing around it. The page keeps its height meanwhile (the slot), so nothing shifts when it steps back.
  useEffect(() => {
    const el = card.current, vv = window.visualViewport;
    if (!el || !matchMedia("(pointer: coarse)").matches) return;
    let off: ReturnType<typeof setTimeout> | undefined, raf = 0, on = false;
    const place = () => {
      raf = 0;
      if (!on || !vv) return;
      el.style.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`); el.style.setProperty("--vv-h", `${Math.round(vv.height)}px`);
      if (scrollY || scrollX) scrollTo(0, 0);
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(place); };
    const enter = () => {
      clearTimeout(off);
      if (on) return;
      if (slot.current) slot.current.style.height = `${el.offsetHeight}px`;
      on = true; place(); setTyping(true);
    };
    const leave = () => { on = false; setTyping(false); if (slot.current) slot.current.style.height = ""; };
    const out = () => { clearTimeout(off); off = setTimeout(() => { if (on && !el.contains(document.activeElement)) leave(); }, 150); };
    el.addEventListener("focusin", enter); el.addEventListener("focusout", out);
    vv?.addEventListener("resize", schedule); vv?.addEventListener("scroll", schedule);
    return () => {
      el.removeEventListener("focusin", enter); el.removeEventListener("focusout", out);
      vv?.removeEventListener("resize", schedule); vv?.removeEventListener("scroll", schedule);
      clearTimeout(off); cancelAnimationFrame(raf);
    };
  }, []);


  useEffect(() => {
    const screen = new Terminal({
      allowTransparency: false,
      cursorBlink: true,
      fontFamily: '"Cascadia Code", "JetBrains Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
      fontSize: 14,
      lineHeight: 1.25,
      rightClickSelectsWord: false,
      scrollback: 10000,
      theme: { background: "#0c0e11", foreground: "#e8eaf0", cursor: "#9aabff", selectionBackground: "#34415f", black: "#14171b", red: "#ff7279", green: "#5bd39a", yellow: "#f1c66d", blue: "#829bff", magenta: "#c59bff", cyan: "#72d6dd", white: "#e8eaf0", brightBlack: "#707783", brightRed: "#ff9298", brightGreen: "#7de0ad", brightYellow: "#f7d58d", brightBlue: "#a4b4ff", brightMagenta: "#d4b5ff", brightCyan: "#98e2e6", brightWhite: "#ffffff" },
    });
    const addon = new FitAddon();
    const searchAddon = new SearchAddon({ highlightLimit: 500 });
    screen.loadAddon(addon);
    screen.loadAddon(searchAddon);
    screen.loadAddon(new WebLinksAddon((event, uri) => {
      event.preventDefault();
      window.open(uri, "_blank", "noopener,noreferrer");
    }));
    screen.open(host.current!);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      screen.loadAddon(webgl);
    } catch {}
    term.current = screen;
    fit.current = addon;
    search.current = searchAddon;
    const failSession = (id: string, e2e: ShellE2E | null, message: string) => {
      if (sessionRef.current !== id) return;
      sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
      if (e2eRef.current === e2e) e2eRef.current = null;
      disposeShellE2E(e2e);
      clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
      sessionRef.current = ""; setSession(""); setState("error");
      screen.write(`\r\n[${message}]\r\n`);
    };
    const receiveEncrypted = (id: string, e2e: ShellE2E, raw: unknown, source: "signal" | "data") => {
      if (!isPqEnvelope(raw, 64 * 1024)) return failSession(id, e2e, "Invalid encrypted shell frame; session closed.");
      e2e.rx = e2e.rx.then(async () => {
        if (sessionRef.current !== id || e2eRef.current !== e2e || !e2e.sess) return;
        try {
          const inner = await e2e.sess.decrypt<any>("s", raw);
          if (source === "signal" && inner?.k === "rtc-answer" && e2e.inline) return; // too late
          if (source === "signal" && inner?.k === "rtc-answer" && validDataChannelSdp(inner.sdp) && e2e.pc) {
            await e2e.pc.setRemoteDescription({ type: "answer", sdp: inner.sdp });
            return;
          }
          if (source === (e2e.inline ? "signal" : "data") && inner?.k === "output" && typeof inner.data === "string") {
            const text = atob(inner.data);
            const bytes = new Uint8Array(text.length);
            for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
            screen.write(bytes);
            return;
          }
          throw new Error("unexpected frame");
        } catch {
          failSession(id, e2e, "Invalid or unauthenticated shell frame; session closed.");
        }
      });
    };
    const opened = (id: string, e2e: ShellE2E) => {
      if (sessionRef.current !== id || e2eRef.current !== e2e) return;
      clearTimeout(e2e.rtcTimer);
      setState("open");
      fitScreen();
      flushInput();
      screen.focus();
    };
    const sendSealed = (id: string, e2e: ShellE2E, value: unknown) => {
      e2e.tx = e2e.tx.then(async () => {
        if (sessionRef.current !== id || e2eRef.current !== e2e || !e2e.sess) return;
        const env = await e2e.sess.encrypt("c", value);
        if (sessionRef.current !== id || e2eRef.current !== e2e) return;
        if (!sendTerminal({ t: "terminal", dev: devId, session: id, action: "e2e", ...env }))
          failSession(id, e2e, "The dashboard connection is reconnecting. The shell was closed.");
      });
      void e2e.tx.catch(() => failSession(id, e2e, "Could not send to the shell."));
    };
    /** The shell's own connection did not open: go through the dashboard's channel to the device, or say why not. */
    const noPath = (id: string, e2e: ShellE2E, message: string) => {
      if (sessionRef.current !== id || e2eRef.current !== e2e || e2e.inline) return;
      if (!canInline || !e2e.sess) return failSession(id, e2e, message);
      e2e.inline = true;
      dropShellPeer(e2e);
      sendSealed(id, e2e, { k: "inline" });
      opened(id, e2e);
    };
    const startRtc = async (id: string, e2e: ShellE2E) => {
      const route = rtcRoute(devId);
      if (canInline && (route === "server" || route === "relay")) return noPath(id, e2e, ""); // there is no direct path: do not wait for one
      let live = false;
      try {
        const { pc, channel } = createShellPeer();
        e2e.pc = pc;
        e2e.dc = channel;
        e2e.rtcTimer = setTimeout(() => noPath(id, e2e, "The direct WebRTC shell connection timed out. Check that peer-to-peer WebRTC is allowed on both networks."), canInline ? 15_000 : 30_000);
        pc.onconnectionstatechange = () => {
          if (sessionRef.current === id && e2eRef.current === e2e && pc.connectionState === "failed")
            (live ? failSession : noPath)(id, e2e, "The direct WebRTC shell connection failed.");
        };
        channel.onmessage = (event) => {
          let raw: unknown;
          try { raw = JSON.parse(String(event.data)); } catch { return failSession(id, e2e, "Invalid encrypted shell frame; session closed."); }
          receiveEncrypted(id, e2e, raw, "data");
        };
        channel.onopen = () => {
          live = true;
          opened(id, e2e);
        };
        channel.onclose = () => {
          if (sessionRef.current === id && e2eRef.current === e2e && !e2e.closing)
            (live ? failSession : noPath)(id, e2e, "The direct WebRTC shell channel closed.");
        };
        channel.onerror = () => {
          if (sessionRef.current === id && e2eRef.current === e2e)
            (live ? failSession : noPath)(id, e2e, "The direct WebRTC shell channel failed.");
        };
        const sdp = await makeShellOffer(pc);
        if (sessionRef.current !== id || e2eRef.current !== e2e || !e2e.sess) return;
        if (!e2e.inline) sendSealed(id, e2e, { k: "rtc-offer", sdp });
      } catch (error) {
        noPath(id, e2e, error instanceof Error ? error.message : "Could not start the encrypted WebRTC shell connection.");
      }
    };
    const sendShellControl = (id: string, inner: { action: "resize"; cols: number; rows: number } | { action: "input-batch"; chunks: TerminalInputChunk[] }) => {
      const e2e = e2eRef.current;
      if (!e2e?.sess) return true;
      if (e2e.inline) {
        sendSealed(id, e2e, inner.action === "resize" ? { k: "resize", cols: inner.cols, rows: inner.rows } : { k: "input-batch", chunks: inner.chunks });
        return true;
      }
      const dc = e2e.dc;
      if (!dc || dc.readyState !== "open") return true;
      const sess = e2e.sess;
      e2e.tx = e2e.tx.then(async () => {
        if (sessionRef.current !== id || e2eRef.current?.sess !== sess) return;
        try {
          const payload = inner.action === "resize" ? { k: "resize", cols: inner.cols, rows: inner.rows } : { k: "input-batch", chunks: inner.chunks };
          const env = await sess.encrypt("c", payload);
          if (sessionRef.current === id) {
            if (dc.readyState !== "open") throw new Error("WebRTC channel closed");
            dc.send(JSON.stringify(env));
          }
        } catch {
          failSession(id, e2e, "Could not send input. The remote shell was closed.");
        }
      });
      return true;
    };
    const fitScreen = () => {
      try {
        addon.fit();
        const id = sessionRef.current;
        if (id) sendShellControl(id, { action: "resize", cols: termCols(screen.cols), rows: termRows(screen.rows) });
      } catch {}
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(fitScreen, 40);
    });
    if (host.current) observer.observe(host.current);
    requestAnimationFrame(fitScreen);

    let flushInput: () => void;
    const stopOnInputError = () => {
      const id = sessionRef.current;
      if (id) failSession(id, e2eRef.current, "Could not send input. The remote shell was closed.");
    };
    const sendInputBatches = (id: string, chunks: TerminalInputChunk[]) => {
      if (sessionRef.current !== id) return;
      let batch: TerminalInputChunk[] = [];
      let size = 0;
      const flushBatch = () => {
        if (!batch.length) return true;
        const current = batch.map((chunk) => chunk.encoding === "binary"
          ? { encoding: chunk.encoding, data: binaryToBase64(chunk.data) }
          : chunk);
        batch = []; size = 0;
        if (sendShellControl(id, { action: "input-batch", chunks: current })) return true;
        stopOnInputError();
        return false;
      };
      for (const chunk of chunks) {
        const weight = new TextEncoder().encode(JSON.stringify(chunk)).byteLength + 2;
        if (batch.length && (batch.length >= 128 || size + weight > 12_000) && !flushBatch()) return;
        batch.push(chunk); size += weight;
      }
      flushBatch();
    };
    const binaryToBase64 = (value: string) => {
      let bytes = "";
      for (let i = 0; i < value.length; i++) bytes += String.fromCharCode(value.charCodeAt(i) & 0xff);
      return btoa(bytes);
    };
    const queueInput = (encoding: TerminalInputChunk["encoding"], data: string) => {
      if (!sessionRef.current || !data) return;
      if (encoding === "binary") {
        for (let at = 0; at < data.length; at += 2048) input.current.push({ encoding, data: data.slice(at, at + 2048) });
      } else {
        let chunk = "";
        for (const cp of data) {
          if (chunk.length + cp.length > 2048) { input.current.push({ encoding, data: chunk }); chunk = ""; }
          chunk += cp;
        }
        if (chunk) input.current.push({ encoding, data: chunk });
      }
      if (!inputTimer.current) inputTimer.current = setTimeout(flushInput, 8);
    };
    flushInput = () => {
      inputTimer.current = undefined;
      const id = sessionRef.current;
      if (id && !e2eRef.current?.inline && e2eRef.current?.dc?.readyState !== "open") return; // keep keystrokes queued until the direct channel opens
      const chunks = input.current;
      input.current = [];
      if (id && chunks.length) sendInputBatches(id, chunks);
    };
    sendKeys.current = (data) => queueInput("utf8", data);
    const inputSub = screen.onData((data) => {
      const { ctrl, alt } = mods.current;
      if (ctrl || alt) {
        mods.current = { ctrl: false, alt: false }; setModState(mods.current);
        if (ctrl) data = [...data].map(controlChar).join("");
        if (alt) data = "\x1b" + data;
      }
      queueInput("utf8", data);
    });
    const binaryInputSub = screen.onBinary((data) => queueInput("binary", data));
    const searchSub = searchAddon.onDidChangeResults((result) => setSearchPosition({ index: result.resultIndex, count: result.resultCount }));
    const copyTerminalSelection = async () => {
      try { await navigator.clipboard.writeText(screen.getSelection()); toast("Terminal selection copied"); }
      catch { toast("Clipboard access is unavailable", true); }
    };
    const pasteTerminalClipboard = async () => {
      try { screen.paste(await navigator.clipboard.readText()); }
      catch { toast("Clipboard access is unavailable", true); }
    };
    screen.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || !(event.ctrlKey || event.metaKey) || !event.shiftKey) return true;
      const key = event.key.toLowerCase();
      if (key === "f") {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInput.current?.focus());
        return false;
      }
      if (key === "c" && screen.hasSelection()) {
        event.preventDefault();
        void copyTerminalSelection();
        return false;
      }
      if (key === "v") {
        event.preventDefault();
        void pasteTerminalClipboard();
        return false;
      }
      return true;
    });
    const eventSub = subscribeTerminals((event: TerminalEvent) => {
      if (event.session !== sessionRef.current) return;
      if (event.event === "ready") {
        const e2e = e2eRef.current;
        if (!e2e?.kx || !event.e2e) {
          failSession(event.session, e2e, "This device did not establish the required post-quantum E2E shell session. Update Doroko on the device and try again.");
          return;
        }
        const id = event.session, offer = e2e.kx.offer, answer = event.e2e, kx = e2e.kx;
        void authenticate({ deviceId: devId, deviceName, kind: "terminal", scope: id, offer, answer, auth: (event as { auth?: unknown }).auth, requireSigned: true }).then((o) => {
          if (sessionRef.current !== id || e2eRef.current !== e2e) return null;
          if (!o.ok) throw Object.assign(new Error(o.message), { authFailed: true, changed: o.changed });
          return kx.finish(answer);
        }).then((sess) => {
          if (!sess || sessionRef.current !== id || e2eRef.current !== e2e) return;
          e2e.sess = sess;
          e2e.kx = undefined;
          void startRtc(id, e2e);
        }).catch((error) => {
          if (sessionRef.current !== id) return;
          const message = (error as { authFailed?: boolean }).authFailed
            ? (error as Error).message
            : "The post-quantum E2E shell handshake failed.";
          failSession(id, e2e, message);
          if ((error as { changed?: boolean }).changed) screen.write("[If you reinstalled or reset that device: check its new fingerprint with `doroko fingerprint` there, forget the old key under Account > Device keys, and connect again.]\r\n");
        });
      } else if (event.event === "e2e") {
        const e2e = e2eRef.current;
        if (e2e) receiveEncrypted(event.session, e2e, event, "signal");
      } else if (event.event === "data") {
        failSession(event.session, e2eRef.current, "The device sent shell output outside the encrypted WebRTC channel; the session was closed.");
      } else if (event.event === "exit") {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
        const e2e = e2eRef.current;
        e2eRef.current = null;
        sessionRef.current = ""; setSession(""); setState("closed");
        disposeShellE2E(e2e);
        screen.write(`\r\n[Shell exited with code ${event.code}]\r\n`);
      } else {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
        const e2e = e2eRef.current;
        e2eRef.current = null;
        sessionRef.current = ""; setSession(""); setState("error");
        disposeShellE2E(e2e);
        screen.write(`\r\n[${event.message}]\r\n`);
      }
    });
    return () => {
      observer.disconnect();
      inputSub.dispose();
      binaryInputSub.dispose();
      searchSub.dispose();
      eventSub();
      clearTimeout(inputTimer.current); clearTimeout(resizeTimer.current);
      input.current = [];
      if (sessionRef.current) sendTerminal({ t: "terminal", dev: devId, session: sessionRef.current, action: "close" });
      sessionRef.current = "";
      const e2e = e2eRef.current;
      e2eRef.current = null;
      disposeShellE2E(e2e);
      screen.dispose(); term.current = null; fit.current = null; search.current = null;
    };
  }, [devId]);

  const openShell = () => {
    const screen = term.current;
    if (!screen || sessionRef.current) return;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    screen.clear();
    screen.write(`Connecting to ${deviceName} · ${shellLabel}…\r\n`);
    const e2e: ShellE2E = { kx: initiateKeyExchange(), tx: Promise.resolve(), rx: Promise.resolve() };
    e2eRef.current = e2e;
    sessionRef.current = id; setSession(id); setState("connecting");
    fit.current?.fit();
    void proofFor(devId, "terminal", e2e.kx!.offer).then((client) => {
      if (sessionRef.current !== id) return;
      if (!sendTerminal({ t: "terminal", dev: devId, session: id, action: "open", shell: shellId, cols: termCols(screen.cols), rows: termRows(screen.rows), e2e: e2e.kx!.offer, ...(client ? { client } : {}) })) {
        e2eRef.current = null;
        disposeShellE2E(e2e);
        sessionRef.current = ""; setSession(""); setState("error");
        screen.write("\r\n[Dashboard connection is reconnecting. Try opening the shell again.]\r\n");
      }
    });
  };

  const closeShell = () => {
    const id = sessionRef.current;
    if (!id) return;
    clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
    const e2e = e2eRef.current;
    e2eRef.current = null;
    sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
    disposeShellE2E(e2e);
    sessionRef.current = ""; setSession(""); setState("closed");
    term.current?.write("\r\n[Shell closed]\r\n");
  };

  const pressKey = (key: TerminalKey) => {
    const screen = term.current;
    if (!screen) return;
    if (key.mod) { setMods({ ...mods.current, [key.mod]: !mods.current[key.mod] }); screen.focus(); return; }
    if (key.paste) {
      void navigator.clipboard.readText().then((text) => screen.paste(text), () => toast("Clipboard access is unavailable", true));
      return;
    }
    let data = key.arrow ? (screen.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + key.arrow : key.send!;
    const { ctrl, alt } = mods.current;
    if (ctrl && data.length === 1) data = controlChar(data);
    if (alt) data = "\x1b" + data;
    if (ctrl || alt) setMods({ ctrl: false, alt: false });
    sendKeys.current(data);
    screen.focus();
  };

  const toggleSearch = () => {
    if (searchOpen) {
      search.current?.clearDecorations();
      setSearchQuery("");
      setSearchPosition({ index: -1, count: 0 });
      setSearchOpen(false);
      term.current?.focus();
    } else {
      setSearchOpen(true);
      requestAnimationFrame(() => searchInput.current?.focus());
    }
  };

  const findInTerminal = (value: string, direction: "next" | "previous" = "next") => {
    setSearchQuery(value);
    if (!value) {
      search.current?.clearDecorations();
      setSearchPosition({ index: -1, count: 0 });
      return;
    }
    const options = { incremental: true, decorations: { matchBackground: "#514426", matchBorder: "#8c7135", matchOverviewRuler: "#b08b3a", activeMatchBackground: "#725620", activeMatchBorder: "#e2b957", activeMatchColorOverviewRuler: "#e2b957" } };
    if (direction === "previous") search.current?.findPrevious(value, options);
    else search.current?.findNext(value, options);
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === card.current) await document.exitFullscreen();
      else await card.current?.requestFullscreen();
    } catch { toast("Could not enter fullscreen", true); }
  };

  return <div class="terminal-slot" ref={slot}><div class={"terminal-panel" + (typing ? " is-typing" : "")} ref={card}>
    <div class="terminal-toolbar">
      <div class="terminal-title"><Icon name="terminal" size={17} class="terminal-mark" /><div><b>{shellLabel}</b><span class="faint xs">{deviceName}{session ? " · session " + session.slice(0, 8) : ""}</span></div></div>
      <div class="terminal-toolbar-actions">
        <span class={"terminal-status" + (state === "open" ? " is-open" : state === "error" ? " is-error" : "")}><span class={"terminal-light" + (state === "open" ? " is-open" : state === "error" ? " is-error" : "")} />{state === "open" ? "Connected" : state === "connecting" ? "Connecting" : state === "error" ? "Connection issue" : "Ready"}</span>
        {typing && <IconButton icon="chevron-down" label="Hide the keyboard" onClick={() => { term.current?.blur(); (document.activeElement as HTMLElement | null)?.blur(); }} />}
        <IconButton icon="search" label="Find in terminal history (Ctrl or Command + Shift + F)" aria-pressed={searchOpen} onClick={toggleSearch} />
        <IconButton icon={isFullscreen ? "minimize" : "maximize"} label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"} onClick={toggleFullscreen} />
        {state === "open" ? <Button sm danger onClick={closeShell}>Close</Button> : <Button sm primary disabled={state === "connecting"} onClick={openShell}><Icon name="terminal" size={14} />Open shell</Button>}
      </div>
    </div>
    {searchOpen && <div class="terminal-searchbar">
        <input ref={searchInput} type="search" value={searchQuery} placeholder="Find in terminal" aria-label="Find in terminal" onInput={(event) => findInTerminal((event.currentTarget as HTMLInputElement).value)} onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); findInTerminal(searchQuery, event.shiftKey ? "previous" : "next"); }
          else if (event.key === "Escape") { event.preventDefault(); toggleSearch(); }
        }} />
        <span class="terminal-search-count">{searchQuery ? (searchPosition.count ? (searchPosition.index + 1) + " of " + searchPosition.count : "No matches") : "Search history"}</span>
        <IconButton icon="chevron-up" label="Previous match" onClick={() => findInTerminal(searchQuery, "previous")} disabled={!searchQuery} />
        <IconButton icon="chevron-down" label="Next match" onClick={() => findInTerminal(searchQuery)} disabled={!searchQuery} />
        <IconButton icon="x" label="Close search" onClick={toggleSearch} />
      </div>}
    <div class="terminal-viewport" ref={host} aria-label="Remote shell terminal" />
    <div class="terminal-keys" role="toolbar" aria-label="Special keys">
      {TERMINAL_KEYS.map((key) => <button type="button" key={key.label} class={"terminal-key" + (key.mod && modState[key.mod] ? " is-on" : "") + (key.wide ? " wide" : "")}
        aria-label={key.name ?? key.label} aria-pressed={key.mod ? modState[key.mod] : undefined} disabled={state !== "open"}
        onPointerDown={(event) => event.preventDefault() /* keep focus (and the phone keyboard) on the terminal */} onClick={() => pressKey(key)}>{key.label}</button>)}
    </div>
    <div class="terminal-foot"><span>Ctrl/⌘+Shift+F Find · Ctrl/⌘+Shift+C Copy · Ctrl/⌘+Shift+V Paste</span><span>{state === "open" ? "Direct WebRTC · E2E" : state === "connecting" ? "Encrypted WebRTC setup" : state === "error" ? "Connection issue" : "Ready"}</span></div>
  </div></div>;
}

type TerminalKey = { label: string; name?: string; send?: string; arrow?: "A" | "B" | "C" | "D"; mod?: "ctrl" | "alt"; paste?: boolean; wide?: boolean };
/** Keys a phone keyboard lacks. Ctrl and Alt latch for the next key, typed or tapped (Ctrl then C sends ^C). */
const TERMINAL_KEYS: TerminalKey[] = [
  { label: "Esc", name: "Escape", send: "\x1b", wide: true },
  { label: "Tab", send: "\t", wide: true },
  { label: "Ctrl", mod: "ctrl", wide: true },
  { label: "Alt", mod: "alt", wide: true },
  { label: "←", name: "Left arrow", arrow: "D" },
  { label: "↑", name: "Up arrow", arrow: "A" },
  { label: "↓", name: "Down arrow", arrow: "B" },
  { label: "→", name: "Right arrow", arrow: "C" },
  { label: "^C", name: "Control C (interrupt)", send: "\x03", wide: true },
  { label: "^D", name: "Control D (end of input)", send: "\x04", wide: true },
  { label: "^Z", name: "Control Z", send: "\x1a", wide: true },
  { label: "Home", send: "\x1b[H", wide: true },
  { label: "End", send: "\x1b[F", wide: true },
  { label: "PgUp", name: "Page up", send: "\x1b[5~", wide: true },
  { label: "PgDn", name: "Page down", send: "\x1b[6~", wide: true },
  { label: "|", name: "Pipe", send: "|" },
  { label: "~", name: "Tilde", send: "~" },
  { label: "/", name: "Slash", send: "/" },
  { label: "-", name: "Dash", send: "-" },
  { label: "Paste", paste: true, wide: true },
];

/** Ctrl+key as a terminal sends it: letters and @[\\]^_ map to 0x00–0x1f, ? to DEL, space to NUL. */
function controlChar(ch: string) {
  if (ch.length !== 1) return ch;
  if (ch === "?") return "\x7f";
  if (ch === " ") return "\x00";
  const code = ch.toUpperCase().charCodeAt(0);
  return code >= 64 && code <= 95 ? String.fromCharCode(code - 64) : ch;
}
