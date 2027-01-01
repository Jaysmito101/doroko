import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { existsSync, statSync } from "node:fs";
import { resolveIn, ownerPolicy, terminalPolicy } from "./policy.ts";

const tickets = new Map<string, { proof: string; expires: number }>();
let listener: ReturnType<typeof Bun.serve> | undefined;
/** `app`: where the owner opens Doroko (daemon/config.ts, appUrl). `here`: the copy this device serves itself (daemon/localsite.ts), or "". */
export function probe(app: string, here: () => string = () => "") {
  if (!app) throw new Error("this device does not know where you open Doroko");
  const origin = new URL(app).origin;
  listener ??= Bun.serve({
    hostname: "127.0.0.1", port: 0, development: false,
    fetch(req, host) {
      const path = new URL(req.url).pathname;
      const verify = path.startsWith("/verify/");
      const id = path.slice(verify ? "/verify/".length : 1);
      const ticket = tickets.get(id);
      const h = req.headers;
      const denied = () => new Response(null, { status: 403 });
      if (h.get("host") !== "127.0.0.1:" + host.port || !ticket || ticket.expires <= Date.now()) return denied();
      if (verify) {
        // A link navigation has no Origin. Require a click from the enrolled dashboard
        // and only redirect there. The fragment never goes to the dashboard server.
        if (req.method !== "GET" || h.get("sec-fetch-mode") !== "navigate" || h.get("sec-fetch-dest") !== "document" ||
            h.get("sec-fetch-user") !== "?1" || h.get("referer") !== origin + "/" ||
            (h.has("origin") && h.get("origin") !== origin)) return denied();
        return new Response(null, { status: 303, headers: {
          Location: app + "#local-check=" + id + "." + ticket.proof,
          "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        } });
      }
      const from = h.get("origin");
      if (!from || (from !== origin && from !== here()) || !["GET", "OPTIONS"].includes(req.method)) return denied();
      return new Response(req.method === "GET" ? ticket.proof : null, { headers: {
        "Access-Control-Allow-Origin": from, "Access-Control-Allow-Methods": "GET",
        "Access-Control-Allow-Private-Network": "true", "Cache-Control": "no-store", "Content-Type": "text/plain",
      } });
    },
  });
  for (const [key, t] of tickets) if (t.expires <= Date.now()) tickets.delete(key);
  if (tickets.size >= 256) throw new Error("Too many local checks");
  const id = randomBytes(24).toString("hex"), proof = randomBytes(32).toString("hex");
  tickets.set(id, { proof, expires: Date.now() + 90000 });
  return { port: listener.port, id, hash: createHash("sha256").update(proof).digest("hex") };
}

export function native(root: string, id: string, proof: string, action: string, path: string, line: number) {
  const ticket = tickets.get(id);
  if (!ticket || ticket.expires <= Date.now() || ticket.proof !== proof) throw new Error("Local check expired");
  if (ownerPolicy().readOnly || !terminalPolicy().enabled) throw new Error("Native actions require a writable device with terminal enabled");
  const file = path ? resolveIn(root, path, { forRead: true }) : root;
  const win = process.platform === "win32", mac = process.platform === "darwin";
  const system = process.env.SystemRoot || "C:\\Windows";
  let cmd: string[];
  switch (action) {
    case "editor": {
      const code = win ? [process.env.LOCALAPPDATA + "\\Programs", process.env.ProgramFiles].map(d => join(d!, "Microsoft VS Code", "Code.exe")).find(p => existsSync(p)) : Bun.which("code");
      if (!code) throw new Error("VS Code was not found");
      cmd = path && line ? [code, "--goto", file + ":" + line] : [code, file];
      break;
    }
    case "terminal":
      cmd = win ? [Bun.which("wt.exe") || join(system, "System32", "cmd.exe"), ...(Bun.which("wt.exe") ? ["-d", root] : ["/d"])] :
        mac ? ["open", "-a", "Terminal", root] : ["x-terminal-emulator"];
      break;
    case "reveal":
      cmd = win ? [join(system, "explorer.exe"), ...(path ? ["/select,", file] : [root])] :
        mac ? ["open", "-R", file] : ["xdg-open", path ? dirname(file) : root];
      break;
    case "launch":
      if (!path || basename(file) !== path.split("/").pop() || !statSync(file).isFile() ||
          (win ? !/\.exe$/i.test(file) : !(statSync(file).mode & 0o111))) throw new Error("Select an executable file");
      cmd = [file];
      break;
    case "media":
      if (!/\.(png|jpe?g|webp|gif|mp4|mov|webm|mkv|mp3|wav|flac|glb|obj)$/i.test(file) || !statSync(file).isFile()) throw new Error("Unsupported media");
      cmd = win ? [join(system, "explorer.exe"), file] : [mac ? "open" : "xdg-open", file];
      break;
    default: throw new Error("Unknown native action");
  }
  const child = Bun.spawn(cmd, { cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: false, detached: true });
  child.unref();
  return {};
}
