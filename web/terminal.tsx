import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { useEffect, useRef, useState } from "preact/hooks";
import { rpc, api, toast, useLoad } from "./api.ts";
import { liveActive, sendTerminal, subscribeTerminals } from "./live.ts";
import { Icon } from "./icons.tsx";
import { Badge, Button, Card, Empty, ErrorBox, Field, Header, IconButton, Notice } from "./ui.tsx";
import type { Device } from "./devices.tsx";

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
      <Card class="terminal-controls">
        {!availableDevices.length && !devices.loading ? <Empty icon="terminal" title="No devices available">Add and enroll a device to open a remote shell.</Empty> : <>
          <div class="terminal-control-grid">
            <Field label="Device" id="terminal-device">
              <select id="terminal-device" value={deviceId} onChange={(event) => setDeviceId((event.currentTarget as HTMLSelectElement).value)} disabled={!availableDevices.length}>
                {availableDevices.map((device) => <option value={device.id} key={device.id}>{device.name} · {device.online ? "Online" : "Offline"}</option>)}
              </select>
            </Field>
            <Field label="Shell" id="terminal-shell" hint={shells.error || (selectedDevice?.online ? "Detected on the selected device." : "Select an online device to detect its shells.")}>
              <select id="terminal-shell" value={shellId} onChange={(event) => setShellId((event.currentTarget as HTMLSelectElement).value)} disabled={!selectedDevice?.online || shells.loading || !shells.data?.length}>
                {shells.loading && <option value="">Detecting shells…</option>}
                {!shells.loading && !shells.data?.length && <option value="">{shells.error ? "Shell detection failed" : "No shell detected"}</option>}
                {shells.data?.map((shell) => <option value={shell.id} key={shell.id}>{shell.label}</option>)}
              </select>
            </Field>
          </div>
          {selectedDevice && !selectedDevice.online && <Notice tone="warn">{selectedDevice.name} is offline. Start the Doroko daemon on that device to connect.</Notice>}
          {shells.error && <ErrorBox msg={shells.error} retry={shells.reload} />}
          {selectedDevice?.online && !shells.loading && !shells.error && !shells.data?.length && <Notice>No supported shell was found in the device account’s PATH.</Notice>}
          <p class="terminal-permissions"><Icon name="info" size={15} /> Commands run as the OS account that runs the Doroko daemon, with that account’s permissions.</p>
        </>}
      </Card>
      {selectedDevice?.online && shellId && <TerminalPanel key={`${deviceId}:${shellId}`} devId={deviceId} deviceName={selectedDevice.name} shellId={shellId} shellLabel={shells.data?.find((shell) => shell.id === shellId)?.label ?? shellId} />}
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
  const input = useRef("");
  const inputTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [session, setSession] = useState("");
  const [state, setState] = useState<"closed" | "connecting" | "open" | "error">("closed");
  const [socketOpen, setSocketOpen] = useState(liveActive());
  const [hasSelection, setHasSelection] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchPosition, setSearchPosition] = useState({ index: -1, count: 0 });
  const [fontSize, setFontSize] = useState(13);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const syncFullscreen = () => setIsFullscreen(document.fullscreenElement === card.current);
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () => document.removeEventListener("fullscreenchange", syncFullscreen);
  }, []);

  useEffect(() => {
    let connected = liveActive();
    const timer = setInterval(() => {
      const next = liveActive();
      if (connected && !next && sessionRef.current) {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = "";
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
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      fontSize,
      lineHeight: 1.25,
      rightClickSelectsWord: true,
      scrollback: 5000,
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
    term.current = screen;
    fit.current = addon;
    search.current = searchAddon;
    const fitScreen = () => {
      try {
        addon.fit();
        const id = sessionRef.current;
        if (id) sendTerminal({ t: "terminal", dev: devId, session: id, action: "resize", cols: screen.cols, rows: screen.rows });
      } catch {}
    };
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer.current);
      resizeTimer.current = setTimeout(fitScreen, 80);
    });
    if (host.current) observer.observe(host.current);
    requestAnimationFrame(fitScreen);

    let flushInput: () => void;
    const sendInputChunks = (id: string, chunks: string[]) => {
      if (sessionRef.current !== id) return;
      const chunk = chunks.shift();
      if (chunk && !sendTerminal({ t: "terminal", dev: devId, session: id, action: "input", data: chunk })) {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = "";
        sessionRef.current = ""; setSession(""); setState("error");
        term.current?.write("\r\n[Could not send input. The remote shell was closed.]\r\n");
        return;
      }
      if (chunks.length) inputTimer.current = setTimeout(() => sendInputChunks(id, chunks), 24);
      else {
        inputTimer.current = undefined;
        if (input.current) inputTimer.current = setTimeout(flushInput, 24);
      }
    };
    flushInput = () => {
      inputTimer.current = undefined;
      const id = sessionRef.current, value = input.current;
      input.current = "";
      if (!id || !value) return;
      const chunks: string[] = [];
      let chunk = "";
      for (const cp of value) {
        if (chunk.length + cp.length > 1024) {
          chunks.push(chunk);
          chunk = "";
        }
        chunk += cp;
      }
      if (chunk) chunks.push(chunk);
      sendInputChunks(id, chunks);
    };
    const inputSub = screen.onData((data) => {
      if (!sessionRef.current) return;
      input.current += data;
      if (!inputTimer.current) inputTimer.current = setTimeout(flushInput, input.current.length >= 1024 ? 0 : 24);
    });
    const selectionSub = screen.onSelectionChange(() => setHasSelection(screen.hasSelection()));
    const searchSub = searchAddon.onDidChangeResults((result) => setSearchPosition({ index: result.resultIndex, count: result.resultCount }));
    screen.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInput.current?.focus());
        return false;
      }
      return true;
    });
    const eventSub = subscribeTerminals((event: TerminalEvent) => {
      if (event.session !== sessionRef.current) return;
      if (event.event === "ready") {
        setState("open");
        screen.focus();
      } else if (event.event === "data") {
        const bytes = Uint8Array.from(atob(event.data), (character) => character.charCodeAt(0));
        screen.write(bytes);
      } else if (event.event === "exit") {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = "";
        sessionRef.current = ""; setSession(""); setState("closed");
        screen.write(`\r\n[Shell exited with code ${event.code}]\r\n`);
      } else {
        clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = "";
        sessionRef.current = ""; setSession(""); setState("error");
        screen.write(`\r\n[${event.message}]\r\n`);
      }
    });
    return () => {
      observer.disconnect();
      inputSub.dispose();
      selectionSub.dispose();
      searchSub.dispose();
      eventSub();
      clearTimeout(inputTimer.current); clearTimeout(resizeTimer.current);
      input.current = "";
      if (sessionRef.current) sendTerminal({ t: "terminal", dev: devId, session: sessionRef.current, action: "close" });
      sessionRef.current = "";
      screen.dispose(); term.current = null; fit.current = null; search.current = null;
    };
  }, [devId]);

  useEffect(() => {
    if (term.current) term.current.options.fontSize = fontSize;
    requestAnimationFrame(() => {
      try {
        fit.current?.fit();
        const screen = term.current, id = sessionRef.current;
        if (screen && id) sendTerminal({ t: "terminal", dev: devId, session: id, action: "resize", cols: screen.cols, rows: screen.rows });
      } catch {}
    });
  }, [fontSize]);

  const openShell = () => {
    const screen = term.current;
    if (!screen || !socketOpen || sessionRef.current) return;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    screen.clear();
    screen.write(`Connecting to ${deviceName} · ${shellLabel}…\r\n`);
    sessionRef.current = id; setSession(id); setState("connecting");
    fit.current?.fit();
    if (!sendTerminal({ t: "terminal", dev: devId, session: id, action: "open", shell: shellId, cols: screen.cols, rows: screen.rows })) {
      sessionRef.current = ""; setSession(""); setState("error");
      screen.write("\r\n[Dashboard connection is reconnecting. Try opening the shell again.]\r\n");
    }
  };

  const closeShell = () => {
    const id = sessionRef.current;
    if (!id) return;
    clearTimeout(inputTimer.current); inputTimer.current = undefined; input.current = "";
    sendTerminal({ t: "terminal", dev: devId, session: id, action: "close" });
    sessionRef.current = ""; setSession(""); setState("closed");
    term.current?.write("\r\n[Shell closed]\r\n");
  };

  const copySelection = async () => {
    const selection = term.current?.getSelection();
    if (!selection) return;
    try { await navigator.clipboard.writeText(selection); toast("Terminal selection copied"); }
    catch { toast("Could not copy terminal selection", true); }
  };

  const pasteClipboard = async () => {
    try {
      const value = await navigator.clipboard.readText();
      if (value) term.current?.paste(value);
      term.current?.focus();
    } catch { toast("Clipboard access is unavailable", true); }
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

  const changeFontSize = (delta: number) => setFontSize((size) => Math.max(10, Math.min(22, size + delta)));

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement === card.current) await document.exitFullscreen();
      else await card.current?.requestFullscreen();
    } catch { toast("Could not enter fullscreen", true); }
  };

  return <Card class="terminal-card" ref={card}>
    <div class="terminal-toolbar">
      <div class="terminal-title"><span class={"terminal-light" + (state === "open" ? " is-open" : state === "error" ? " is-error" : "")} /><div><b>{deviceName}</b><span class="faint xs">{shellLabel}{session ? ` · session ${session.slice(0, 8)}` : " · not connected"}</span></div></div>
      <div class="cluster"><Badge tone={state === "open" ? "ok" : state === "error" ? "danger" : "neutral"}>{state === "open" ? "Connected" : state === "connecting" ? "Connecting" : state === "error" ? "Connection issue" : "Closed"}</Badge>{state === "open" ? <Button sm danger onClick={closeShell}>Close shell</Button> : <Button sm primary disabled={!socketOpen || state === "connecting"} onClick={openShell}><Icon name="terminal" size={14} />Open shell</Button>}</div>
    </div>
    {!socketOpen && <Notice tone="warn">Dashboard connection lost. The server closes remote shells when this connection drops.</Notice>}
    <div class="terminal-toolrow">
      <div class="terminal-toolgroup">
        <Button sm ghost icon="search" onClick={toggleSearch} aria-pressed={searchOpen}>Find</Button>
        <IconButton icon="copy" label="Copy selected terminal text" onClick={copySelection} disabled={!hasSelection} />
        <IconButton icon="paste" label="Paste clipboard into terminal" onClick={pasteClipboard} disabled={state !== "open"} />
        <Button sm ghost icon="minus" title="Decrease terminal text size" aria-label="Decrease terminal text size" onClick={() => changeFontSize(-1)} disabled={fontSize <= 10} />
        <span class="terminal-font-size" aria-label={"Terminal text size " + fontSize}>{fontSize}px</span>
        <Button sm ghost icon="plus" title="Increase terminal text size" aria-label="Increase terminal text size" onClick={() => changeFontSize(1)} disabled={fontSize >= 22} />
        <Button sm ghost icon="trash" onClick={() => { term.current?.clear(); term.current?.focus(); }}>Clear</Button>
      </div>
      {searchOpen && <div class="terminal-search">
        <input ref={searchInput} type="search" value={searchQuery} placeholder="Find in terminal" aria-label="Find in terminal" onInput={(event) => findInTerminal((event.currentTarget as HTMLInputElement).value)} onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); findInTerminal(searchQuery, event.shiftKey ? "previous" : "next"); }
          else if (event.key === "Escape") { event.preventDefault(); toggleSearch(); }
        }} />
        <span class="terminal-search-count">{searchQuery ? (searchPosition.count ? (searchPosition.index + 1) + " of " + searchPosition.count : "No matches") : "Search history"}</span>
        <IconButton icon="chevron-up" label="Previous match" onClick={() => findInTerminal(searchQuery, "previous")} disabled={!searchQuery} />
        <IconButton icon="chevron-down" label="Next match" onClick={() => findInTerminal(searchQuery)} disabled={!searchQuery} />
        <IconButton icon="x" label="Close search" onClick={toggleSearch} />
      </div>}
      <IconButton icon={isFullscreen ? "minimize" : "maximize"} label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"} onClick={toggleFullscreen} />
    </div>
    <div class="terminal-viewport" ref={host} aria-label="Remote shell terminal" />
    <div class="terminal-foot"><span>Interactive shell · input and output are not saved to logs · Ctrl+F to find</span><span>{socketOpen ? "Live connection" : "Reconnecting…"}</span></div>
  </Card>;
}
