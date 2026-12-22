import { hostname } from "node:os";
import { relPath } from "../../../shared/rpc.ts";
import * as p2p from "../../p2p.ts";
import { resolveIn, resolveWriteTarget } from "../../policy.ts";
import { statSync } from "node:fs";
import { ApiError, bad, spend, type Capability, type Field, type Session } from "../types.ts";
import { approve, requireApproval } from "./ask.ts";
import { ask, openChannel, trustLine } from "./peerutil.ts";

/**
 * Fast P2P remote workspace access and file transfer across the person's online Doroko devices.
 *
 * Security & scope:
 *   - Every device requires explicit approval from the person once per reply (`approve`).
 *   - Strictly limited to registered workspaces on the remote device (read-only on the peer: no secrets, no `.git`, no symlinks).
 *   - File transfers stream directly over an encrypted WebRTC DataChannel (falling back to chunked server relay only if direct NAT traversal fails)
 *     and write only into a validated path inside the agent's local workspace.
 */

const MAX_REMOTE_CALLS_PER_TURN = 60;

const deviceField: Field = { name: "device", type: "string", required: true, max: 100, desc: "Name of another online device on this account (see devices.list)." };
const wsField: Field = { name: "ws", type: "string", required: true, max: 100, desc: "Workspace id or name on that remote device." };

function cleanRel(raw: unknown, allowEmpty = false, label = "path"): string {
  if (raw === undefined || raw === "") {
    if (allowEmpty) return "";
    throw bad(`"${label}" is required`);
  }
  if (typeof raw !== "string") throw bad(`"${label}" must be a workspace-relative path`);
  const norm = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const r = relPath(norm, allowEmpty);
  if (r === null) throw bad(`"${label}" must stay inside the workspace (no "..", absolute paths, or .git)`);
  return r;
}

async function authorizePeer(s: Session, dev: string): Promise<string> {
  const name = dev.trim();
  if (!name || name.toLowerCase() === hostname().toLowerCase()) {
    throw bad(`"${dev}" is this device — read workspace files locally instead`);
  }
  const ok = await approve(
    s,
    `remote:${name.toLowerCase()}`,
    `Let this agent read and transfer workspace files from "${name}" (over direct P2P)? (for the rest of this reply)`,
  );
  if (ok === "waiting") throw new ApiError(409, "Waiting for the person to approve: repeat the same call to keep waiting.");
  if (ok === "no") throw new ApiError(403, `The person did not allow accessing workspace files on "${name}". Continue without them.`);
  return name;
}

function mapPeerError(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const msg = (e as Error).message || "remote file operation failed";
  throw new ApiError(/not connected|too old|did not answer|offline/i.test(msg) ? 503 : 400, msg);
}

export const remote: Capability = {
  id: "remote",
  base: "/remote",
  section: "The person's setup",
  title: "Remote workspace files (P2P)",
  summary: "Browse, search, read, pull files from, or push files to a workspace on another of your online devices over fast P2P WebRTC DataChannels.",
  use: [
    "Reading or copying files, builds, assets, logs, or configs from a workspace on another Doroko device without manual copying.",
    "Discovering which files exist in a remote device's workspace (`remote.tree` / `remote.find`) before reading or transferring them.",
    "Sending a file you made here (a build, a report, an asset) into a workspace on another device (`remote.push`).",
  ],
  avoid: [
    "Accessing files on the current device (read local files directly).",
    "Calling on another device needlessly (each remote device asks the person once per reply for approval).",
  ],
  rules: [
    "Strictly scoped to registered workspaces. Reading and pulling are read-only on the peer.",
    "remote.push writes ONE file into a workspace on the other device: the person approves each push (they see the device, workspace and path), and that device's owner must have allowed it ON THAT DEVICE (`doroko policy set agents.remoteFiles on`, off by default; never on a read-only device). If you are told it is off, tell the person what to run and where; never change a setting yourself.",
    "Secret files (.env, *.pem, *.key, credentials, etc.), `.git`, symlinks, and paths outside the workspace are always blocked.",
    `At most ${MAX_REMOTE_CALLS_PER_TURN} remote workspace requests per reply; P2P transfers have no file size limit (relay fallback up to ${Math.round(p2p.MAX_RELAY_FILE / (1024 * 1024))} MB).`,
    "The person approves once per target device per reply (only in chat mode).",
  ],
  related: ["devices", "notes", "conversations"],
  example: { action: "remote.pull", input: { device: "build-box", ws: "doroko", path: "dist/report.json", savePath: "tmp/report.json" } },
  actions: [
    {
      name: "tree",
      method: "GET",
      path: "/tree",
      summary: "List files and folders inside a remote device's workspace directory.",
      input: [
        { ...deviceField, in: "query" },
        { ...wsField, in: "query" },
        { name: "path", type: "string", max: 500, in: "query", desc: "Optional folder path relative to the remote workspace root (default: root)." },
      ],
      answer: `{"transport": "p2p" | "relay", "workspace": {"id", "name"}, "path", "entries": [{"name", "type", "size"}], "total"}`,
      async run(s, i) {
        spend(s, "remote", MAX_REMOTE_CALLS_PER_TURN, "remote workspace requests");
        const dev = await authorizePeer(s, i.device);
        const rel = cleanRel(i.path, true);
        try {
          const r = await p2p.remoteQuery<Record<string, unknown>>(dev, { op: "tree", ws: i.ws, path: rel }, { logger: s.logger });
          return { transport: r.transport, ...r.data };
        } catch (e) { mapPeerError(e); }
      },
    },
    {
      name: "find",
      method: "GET",
      path: "/find",
      summary: "Search file or folder names inside a remote device's workspace.",
      input: [
        { ...deviceField, in: "query" },
        { ...wsField, in: "query" },
        { name: "q", type: "string", required: true, max: 120, in: "query", desc: "Case-insensitive path substring to search for." },
        { name: "dirs", type: "boolean", in: "query", desc: "Include matching folder paths (trailing slash)." },
      ],
      answer: `{"transport", "workspace", "q", "results": string[], "capped": boolean}`,
      async run(s, i) {
        spend(s, "remote", MAX_REMOTE_CALLS_PER_TURN, "remote workspace requests");
        const dev = await authorizePeer(s, i.device);
        try {
          const r = await p2p.remoteQuery<Record<string, unknown>>(dev, { op: "find", ws: i.ws, q: i.q, ...(i.dirs !== undefined ? { dirs: i.dirs } : {}) }, { logger: s.logger });
          return { transport: r.transport, ...r.data };
        } catch (e) { mapPeerError(e); }
      },
    },
    {
      name: "read",
      method: "GET",
      path: "/read",
      summary: "Read text lines from a file inside a remote device's workspace without copying it to disk.",
      input: [
        { ...deviceField, in: "query" },
        { ...wsField, in: "query" },
        { name: "path", type: "string", required: true, max: 500, in: "query", desc: "File path relative to the remote workspace root." },
        { name: "from", type: "integer", min: 1, maxValue: 1_000_000, in: "query", desc: "1-based start line (default 1)." },
        { name: "lines", type: "integer", min: 1, maxValue: 500, in: "query", desc: "Max lines to read (default 200, max 500)." },
      ],
      answer: `{"transport", "path", "binary", "size", "totalLines"?, "from"?, "to"?, "truncated"?, "content"}`,
      async run(s, i) {
        spend(s, "remote", MAX_REMOTE_CALLS_PER_TURN, "remote workspace requests");
        const dev = await authorizePeer(s, i.device);
        const rel = cleanRel(i.path, false);
        try {
          const r = await p2p.remoteQuery<Record<string, unknown>>(
            dev,
            { op: "read", ws: i.ws, path: rel, ...(i.from ? { from: i.from } : {}), ...(i.lines ? { lines: i.lines } : {}) },
            { logger: s.logger },
          );
          return { transport: r.transport, ...r.data };
        } catch (e) { mapPeerError(e); }
      },
    },
    {
      name: "pull",
      method: "POST",
      path: "/pull",
      summary: "Fast P2P file transfer from a remote workspace directly into the local workspace (auto-verified via SHA-256).",
      input: [
        deviceField,
        wsField,
        { name: "path", type: "string", required: true, max: 500, desc: "Source file path inside the remote workspace." },
        { name: "savePath", type: "string", max: 500, desc: "Optional local workspace destination path (defaults to the same relative path)." },
      ],
      answer: `{"ok": true, "transport": "p2p" | "relay", "savedPath", "bytes", "sha256", "durationMs", "throughputMBps"}`,
      async run(s, i) {
        spend(s, "remote", MAX_REMOTE_CALLS_PER_TURN, "remote workspace requests");
        const dev = await authorizePeer(s, i.device);
        const remoteRel = cleanRel(i.path, false, "path");
        const localRel = i.savePath ? cleanRel(i.savePath, false, "savePath") : remoteRel;
        let destAbs: string;
        try {
          destAbs = resolveWriteTarget(s.cwd, localRel);
        } catch (e) {
          throw bad((e as Error).message);
        }
        // a bar under the reply while the file comes in (at most ~4 updates a second), removed when it is done
        const label = `Pulling ${remoteRel.split("/").pop()} from ${dev}`;
        const mib = (n: number) => (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0);
        const t0 = Date.now(); let lastShown = 0;
        const show = (got: number, total: number, done = false) => {
          const now = Date.now();
          if (!done && now - lastShown < 250) return;
          lastShown = now;
          const rate = got / Math.max(0.5, (now - t0) / 1000);
          s.hooks.progress?.(total > 0
            ? { label: `${label} · ${mib(got)} of ${mib(total)} MB · ${mib(rate)} MB/s`, value: Math.min(100, Math.floor((got / total) * 100)), max: 100, done }
            : { label, done });
        };
        try {
          const r = await p2p.remotePullFile(dev, i.ws, remoteRel, destAbs, { logger: s.logger, onProgress: (got, total) => show(got, total) });
          show(r.bytes, r.bytes, true);
          s.logger?.info(`bridge: pulled ${dev}:${i.ws}/${remoteRel} -> ${localRel} (${r.bytes}B via ${r.transport} in ${r.durationMs}ms)`);
          return {
            ok: true,
            transport: r.transport,
            savedPath: localRel,
            bytes: r.bytes,
            sha256: r.sha256,
            durationMs: r.durationMs,
            throughputMBps: r.throughputMBps,
            ...(r.fallbackReason ? { fallbackReason: r.fallbackReason } : {}),
          };
        } catch (e) { s.hooks.progress?.({ label, done: true }); mapPeerError(e); }
      },
    },
    {
      name: "push",
      method: "POST",
      path: "/push",
      summary: "Send one file from this workspace into a workspace on another device (that device pulls it over P2P, SHA-256 verified). The person approves each push.",
      input: [
        deviceField,
        { ...wsField, desc: "Workspace id or name on that device to write into (devices.list shows them)." },
        { name: "path", type: "string", required: true, max: 500, desc: "The file to send, relative to THIS workspace." },
        { name: "savePath", type: "string", max: 500, desc: "Where to write it in that workspace (default: the same relative path). An existing file there is replaced." },
      ],
      answer: `{"ok": true, "device", "workspace", "savedPath", "replaced", "done", "bytes"?, "sha256"?, "transport"?}: done false means a big file is still arriving there.`,
      async run(s, i) {
        spend(s, "remote", MAX_REMOTE_CALLS_PER_TURN, "remote workspace requests");
        const name = i.device.trim();
        if (!name || name.toLowerCase() === hostname().toLowerCase()) throw bad(`"${i.device}" is this device: copy the file locally instead`);
        const localRel = cleanRel(i.path, false, "path");
        const remoteRel = i.savePath ? cleanRel(i.savePath, false, "savePath") : localRel;
        let abs: string;
        try { abs = resolveIn(s.cwd, localRel, { forRead: true }); } catch (e) { throw bad((e as Error).message); }
        let size: number;
        try { const st = statSync(abs); if (!st.isFile()) throw new Error("not a file"); size = st.size; } catch { throw bad(`"${localRel}" is not a file in this workspace`); }
        const ch = await openChannel(name);
        const op = { op: "fetch" as const, ws: i.ws, path: remoteRel, fromWs: s.ws, fromPath: localRel };
        let where: { workspace: string; path: string; replaces: boolean };
        try { where = await ask<typeof where>(ch, { ...op, dry: true }); }
        catch (e) { if (/invalid request/i.test((e as Error).message)) throw new ApiError(409, `"${name}" runs an older Doroko that cannot receive files: update it there`); throw e; }
        const mb = size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
        await requireApproval(s, `push:${ch.contact.id}:${i.ws}:${remoteRel}:${localRel}:${size}`,
          `Let this ${s.agent} agent send "${localRel}" (${mb}) to "${ch.contact.name}", into workspace "${where.workspace}" as "${where.path}"?${where.replaces ? " A file already there is REPLACED." : ""}\n\n${trustLine(ch.contact)}`,
          "The person did not allow sending that file. Continue without it.", true, "control");
        ch.commit();
        const label = `Sending ${localRel.split("/").pop()} to ${ch.contact.name}`;
        s.hooks.progress?.({ label, done: false });
        try {
          const r = await ask<{ done: boolean; bytes?: number; sha256?: string; transport?: string; durationMs?: number }>(ch, op);
          s.logger?.info(`bridge: pushed ${localRel} -> ${ch.contact.name}:${where.workspace}/${where.path}${r.done ? ` (${r.bytes}B via ${r.transport})` : " (still arriving)"}`);
          return { ok: true, device: ch.contact.name, workspace: where.workspace, savedPath: where.path, replaced: where.replaces, ...r };
        } catch (e) { mapPeerError(e); }
        finally { s.hooks.progress?.({ label, done: true }); }
      },
    },
    {
      name: "status",
      method: "GET",
      path: "/status",
      summary: "Show open peer-to-peer WebRTC DataChannel tunnels on this device.",
      answer: `{"outgoing": [{"device", "state", "openedAt"}], "incomingCount": number}`,
      run() {
        return p2p.status();
      },
    },
  ],
};
