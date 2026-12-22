import { afterAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignalFn } from "./p2p.ts";

const tmp = mkdtempSync(join(tmpdir(), "doroko-p2p-"));
const saved = {
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DOROKO_P2P_NO_STUN: process.env.DOROKO_P2P_NO_STUN,
};
process.env.LOCALAPPDATA = tmp;
process.env.XDG_CONFIG_HOME = tmp;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
process.env.DOROKO_P2P_NO_STUN = "1";

const { configDir } = await import("./paths.ts");
const p2p = await import("./p2p.ts");
const uplink = await import("./uplink.ts");

const remoteWs = join(tmp, "remote-ws");
const localWs = join(tmp, "local-ws");
mkdirSync(join(remoteWs, "nested"), { recursive: true });
mkdirSync(localWs, { recursive: true });
mkdirSync(configDir(), { recursive: true });
writeFileSync(join(configDir(), "workspaces.json"), JSON.stringify([{ id: "ws1", name: "proj", path: remoteWs }]));

const log = { info() {}, warn() {}, error() {} } as any;

afterAll(() => {
  p2p.closeAll();
  uplink.connect(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete (process.env as any)[k];
    else (process.env as any)[k] = v;
  }
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
});

describe("P2P WebRTC DataChannel workspace transfers", () => {
  test("executes tree/find/read and streams large files directly over WebRTC DataChannel with SHA-256 verification", async () => {
    const bigPayload = randomBytes(512 * 1024); // 512 KiB multi-chunk binary payload
    const bigHash = createHash("sha256").update(bigPayload).digest("hex");
    writeFileSync(join(remoteWs, "nested", "artifact.bin"), bigPayload);
    writeFileSync(join(remoteWs, "notes.txt"), "line1\nline2\nline3\nline4\n");
    writeFileSync(join(remoteWs, ".env"), "SECRET=12345");

    const loopbackSignal: SignalFn = async (_dev, offerSdp) => p2p.handleOffer(log, offerSdp);

    const listed = await p2p.remoteQuery<any>("peer-a", { op: "tree", ws: "proj", path: "nested" }, { logger: log, signal: loopbackSignal });
    expect(listed.transport).toBe("p2p");
    expect(listed.data.entries.map((e: any) => e.name)).toEqual(["artifact.bin"]);

    const found = await p2p.remoteQuery<any>("peer-a", { op: "find", ws: "ws1", q: "artifact" }, { logger: log, signal: loopbackSignal });
    expect(found.transport).toBe("p2p");
    expect(found.data.results).toEqual(["nested/artifact.bin"]);

    const lines = await p2p.remoteQuery<any>("peer-a", { op: "read", ws: "proj", path: "notes.txt", from: 2, lines: 2 }, { logger: log, signal: loopbackSignal });
    expect(lines.transport).toBe("p2p");
    expect(lines.data).toMatchObject({ from: 2, to: 3, totalLines: 5, truncated: true, content: "line2\nline3" });

    // Pull 512 KiB file over P2P DataChannel reusing cached peer tunnel
    const dest = join(localWs, "pulled.bin");
    const pulled = await p2p.remotePullFile("peer-a", "proj", "nested/artifact.bin", dest, { logger: log, signal: loopbackSignal });
    expect(pulled.transport).toBe("p2p");
    expect(pulled.bytes).toBe(bigPayload.length);
    expect(pulled.sha256).toBe(bigHash);
    expect(readFileSync(dest).equals(bigPayload)).toBe(true);
    expect(p2p.status().outgoing.length).toBeGreaterThanOrEqual(1);

    // Secret files remain strictly blocked even over P2P
    // (captured with .then, not expect().rejects: under Bun 1.3 that matcher never settles on this promise, though it rejects at once)
    const refused = await p2p.remotePullFile("peer-a", "proj", ".env", join(localWs, "stolen.env"), { logger: log, signal: loopbackSignal, relayFallback: false })
      .then(() => null, (e: Error) => e);
    expect(refused?.message).toMatch(/protected/);
    expect(existsSync(join(localWs, "stolen.env"))).toBe(false);

    p2p.closeAll();
    expect(p2p.status().outgoing).toEqual([]);
  });

  test("falls back to a chunked transfer over the encrypted device channel when direct P2P signaling fails", async () => {
    const data = randomBytes(96 * 1024);
    const dataHash = createHash("sha256").update(data).digest("hex");
    writeFileSync(join(remoteWs, "bundle.dat"), data);

    // The fallback goes over the encrypted device-to-device channel: stand in for it (the other device answers like daemon/peerhandlers.ts)
    const { _setNode } = await import("./peerruntime.ts");
    const { PEER_FS_CHUNK } = await import("../shared/peerops.ts");
    let pieces = 0;
    _setNode({ connect: async () => ({ call: async (op: any) => { expect(op).toMatchObject({ op: "query", q: "fs" }); pieces++; return p2p.executeRemoteFs(op.fs, PEER_FS_CHUNK); } }) } as any);

    const failingSignal: SignalFn = async () => { throw new Error("UDP blocked by corporate firewall"); };
    const dest = join(localWs, "relayed.dat");
    const res = await p2p.remotePullFile("peer-b", "proj", "bundle.dat", dest, { logger: log, signal: failingSignal });
    expect(res.transport).toBe("relay");
    expect(res.fallbackReason).toContain("UDP blocked");
    expect(res.bytes).toBe(data.length);
    expect(res.sha256).toBe(dataHash);
    expect(readFileSync(dest).equals(data)).toBe(true);
    expect(pieces).toBeGreaterThan(0);
    _setNode(null);
  });
});
