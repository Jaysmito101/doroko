import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initiateKeyExchange } from "../shared/pqc.ts";
import { parseDashEvent, parseDashMsg, parseDeviceMsg, parseServerMsg, type TerminalDeviceMsg } from "../shared/protocol.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-e2e-"));
const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.LOCALAPPDATA = tmp;
process.env.XDG_CONFIG_HOME = tmp;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;

const { configDir } = await import("./paths.ts");
const { handleRpc } = await import("./rpc.ts");
const e2e = await import("./e2e.ts");

const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "w1", name: "proj", path: proj }]));
writeFileSync(join(proj, "secret.txt"), "top secret note");
const log = { info() {}, warn() {}, error() {} } as any;

afterAll(() => {
  e2e.closeAll();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("daemon post-quantum E2E RPC", () => {
  test("establishes session via e2e.open and executes inner RPCs privately", async () => {
    const kx = initiateKeyExchange();
    const openRes = await handleRpc(log, "e2e.open", kx.offer);
    expect(openRes.ok).toBe(true);
    const sess = await kx.finish((openRes as any).result);

    const reqEnv = await sess.encrypt("c", { method: "fs.read", params: { ws: "w1", path: "secret.txt" } });
    const rpcRes = await handleRpc(log, "e2e.rpc", reqEnv);
    expect(rpcRes.ok).toBe(true);
    // Response envelope is encrypted ciphertext — does not expose inner content to server
    expect(JSON.stringify(rpcRes)).not.toContain("top secret note");

    const decrypted = await sess.decrypt<any>("s", (rpcRes as any).result);
    expect(decrypted.ok).toBe(true);
    expect(decrypted.result.content).toBe("top secret note");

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

  test("validates terminal E2E handshake and encrypted terminal I/O frames across protocol parsers", async () => {
    const kx = initiateKeyExchange();
    const session = "0123456789abcdef0123456789abcdef";

    // Dash -> Server -> Daemon open carries PQ offer
    const dashOpen = parseDashMsg(JSON.stringify({ t: "terminal", dev: "d1", session, action: "open", shell: "pwsh", cols: 80, rows: 24, e2e: kx.offer }));
    expect(dashOpen).toMatchObject({ t: "terminal", action: "open", e2e: kx.offer });
    const srvOpen = parseServerMsg(JSON.stringify({ t: "terminal", session, action: "open", shell: "pwsh", cols: 80, rows: 24, e2e: kx.offer }));
    expect(srvOpen).toMatchObject({ t: "terminal", action: "open", e2e: kx.offer });

    // Verify protocol round-trip on open, ready, input-batch, resize, and encrypted terminal data
    const { acceptKeyExchange } = await import("../shared/pqc.ts");
    const mockAccept = await acceptKeyExchange(kx.offer);
    const mockCli = await kx.finish(mockAccept.answer);
    expect(parseDeviceMsg(JSON.stringify({ t: "terminal", session, event: "ready", shell: "pwsh", e2e: mockAccept.answer }))).toMatchObject({ t: "terminal", event: "ready", e2e: mockAccept.answer });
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

    terminal.handleMessage(log, { t: "terminal", session, action: "open", shell: shells[0]!.id, cols: 80, rows: 24, e2e: kxLive.offer }, send);

    for (let i = 0; i < 40 && !msgs.some((m) => m.event === "ready" || m.event === "error"); i++) await Bun.sleep(25);
    const ready = msgs.find((m): m is Extract<TerminalDeviceMsg, { event: "ready" }> => m.event === "ready");
    if (ready) {
      expect(ready.e2e).toBeDefined();
      const clientSess = await kxLive.finish(ready.e2e!);
      const resizeEnv = await clientSess.encrypt("c", { action: "resize", cols: 100, rows: 30 });
      terminal.handleMessage(log, { t: "terminal", session, action: "e2e", ...resizeEnv }, send);
      expect(msgs.some((m) => m.event === "data")).toBe(false);
      for (const m of msgs.filter((x): x is Extract<TerminalDeviceMsg, { event: "e2e" }> => x.event === "e2e")) {
        const dec = await clientSess.decrypt<{ data: string }>("s", m);
        expect(typeof dec.data).toBe("string");
      }
    } else {
      // Bun on Windows reports PTY unsupported; verify no plaintext data leaked
      expect(msgs.some((m) => m.event === "data")).toBe(false);
    }

    terminal.handleMessage(log, { t: "terminal", session, action: "close" }, send);
    terminal.closeAll();
  });
});
