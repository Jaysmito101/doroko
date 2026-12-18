import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { useEffect, useRef, useState } from "preact/hooks";
import { rpc, api, toast, useLoad } from "./api.ts";
import { termCols, termRows } from "../shared/protocol.ts";
import { liveActive, sendTerminal, subscribeTerminals } from "./live.ts";
import { Icon } from "./icons.tsx";
import { Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice, Select } from "./ui.tsx";
import type { Device } from "./devices.tsx";
import { pqE2eOn } from "./prefs.ts";
import { initiateKeyExchange, type PqSession } from "../shared/pqc.ts";
import { authenticate } from "./devicekeys.ts";
import type { TerminalInputChunk } from "../shared/protocol.ts";

type Shell = { id: string; label: string };
type TerminalEvent = Parameters<Parameters<typeof subscribeTerminals>[0]>[0];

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
      {selectedDevice?.online && shellId && <TerminalPanel key={`${deviceId}:${shellId}`} devId={deviceId} deviceName={selectedDevice.name} shellId={shellId} shellLabel={shells.data?.find((shell) => shell.id === shellId)?.label ?? shellId} />}
      {selectedDevice?.online && !shellId && !shells.loading && !!shells.data?.length && <div class="terminal-placeholder">Choose a detected shell to open an interactive session.</div>}
      </Card>
    </div>
  </>;
}

function TerminalPanel({ devId, deviceName, shellId, shellLabel }: { devId: string; deviceName: string; shellId: string; shellLabel: string }) {
  const card = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const sessionRef = useRef("");
  const e2eRef = useRef<{ kx?: ReturnType<typeof initiateKeyExchange>; sess?: PqSession; tx: Promise<void>; rx: Promise<void> } | null>(null);
  const input = useRef<TerminalInputChunk[]>([]);
  const inputTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [session, setSession] = useState("");
  const [state, setState] = useState<"closed" | "connecting" | "open" | "error">("closed");
  const [socketOpen, setSocketOpen] = useState(liveActive());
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
    let connected = liveActive();
    const timer = setInterval(() => {
      const next = liveActive();
      if (connected && !next && sessionRef.current) {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
        sessionRef.current = ""; setSession(""); setState("error");
        term.current?.write("\r\n[Dashboard connection lost. The remote shell was closed.]\r\n");
      }
      connected = next;
      setSocketOpen(next);
    }, 500);
    return () => clearInterval(timer);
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
    const sendShellControl = (id: string, inner: { action: "resize"; cols: number; rows: number } | { action: "input-batch"; chunks: TerminalInputChunk[] }) => {
      const e2e = e2eRef.current;
      if (!e2e) return sendTerminal({ t: "terminal", dev: devId, session: id, ...inner });
      if (!e2e.sess) return true; // wait until E2E key exchange completes before sending input/resize
      const sess = e2e.sess;
      e2e.tx = e2e.tx.then(async () => {
        if (sessionRef.current !== id || e2eRef.current?.sess !== sess) return;
        try {
          const env = await sess.encrypt("c", inner);
          if (sessionRef.current === id) sendTerminal({ t: "terminal", dev: devId, session: id, action: "e2e", ...env });
        } catch {
          stopOnInputError();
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
      clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
      e2eRef.current = null;
      sessionRef.current = ""; setSession(""); setState("error");
      screen.write("\r\n[Could not send input. The remote shell was closed.]\r\n");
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
      const id = sessionRef.current, chunks = input.current;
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
      const writeB64 = (b64: string) => {
        const text = atob(b64);
        const bytes = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
        screen.write(bytes);
      };
      if (event.event === "ready") {
        const e2e = e2eRef.current;
        if (e2e?.kx) {
          if (!event.e2e) {
            clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
            sendTerminal({ t: "terminal", dev: devId, session: event.session, action: "close" });
            e2eRef.current = null; sessionRef.current = ""; setSession(""); setState("error");
            screen.write("\r\n[Update this device daemon for post-quantum E2E shell encryption, or turn off Encrypted dashboard in Account.]\r\n");
            return;
          }
          const id = event.session, offer = e2e.kx.offer, answer = event.e2e;
          // the device must prove it is the device (a server relaying the exchange could otherwise be in the middle): its signed handshake, checked against the key this browser remembers
          void authenticate({ deviceId: devId, deviceName, kind: "terminal", scope: id, offer, answer, auth: (event as { auth?: unknown }).auth }).then((o) => {
            if (sessionRef.current !== id || e2eRef.current !== e2e) return null;
            if (!o.ok) throw Object.assign(new Error(o.message), { authFailed: true, changed: o.changed });
            if (!o.verified) screen.write("\r\n[This device did not authenticate itself (older Doroko). The session is encrypted, but a server in the middle cannot be ruled out: update Doroko on the device.]\r\n");
            return e2e.kx!.finish(answer);
          }).then((sess) => {
            if (!sess || sessionRef.current !== id || e2eRef.current !== e2e) return;
            e2e.sess = sess;
            e2e.kx = undefined;
            setState("open");
            fitScreen();
            screen.focus();
          }).catch((error) => {
            if (sessionRef.current !== id) return;
            sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
            e2eRef.current = null; sessionRef.current = ""; setSession(""); setState("error");
            if ((error as { authFailed?: boolean }).authFailed) {
              screen.write(`\r\n[${(error as Error).message}]\r\n`);
              if ((error as { changed?: boolean }).changed) screen.write("[If you reinstalled or reset that device: check its new fingerprint with `doroko fingerprint` there, forget the old key under Account > Device keys, and connect again.]\r\n");
            } else screen.write("\r\n[Post-quantum E2E shell handshake failed.]\r\n");
          });
          return;
        }
        setState("open");
        screen.focus();
      } else if (event.event === "e2e") {
        const e2e = e2eRef.current;
        if (!e2e) return;
        const id = event.session;
        e2e.rx = e2e.rx.then(async () => {
          if (sessionRef.current !== id || !e2e.sess) return;
          try {
            const inner = await e2e.sess.decrypt<{ data?: unknown }>("s", { sid: event.sid, seq: event.seq, iv: event.iv, ct: event.ct });
            if (typeof inner?.data === "string") writeB64(inner.data);
          } catch {
            sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
            e2eRef.current = null; sessionRef.current = ""; setSession(""); setState("error");
            screen.write("\r\n[Invalid encrypted terminal frame; session closed.]\r\n");
          }
        });
      } else if (event.event === "data") {
        if (e2eRef.current) return; // refuse plaintext output on an encrypted shell
        writeB64(event.data);
      } else if (event.event === "exit") {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
        e2eRef.current = null;
        sessionRef.current = ""; setSession(""); setState("closed");
        screen.write(`\r\n[Shell exited with code ${event.code}]\r\n`);
      } else {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
        e2eRef.current = null;
        sessionRef.current = ""; setSession(""); setState("error");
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
      screen.dispose(); term.current = null; fit.current = null; search.current = null;
    };
  }, [devId]);

  const openShell = () => {
    const screen = term.current;
    if (!screen || !socketOpen || sessionRef.current) return;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    screen.clear();
    screen.write(`Connecting to ${deviceName} · ${shellLabel}…\r\n`);
    const e2e = pqE2eOn() ? { kx: initiateKeyExchange(), tx: Promise.resolve(), rx: Promise.resolve() } : null;
    e2eRef.current = e2e;
    sessionRef.current = id; setSession(id); setState("connecting");
    fit.current?.fit();
    if (!sendTerminal({ t: "terminal", dev: devId, session: id, action: "open", shell: shellId, cols: termCols(screen.cols), rows: termRows(screen.rows), ...(e2e?.kx ? { e2e: e2e.kx.offer } : {}) })) {
      e2eRef.current = null;
      sessionRef.current = ""; setSession(""); setState("error");
      screen.write("\r\n[Dashboard connection is reconnecting. Try opening the shell again.]\r\n");
    }
  };

  const closeShell = () => {
    const id = sessionRef.current;
    if (!id) return;
    clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = [];
    e2eRef.current = null;
    sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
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
        {state === "open" ? <Button sm danger onClick={closeShell}>Close</Button> : <Button sm primary disabled={!socketOpen || state === "connecting"} onClick={openShell}><Icon name="terminal" size={14} />Open shell</Button>}
      </div>
    </div>
    {!socketOpen && <Notice tone="warn">Dashboard connection lost. The server closes remote shells when this connection drops.</Notice>}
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
    <div class="terminal-foot"><span>Ctrl/⌘+Shift+F Find · Ctrl/⌘+Shift+C Copy · Ctrl/⌘+Shift+V Paste</span><span>{socketOpen ? "WebSocket live" : "Reconnecting…"}</span></div>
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
