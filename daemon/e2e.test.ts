import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initiateKeyExchange } from "../shared/pqc.ts";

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
});
