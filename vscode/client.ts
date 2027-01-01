// The editor's end of the pipe (shared/editor.ts). Knows nothing of VS Code, so it can be tested by itself.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { editorCode, editorText, EDITOR_VERSION, parseHello, type Auth, type Hello } from "../shared/editor.ts";

export type Key = { x: string; d: string };
export const newKey = (): Key => { const j = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }); return { x: j.x!, d: j.d! }; };
const hexOf = (b64: string) => Buffer.from(b64, "base64url").toString("hex");
const signed = (k: Key, text: Uint8Array) => sign(null, text, createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x, d: k.d }, format: "jwk" })).toString("hex");
function checks(pk: string, text: Uint8Array, sig: unknown): boolean {
  if (typeof sig !== "string" || !/^[0-9a-f]{128}$/.test(sig)) return false;
  try { return verify(null, text, createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pk, "hex").toString("base64url") }, format: "jwk" }), Buffer.from(sig, "hex")); } catch { return false; }
}

/** Doroko's private folder (daemon/paths.ts). */
export function dorokoDir(env = process.env, os = process.platform): string {
  if (os === "win32") return join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Doroko");
  if (os === "darwin") return join(homedir(), "Library", "Application Support", "Doroko");
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "doroko");
}
export type Status =
  | { s: "off"; why?: string }
  | { s: "connecting" }
  | { s: "wait"; code: string }
  | { s: "changed" }
  | { s: "ready"; device: string; dev: string; version: string; app?: string };

export class Client {
  status: Status = { s: "off" };
  private socket: Socket | undefined; private next = 1; private stopped = true; private timer: ReturnType<typeof setTimeout> | undefined; private tries = 0;
  private asked = new Map<number, { done: (v: any) => void; fail: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  constructor(private o: { dir: string; name: string; key: () => Promise<Key>; /** The key of the Doroko it was approved by, if any. */ known: () => string | undefined; learn: (pk: string) => void; changed: (s: Status) => void }) {}

  start() { this.stopped = false; this.tries = 0; clearTimeout(this.timer); this.drop(); void this.open(); }
  stop() { this.stopped = true; clearTimeout(this.timer); this.drop(); }
  private set(s: Status) { const same = JSON.stringify(s) === JSON.stringify(this.status); this.status = s; if (!same) this.o.changed(s); }
  private drop() {
    const s = this.socket; this.socket = undefined; s?.destroy();
    for (const a of this.asked.values()) { clearTimeout(a.timer); a.fail(new Error("Doroko is not connected")); }
    this.asked.clear();
  }
  private again(why: Status) {
    this.drop(); this.set(why);
    if (!this.stopped) { clearTimeout(this.timer); this.timer = setTimeout(() => void this.open(), Math.min(1000 * 1.5 ** this.tries++, 10_000)); }
  }
  private async open() {
    let pipe = "";
    try { const s = JSON.parse(readFileSync(join(this.o.dir, "editor.json"), "utf8")); if (typeof s.pipe === "string") pipe = s.pipe; } catch { /* not there */ }
    if (!pipe || (process.platform === "win32" && !/^\\\\\.\\pipe\\doroko-[0-9a-f]{32}$/.test(pipe))) return this.again({ s: "off" }); // never another computer's pipe
    const key = await this.o.key();
    if (this.stopped || this.socket) return;
    if (this.status.s === "off") this.set({ s: "connecting" });
    const socket = this.socket = connect(pipe); let hello: Hello | undefined, auth: Auth | undefined, ready = false, waiting = false, parts: string[] = [];
    const bad = (s: Status) => { this.stopped = true; this.drop(); this.set(s); };
    const line = (text: string) => {
      let m: any; try { m = JSON.parse(text); } catch { socket.destroy(); return; }
      if (!hello) {
        const h = parseHello(m);
        if (!h) { socket.destroy(); return; }
        if (h.v !== EDITOR_VERSION) return bad({ s: "off", why: "Doroko and this extension do not fit together. Run doroko vscode in a terminal to update the extension." });
        const known = this.o.known();
        if (known && known !== h.pk) return bad({ s: "changed" });
        hello = h;
        const me = { nonce: randomBytes(16).toString("hex"), pk: hexOf(key.x) };
        auth = { t: "auth", ...me, name: this.o.name, sig: signed(key, editorText("editor", pipe, h, me)) };
        socket.write(JSON.stringify(auth) + "\n");
        return;
      }
      if (!ready) {
        if ((m.t !== "wait" && m.t !== "ready") || !checks(hello.pk, editorText("daemon", pipe, hello, auth!), m.sig)) return bad({ s: "off", why: "Whoever answered is not Doroko." });
        if (m.t === "wait") { waiting = true; this.set({ s: "wait", code: editorCode(pipe, hello, auth!) }); return; } // worked out here, not taken from there
        ready = true; this.tries = 0; this.o.learn(hello.pk);
        this.set({ s: "ready", device: hello.name, dev: hello.dev, version: hello.version, ...(hello.app ? { app: hello.app } : {}) });
        return;
      }
      const a = this.asked.get(m.id);
      if (!a) return;
      this.asked.delete(m.id); clearTimeout(a.timer);
      if (m.ok) a.done(m.r); else a.fail(new Error(String(m.e)));
    };
    socket.setEncoding("utf8");
    socket.on("data", (d: string) => {
      const all = d.split("\n");
      parts.push(all[0]!);
      for (let i = 1; i < all.length && this.socket === socket; i++) { const l = parts.join(""); parts = [all[i]!]; line(l); }
    });
    socket.on("error", () => {});
    socket.on("close", () => { if (this.socket === socket) { if (waiting && !ready) this.tries = 0; this.again(ready || waiting ? { s: "connecting" } : { s: "off" }); } });
  }
  async call<T = any>(method: string, params: Record<string, unknown> = {}, ms = 60_000): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.once<T>(method, params, ms); }
      catch (e) { if ((e as Error).message !== "device busy" || attempt >= 6) throw e; await new Promise((r) => setTimeout(r, 200 * (attempt + 1))); } // said before anything was done
    }
  }
  private once<T>(method: string, params: Record<string, unknown>, ms: number): Promise<T> {
    if (this.status.s !== "ready" || !this.socket) return Promise.reject(new Error("Doroko is not connected"));
    const id = this.next++;
    return new Promise<T>((done, fail) => {
      this.asked.set(id, { done, fail, timer: setTimeout(() => { this.asked.delete(id); fail(new Error("Doroko did not answer in time")); }, ms) });
      this.socket!.write(JSON.stringify({ id, m: method, p: params }) + "\n");
    });
  }
}
