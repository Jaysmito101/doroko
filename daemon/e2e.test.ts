import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RTCPeerConnection } from "werift";
import { acceptKeyExchange, initiateKeyExchange } from "../shared/pqc.ts";
import { parseDashEvent, parseDashMsg, parseDeviceMsg, parseServerMsg, validDataChannelSdp, type TerminalDeviceMsg } from "../shared/protocol.ts";
import { ShellRtcConnection, setLocalAndGather } from "./shellrtc.ts";
import { RPC_CHANNEL, Reassembler, toFrames } from "../shared/rtcrpc.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-e2e-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, DOROKO_P2P_NO_STUN: process.env.DOROKO_P2P_NO_STUN };
process.env.LOCALAPPDATA = tmp;
process.env.XDG_CONFIG_HOME = tmp;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;

const { configDir } = await import("./paths.ts");
const { handleRpc } = await import("./rpc.ts");
const e2e = await import("./e2e.ts");
const acct = await (await import("./testaccount.ts")).authorizeTestDevice("d1"); // every session needs an authorized device and a trusted browser

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "proj", path: proj }]));
writeFileSync(join(proj, "secret.txt"), "top secret note");
const log = { info() {}, warn() {}, error() {} } as any;

afterAll(async () => {
  e2e.closeAll();
  (await import("./rtcrpc.ts")).closeAll();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

async function waitFor(check: () => boolean, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (!check() && Date.now() < until) await Bun.sleep(20);
  expect(check()).toBe(true);
}

describe("daemon post-quantum E2E RPC", () => {
  test("establishes session via e2e.open and executes inner RPCs privately", async () => {
    const kx = initiateKeyExchange();
    expect((await handleRpc(log, "e2e.open", kx.offer)).ok).toBe(false); // no proof: refused
    const openRes = await handleRpc(log, "e2e.open", { ...kx.offer, client: acct.proof("rpc", kx.offer) });
    expect(openRes.ok).toBe(true);
    const sess = await kx.finish((openRes as any).result);

    const reqEnv = await sess.encrypt("c", { method: "fs.read", params: { ws: "w1", path: "secret.txt" } });
    const rpcRes = await handleRpc(log, "e2e.rpc", reqEnv);
    expect(rpcRes.ok).toBe(true);
    // Response envelope is encrypted ciphertext — does not expose inner content to server
    expect(JSON.stringify(rpcRes)).not.toContain("top secret note");

    const decrypted = await sess.decrypt<any>("s", (rpcRes as any).result);
    expect(decrypted.ok).toBe(false); // the server negotiates; it does not carry requests: they go over the direct channel
    expect(decrypted.error).toBe("use the direct connection");

    // the direct channel: set up inside the E2E session, then requests over WebRTC, each answered once even when resent
    const pc = new RTCPeerConnection({ iceServers: [] });
    const dc = pc.createDataChannel(RPC_CHANNEL, { ordered: true });
    await setLocalAndGather(pc, await pc.createOffer(), false);
    const rkx = initiateKeyExchange();
    const openEnv = await sess.encrypt("c", { method: "rtc.open", params: { sdp: pc.localDescription!.sdp, offer: rkx.offer, client: "test-client-1", ice: [] } });
    // it may arrive twice (by a relay and by the server): acted on once, and both get the one answer
    const [first, second] = await Promise.all([handleRpc(log, "e2e.rpc", openEnv), handleRpc(log, "e2e.rpc", Object.fromEntries(Object.entries(openEnv).reverse()))]) as any[];
    expect(second).toEqual(first);
    const opened = await sess.decrypt<any>("s", first.result);
    expect(opened.ok).toBe(true);
    expect(JSON.stringify(opened.result)).not.toContain("top secret");
    const rs = await rkx.finish(opened.result.answer);
    await pc.setRemoteDescription({ type: "answer", sdp: opened.result.sdp });
    await waitFor(() => dc.readyState === "open");
    const asm = new Reassembler(), replies: any[] = [];
    let rx: Promise<void> = Promise.resolve(), frame = 0;
    dc.onMessage.subscribe((raw) => {
      const whole = asm.add(typeof raw === "string" ? raw : Buffer.from(raw as Uint8Array).toString("utf8"));
      if (typeof whole === "string" && whole !== "bad") rx = rx.then(async () => { const m = await rs.decrypt<any>("s", JSON.parse(whole)); if (m.id || m.result?.terminal) replies.push(m); }); // hints (devices it reaches, notifications) come on their own
    });
    const ask = async (id: string, method: string, params: unknown) => { for (const f of toFrames(JSON.stringify(await rs.encrypt("c", { id, method, params })), frame++)) dc.send(f); };
    await ask("req-read-0001", "fs.read", { ws: "w1", path: "secret.txt" });
    await waitFor(() => replies.length === 1);
    expect(replies[0]).toMatchObject({ id: "req-read-0001", ok: true });
    expect(replies[0].result.content).toBe("top secret note");
    writeFileSync(join(proj, "secret.txt"), "changed since");
    await ask("req-read-0001", "fs.read", { ws: "w1", path: "secret.txt" }); // resent after a "dropped" connection
    await waitFor(() => replies.length === 2);
    expect(replies[1].result.content).toBe("top secret note"); // the remembered answer, not a second run
    await ask("req-peer-0001", "peer.rpc", {});
    await waitFor(() => replies.length === 3);
    expect(replies[2]).toMatchObject({ ok: false });
    writeFileSync(join(proj, "secret.txt"), "top secret note");
    await ask("req-list-0001", "inbox.list", {});
    await waitFor(() => replies.length === 4);
    expect(replies[3]).toMatchObject({ ok: true, result: [] });
    expect((await handleRpc(log, "inbox.list", {})).ok).toBe(false);
    for (const shell of ["browser", "bash"]) {
      const session = "test-session-000" + shell;
      const offer = initiateKeyExchange().offer;
      const request = { t: "terminal", session, action: "open", shell, cols: 80, rows: 24,
        e2e: offer, client: acct.proof("terminal", offer) };
      await ask("req-open-" + shell, "terminal.signal", request);
      await waitFor(() => replies.some(r => r.result?.terminal?.session === session));
      // The default policy disables both. A device error returns over the encrypted channel.
      expect(replies.find(r => r.result?.terminal?.session === session).result.terminal.event).toBe("error");
    }
    pc.close();
    // rtc.open is refused outside an E2E session (the server cannot open a channel on its own)
    expect((await handleRpc(log, "rtc.open", { sdp: "x", offer: rkx.offer, client: "test-client-1" })).ok).toBe(false);

    // Nested e2e.rpc is refused
    const nested = await sess.encrypt("c", { method: "e2e.rpc", params: reqEnv });
    const nestedRes = await handleRpc(log, "e2e.rpc", nested);
    expect(nestedRes.ok).toBe(false);

    // closeAll invalidates active sessions cleanly
    e2e.closeAll();
    const afterClose = await handleRpc(log, "e2e.rpc", await sess.encrypt("c", { method: "ws.list", params: {} }));
    expect(afterClose.ok).toBe(false);
    expect((afterClose as any).error).toContain("unknown e2e session");
  });

  test("validates terminal E2E handshake and encrypted terminal wire envelopes", async () => {
    const kx = initiateKeyExchange();
    const session = "0123456789abcdef0123456789abcdef";

    // Dash -> Server -> Daemon open carries PQ offer
    const dashOpen = parseDashMsg(JSON.stringify({ t: "terminal", dev: "d1", session, action: "open", shell: "pwsh", cols: 80, rows: 24, e2e: kx.offer }));
    expect(dashOpen).toMatchObject({ t: "terminal", action: "open", e2e: kx.offer });
    expect(parseDashMsg(JSON.stringify({ t: "terminal", dev: "d1", session, action: "open", shell: "pwsh", cols: 80, rows: 24 }))).toBeNull();
    const srvOpen = parseServerMsg(JSON.stringify({ t: "terminal", session, action: "open", shell: "pwsh", cols: 80, rows: 24, e2e: kx.offer }));
    expect(srvOpen).toMatchObject({ t: "terminal", action: "open", e2e: kx.offer });
    expect(parseServerMsg(JSON.stringify({ t: "terminal", session, action: "open", shell: "pwsh", cols: 80, rows: 24 }))).toBeNull();

    // Verify protocol round-trip on open, ready, input-batch, resize, and encrypted terminal data
    const { acceptKeyExchange } = await import("../shared/pqc.ts");
    const mockAccept = await acceptKeyExchange(kx.offer);
    const mockCli = await kx.finish(mockAccept.answer);
    expect(parseDeviceMsg(JSON.stringify({ t: "terminal", session, event: "ready", shell: "pwsh", e2e: mockAccept.answer }))).toMatchObject({ t: "terminal", event: "ready", e2e: mockAccept.answer });
    expect(parseDeviceMsg(JSON.stringify({ t: "terminal", session, event: "ready", shell: "pwsh" }))).toBeNull();
    expect(parseDashEvent(JSON.stringify({ t: "terminal", session, event: "ready", shell: "pwsh" }))).toBeNull();
    const inEnv = await mockCli.encrypt("c", { action: "input-batch", chunks: [{ encoding: "utf8", data: "ls\n" }] });
    expect(parseDashMsg(JSON.stringify({ t: "terminal", dev: "d1", session, action: "e2e", ...inEnv }))).toMatchObject({ action: "e2e", sid: inEnv.sid });
    const outEnv = await mockAccept.session.encrypt("s", { data: Buffer.from("hello").toString("base64") });
    expect(parseDashEvent(JSON.stringify({ t: "terminal", session, event: "e2e", ...outEnv }))).toMatchObject({ t: "terminal", event: "e2e", sid: outEnv.sid });
    expect(Buffer.from((await mockCli.decrypt<{ data: string }>("s", outEnv)).data, "base64").toString("utf8")).toBe("hello");

    const terminal = await import("./terminal.ts");
    const policyFile = join(configDir(), "policy.json");
    writeFileSync(policyFile, JSON.stringify({ terminal: { enabled: true } }));

    const kxLive = initiateKeyExchange();
    const msgs: TerminalDeviceMsg[] = [];
    const send = (m: TerminalDeviceMsg) => msgs.push(m);
    const shells = terminal.listShells();
    expect(shells.length).toBeGreaterThan(0);

    terminal.handleMessage(log, { t: "terminal", session, action: "open", shell: shells[0]!.id, cols: 80, rows: 24, e2e: kxLive.offer, client: acct.proof("terminal", kxLive.offer) }, send);

    for (let i = 0; i < 40 && !msgs.some((m) => m.event === "ready" || m.event === "error"); i++) await Bun.sleep(25);
    const ready = msgs.find((m): m is Extract<TerminalDeviceMsg, { event: "ready" }> => m.event === "ready");
    if (ready) {
      expect(ready.e2e).toBeDefined();
      expect(msgs.some((m) => m.event === "data")).toBe(false);
    } else {
      // Bun on Windows reports PTY unsupported; verify no plaintext data leaked
      expect(msgs.some((m) => m.event === "data")).toBe(false);
      const error = msgs.find((m): m is Extract<TerminalDeviceMsg, { event: "error" }> => m.event === "error");
      expect(error?.message).toContain("does not support interactive terminals");
    }

    terminal.handleMessage(log, { t: "terminal", session, action: "close" }, send);
    terminal.closeAll();
  });
});

describe("direct encrypted shell WebRTC transport", () => {
  test("negotiates a DataChannel and carries only post-quantum sealed frames", async () => {
    const priorNoStun = process.env.DOROKO_P2P_NO_STUN;
    process.env.DOROKO_P2P_NO_STUN = "1";
    const kx = initiateKeyExchange();
    const { answer, session: deviceSession } = await acceptKeyExchange(kx.offer);
    const browserSession = await kx.finish(answer);
    let gotOpen!: () => void;
    const opened = new Promise<void>((resolve) => { gotOpen = resolve; });
    const received: unknown[] = [];
    const rtc = new ShellRtcConnection({
      onOpen: gotOpen,
      onMessage: (raw) => received.push(raw),
      onClose: () => {},
      onFailure: () => {},
    });
    const peer = new RTCPeerConnection({ iceServers: [] });
    const dc = peer.createDataChannel("doroko-shell", { ordered: true });
    const fromDevice: string[] = [];
    dc.onMessage.subscribe((raw) => { if (typeof raw === "string") fromDevice.push(raw); });
    try {
      await peer.setLocalDescription(await peer.createOffer());
      const offer = peer.localDescription?.sdp;
      expect(validDataChannelSdp(offer)).toBe(true);
      const answerSdp = await rtc.answer(offer!);
      expect(validDataChannelSdp(answerSdp)).toBe(true);
      await peer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await Promise.race([opened, Bun.sleep(10_000).then(() => { throw new Error("DataChannel did not open"); })]);
      expect(rtc.isOpen).toBe(true);

      const command = "echo encrypted-input";
      const inputEnv = await browserSession.encrypt("c", { k: "input-batch", chunks: [{ encoding: "utf8", data: command }] });
      dc.send(JSON.stringify(inputEnv));
      await waitFor(() => received.length > 0);
      const rawInput = received[0];
      expect(typeof rawInput).toBe("string");
      expect(String(rawInput)).not.toContain(command);
      const input = await deviceSession.decrypt<any>("c", JSON.parse(String(rawInput)));
      expect(input).toEqual({ k: "input-batch", chunks: [{ encoding: "utf8", data: command }] });

      const outputText = "encrypted-output";
      const outputEnv = await deviceSession.encrypt("s", { k: "output", data: Buffer.from(outputText).toString("base64") });
      expect(rtc.send(JSON.stringify(outputEnv))).toBe(true);
      await waitFor(() => fromDevice.length > 0);
      expect(fromDevice[0]).not.toContain(outputText);
      const output = await browserSession.decrypt<any>("s", JSON.parse(fromDevice[0]!));
      expect(Buffer.from(output.data, "base64").toString()).toBe(outputText);
    } finally {
      rtc.close();
      peer.close();
      if (priorNoStun === undefined) delete process.env.DOROKO_P2P_NO_STUN;
      else process.env.DOROKO_P2P_NO_STUN = priorNoStun;
    }
  });
});
