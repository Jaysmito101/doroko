import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { useEffect, useRef, useState } from "preact/hooks";
import { rpc, api, useLoad } from "./api.ts";
import { liveActive, sendTerminal, subscribeTerminals } from "./live.ts";
import { Icon } from "./icons.tsx";
import { Badge, Button, Card, Empty, ErrorBox, Field, Header, Notice } from "./ui.tsx";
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
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const sessionRef = useRef("");
  const input = useRef("");
  const inputTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [session, setSession] = useState("");
  const [state, setState] = useState<"closed" | "connecting" | "open" | "error">("closed");
  const [socketOpen, setSocketOpen] = useState(liveActive());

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
      fontSize: 13,
      scrollback: 5000,
      theme: { background: "#0c0e11", foreground: "#e8eaf0", cursor: "#9aabff", selectionBackground: "#34415f", black: "#14171b", red: "#ff7279", green: "#5bd39a", yellow: "#f1c66d", blue: "#829bff", magenta: "#c59bff", cyan: "#72d6dd", white: "#e8eaf0", brightBlack: "#707783", brightRed: "#ff9298", brightGreen: "#7de0ad", brightYellow: "#f7d58d", brightBlue: "#a4b4ff", brightMagenta: "#d4b5ff", brightCyan: "#98e2e6", brightWhite: "#ffffff" },
    });
    const addon = new FitAddon();
    screen.loadAddon(addon);
    screen.open(host.current!);
    term.current = screen;
    fit.current = addon;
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
      eventSub();
      clearTimeout(inputTimer.current); clearTimeout(resizeTimer.current);
      input.current = "";
      if (sessionRef.current) sendTerminal({ t: "terminal", dev: devId, session: sessionRef.current, action: "close" });
      sessionRef.current = "";
      screen.dispose(); term.current = null; fit.current = null;
    };
  }, [devId]);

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

  return <Card class="terminal-card">
    <div class="terminal-toolbar">
      <div class="terminal-title"><span class={"terminal-light" + (state === "open" ? " is-open" : state === "error" ? " is-error" : "")} /><div><b>{deviceName}</b><span class="faint xs">{shellLabel}{session ? ` · session ${session.slice(0, 8)}` : " · not connected"}</span></div></div>
      <div class="cluster"><Badge tone={state === "open" ? "ok" : state === "error" ? "danger" : "neutral"}>{state === "open" ? "Connected" : state === "connecting" ? "Connecting" : state === "error" ? "Connection issue" : "Closed"}</Badge>{state === "open" ? <Button sm danger onClick={closeShell}>Close shell</Button> : <Button sm primary disabled={!socketOpen || state === "connecting"} onClick={openShell}><Icon name="terminal" size={14} />Open shell</Button>}</div>
    </div>
    {!socketOpen && <Notice tone="warn">Dashboard connection lost. The server closes remote shells when this connection drops.</Notice>}
    <div class="terminal-viewport" ref={host} aria-label="Remote shell terminal" />
    <div class="terminal-foot"><span>Interactive shell · input and output are not saved to logs</span><span>{socketOpen ? "Live connection" : "Reconnecting…"}</span></div>
  </Card>;
}
