import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { relPath } from "../../../shared/rpc.ts";
import { renameRetrying } from "../../atomicfile.ts";
import {
  CAPTURE_MAX_BYTES,
  type ActiveRecording,
  type ImageFormat,
  type VideoFormat,
  captureScreen,
  captureWindow,
  listDisplays,
  listWindows,
  prepareInspectImage,
  recordVideo,
  startRecording,
} from "../../capture.ts";
import { resolveIn, resolveWriteTarget } from "../../policy.ts";
import { ApiError, bad, spend, withMcpContent, type Capability, type Session } from "../types.ts";

/**
 * Screen, window & video capture plus direct workspace media delivery:
 * Lets coding agents see displays/windows, take screenshots or recordings, inspect them visually via MCP image blocks,
 * and send documents, images or videos straight into the user's Doroko conversation without cluttering the workspace.
 */

const MAX_MEDIA_PER_TURN = 20;
const CAPTION_MAX = 400;

type ActiveRecEntry = {
  session: Session;
  rec: ActiveRecording;
  savePath?: string;
  caption?: string;
  sendToChat?: boolean;
};
const recordings = new Map<string, ActiveRecEntry>();

function cleanRel(raw: unknown, label: string): string {
  if (typeof raw !== "string") throw bad(`"${label}" must be a workspace-relative path`);
  const norm = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  const r = relPath(norm);
  if (!r) throw bad(`"${label}" must be a safe path inside the workspace (no "..", absolute paths, or .git)`);
  return r;
}

function saveToWorkspace(cwd: string, rawPath: string, buf: Buffer): string {
  const rel = cleanRel(rawPath, "savePath");
  if (buf.length > CAPTURE_MAX_BYTES) throw bad(`captured media exceeds ${Math.round(CAPTURE_MAX_BYTES / (1024 * 1024))} MiB workspace save limit`);
  let target: string;
  try {
    target = resolveWriteTarget(cwd, rel);
  } catch (e) {
    throw bad((e as Error).message);
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.doroko-media-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, buf, { mode: 0o644 });
    renameRetrying(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
  return rel;
}

function shouldSend(s: Session, explicit: unknown): boolean {
  if (explicit === undefined) return s.mode === "chat" && Boolean(s.hooks.media);
  if (explicit === true && (!s.hooks.media || s.mode !== "chat")) {
    throw new ApiError(409, "Sending media directly to Doroko chat is only available in live chat mode (use savePath to save to the workspace instead).");
  }
  return explicit === true;
}

async function attachToChat(s: Session, buf: Buffer, name: string, caption?: string) {
  const chat = await import("../../agentchat.ts");
  let saved: ReturnType<typeof chat.saveMedia>;
  try {
    saved = chat.saveMedia(buf, name, caption);
  } catch (e) {
    throw bad((e as Error).message);
  }
  s.hooks.media?.({
    id: saved.id,
    kind: saved.kind,
    name: saved.name,
    mime: saved.mime,
    size: saved.size,
    ...(saved.caption ? { caption: saved.caption } : {}),
  });
  return saved;
}

async function deliverCapture(
  s: Session,
  asset: { buffer: Buffer; mime: string; ext: string; name: string; width?: number; height?: number; durationMs?: number; extra?: Record<string, unknown> },
  opts: { savePath?: string; sendToChat?: boolean; caption?: string; inspect?: boolean },
) {
  const savedPath = opts.savePath ? saveToWorkspace(s.cwd, opts.savePath, asset.buffer) : undefined;
  const sendChat = shouldSend(s, opts.sendToChat);
  let mediaId: string | undefined;

  if (sendChat) {
    const saved = await attachToChat(s, asset.buffer, asset.name, opts.caption);
    mediaId = saved.id;
    s.logger?.info(`bridge: media ${saved.id} (${saved.kind}, ${saved.mime}, ${saved.size}B) attached to conversation ${s.thread}`);
  }

  const res: Record<string, unknown> = {
    ok: true,
    mime: asset.mime,
    size: asset.buffer.length,
    ...(asset.width ? { width: asset.width } : {}),
    ...(asset.height ? { height: asset.height } : {}),
    ...(asset.durationMs ? { durationMs: asset.durationMs } : {}),
    ...(savedPath ? { savedPath } : {}),
    ...(mediaId ? { sentToChat: true, mediaId } : { sentToChat: false }),
    ...(asset.extra ?? {}),
  };

  if (opts.inspect && asset.mime.startsWith("image/")) {
    try {
      const prepared = await prepareInspectImage(asset.buffer, asset.mime);
      withMcpContent(res, [{ type: "image", data: prepared.data, mimeType: prepared.mimeType }]);
    } catch {
      // Inspection downscaling failure shouldn't hide the capture result itself
    }
  }
  return res;
}

const SEND_FIELDS = [
  { name: "savePath", type: "string", max: 300, desc: "Optional workspace-relative path (e.g. shots/ui.png) to also save the capture on disk." },
  { name: "sendToChat", type: "boolean", desc: "Attach directly to the Doroko chat reply for the user to view (default true in chat mode)." },
  { name: "caption", type: "string", max: CAPTION_MAX, desc: "Optional caption shown under the image or video in Doroko chat." },
] as const;

export const media: Capability = {
  id: "media",
  base: "/media",
  section: "Show and ask",
  title: "Screenshots, window capture, video & media",
  summary: "List displays/windows, capture screenshots or specific windows, record screen/window videos, inspect images, and send documents, images or videos straight to Doroko.",
  use: [
    "Capturing the full screen, a display/region, or a specific open application window to debug UI, inspect visual layout, or show the user.",
    "Recording a short screen or window video (one-shot or start/stop) while running a demo or reproducing a bug.",
    "Sending a captured screenshot/video or an existing workspace image/video directly into the Doroko chat message without extra workspace clutter.",
  ],
  avoid: [
    "For ordinary replies write markdown. For a requested review document save review.md and use media.send.",
    "Capturing long multi-minute recordings (videos are capped at 30s one-shot / 60s background and 20 MB).",
  ],
  rules: [
    `At most ${MAX_MEDIA_PER_TURN} captures/sends per reply, and at most ${Math.round(CAPTURE_MAX_BYTES / (1024 * 1024))} MB per captured or sent file.`,
    "Workspace reads/writes follow Doroko security rules: secret filenames (.env, *.key, *.pem, credentials, etc.), symlinks, and paths outside the workspace are rejected.",
    "In chat mode, captures default sendToChat=true so the user sees them immediately unless you pass sendToChat=false (e.g. agent-only inspection).",
    "By default, image actions (screenshot, window, inspect) also attach the image for visual inspection in MCP clients.",
  ],
  related: ["widget", "notify", "context"],
  example: { action: "media.window", input: { title: "Chrome", caption: "Current UI state" } },
  actions: [
    {
      name: "displays",
      method: "GET",
      path: "/displays",
      summary: "List displays/monitors attached to this machine with their resolution and coordinates.",
      answer: `{"displays": [{"id", "name", "primary", "width", "height", "left", "top"}]}`,
      async run() {
        const list = await listDisplays();
        return { displays: list.map(({ offsetX: _ox, offsetY: _oy, index: _idx, ...d }) => d) };
      },
    },
    {
      name: "windows",
      method: "GET",
      path: "/windows",
      input: [
        { name: "query", type: "string", max: 120, in: "query", desc: "Optional case-insensitive filter matching window title or process name." },
      ],
      summary: "List visible desktop windows (id, title, process, pid, active, minimized, bounds).",
      answer: `{"windows": [{"id", "title", "process", "pid", "active", "minimized", "bounds": {"left", "top", "width", "height"}}]}`,
      async run(_s, i) {
        return { windows: await listWindows(i.query) };
      },
    },
    {
      name: "screenshot",
      method: "POST",
      path: "/screenshot",
      summary: "Capture a screenshot of the primary display, a chosen display, or a crop region.",
      input: [
        { name: "display", type: "string", max: 128, desc: "Display id, index (e.g. \"0\"), name, or \"primary\" (default)." },
        { name: "x", type: "integer", min: -20000, maxValue: 20000, desc: "Optional crop region X coordinate (requires y, width, height)." },
        { name: "y", type: "integer", min: -20000, maxValue: 20000, desc: "Optional crop region Y coordinate." },
        { name: "width", type: "integer", min: 1, maxValue: 7680, desc: "Optional crop region width in pixels." },
        { name: "height", type: "integer", min: 1, maxValue: 7680, desc: "Optional crop region height in pixels." },
        { name: "maxWidth", type: "integer", min: 64, maxValue: 4096, desc: "Downscale if wider than this many pixels (preserves aspect ratio)." },
        { name: "format", type: "enum", values: ["png", "jpeg"], desc: "Image encoding: png (default) or jpeg." },
        { name: "inspect", type: "boolean", desc: "Attach the image for visual inspection in MCP output (default true)." },
        ...SEND_FIELDS,
      ],
      answer: `{"ok": true, "mime", "size", "width"?, "height"?, "savedPath"?, "sentToChat", "mediaId"?}`,
      async run(s, i) {
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const hasRegion = [i.x, i.y, i.width, i.height].some((v) => v !== undefined);
        if (hasRegion && (i.x === undefined || i.y === undefined || i.width === undefined || i.height === undefined)) {
          throw bad("Crop region requires all four of x, y, width, and height.");
        }
        const shot = await captureScreen({
          display: i.display,
          ...(hasRegion ? { region: { x: i.x, y: i.y, width: i.width, height: i.height } } : {}),
          maxWidth: i.maxWidth,
          format: (i.format as ImageFormat | undefined) ?? "png",
        });
        const name = `screenshot-${new Date().toISOString().replace(/[:.]/g, "-")}.${shot.ext}`;
        return deliverCapture(
          s,
          { ...shot, name, extra: shot.display ? { display: shot.display.name } : undefined },
          { savePath: i.savePath, sendToChat: i.sendToChat, caption: i.caption, inspect: i.inspect !== false },
        );
      },
    },
    {
      name: "window",
      method: "POST",
      path: "/window",
      summary: "Capture an image of a specific desktop window by id or title match.",
      input: [
        { name: "windowId", type: "string", max: 64, desc: "Window id from media.windows." },
        { name: "title", type: "string", max: 200, desc: "Case-insensitive substring matching window title or process name (e.g. \"Chrome\", \"VS Code\")." },
        { name: "maxWidth", type: "integer", min: 64, maxValue: 4096, desc: "Downscale if wider than this many pixels." },
        { name: "format", type: "enum", values: ["png", "jpeg"], desc: "Image encoding: png (default) or jpeg." },
        { name: "inspect", type: "boolean", desc: "Attach the image for visual inspection in MCP output (default true)." },
        ...SEND_FIELDS,
      ],
      answer: `{"ok": true, "mime", "size", "window": {"id", "title", "process"?}, "savedPath"?, "sentToChat", "mediaId"?}`,
      async run(s, i) {
        if (!i.windowId && !i.title) throw bad(`Provide either "windowId" or "title". Call media.windows to list open windows.`);
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const cap = await captureWindow({
          windowId: i.windowId,
          title: i.title,
          maxWidth: i.maxWidth,
          format: (i.format as ImageFormat | undefined) ?? "png",
        });
        const safeTitle = cap.window.title.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-|-$/g, "").slice(0, 40) || "window";
        const name = `${safeTitle}.${cap.ext}`;
        return deliverCapture(
          s,
          { ...cap, name, extra: { window: { id: cap.window.id, title: cap.window.title, ...(cap.window.process ? { process: cap.window.process } : {}) } } },
          { savePath: i.savePath, sendToChat: i.sendToChat, caption: i.caption, inspect: i.inspect !== false },
        );
      },
    },
    {
      name: "record",
      method: "POST",
      path: "/record",
      summary: "Record a bounded screen or window video (1-30s) using FFmpeg and optionally send it directly to Doroko.",
      input: [
        { name: "target", type: "enum", values: ["screen", "window"], desc: "Record full/display \"screen\" (default) or a specific \"window\"." },
        { name: "duration", type: "integer", min: 1, maxValue: 30, desc: "Recording length in seconds (default 5, max 30)." },
        { name: "display", type: "string", max: 128, desc: "When target=\"screen\", optional display id/index/name." },
        { name: "windowId", type: "string", max: 64, desc: "When target=\"window\", window id from media.windows." },
        { name: "title", type: "string", max: 200, desc: "When target=\"window\", window title/process match." },
        { name: "fps", type: "integer", min: 5, maxValue: 30, desc: "Frames per second (default 15)." },
        { name: "maxWidth", type: "integer", min: 320, maxValue: 2560, desc: "Downscale output width (default 1280)." },
        { name: "format", type: "enum", values: ["mp4", "webm"], desc: "Video container: mp4 (default, H.264) or webm." },
        ...SEND_FIELDS,
      ],
      answer: `{"ok": true, "mime", "size", "durationMs", "savedPath"?, "sentToChat", "mediaId"?}`,
      async run(s, i) {
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const target = (i.target as "screen" | "window" | undefined) ?? "screen";
        if (target === "window" && !i.windowId && !i.title) throw bad(`Recording a window requires "windowId" or "title".`);
        const rec = await recordVideo({
          target,
          display: i.display,
          windowId: i.windowId,
          title: i.title,
          duration: i.duration ?? 5,
          fps: i.fps,
          maxWidth: i.maxWidth,
          format: (i.format as VideoFormat | undefined) ?? "mp4",
        });
        const name = `${target === "window" ? "window" : "screen"}-${new Date().toISOString().replace(/[:.]/g, "-")}.${rec.ext}`;
        return deliverCapture(
          s,
          { ...rec, name, ...(rec.window ? { extra: { window: { id: rec.window.id, title: rec.window.title } } } : {}) },
          { savePath: i.savePath, sendToChat: i.sendToChat, caption: i.caption, inspect: false },
        );
      },
    },
    {
      name: "recstart",
      method: "POST",
      path: "/record/start",
      summary: "Start recording screen or window video in the background while you perform actions, then finish with media.recstop.",
      input: [
        { name: "target", type: "enum", values: ["screen", "window"], desc: "Record \"screen\" (default) or \"window\"." },
        { name: "maxSeconds", type: "integer", min: 2, maxValue: 60, desc: "Safety auto-stop limit in seconds (default 60)." },
        { name: "display", type: "string", max: 128, desc: "Optional display for target=\"screen\"." },
        { name: "windowId", type: "string", max: 64, desc: "Window id for target=\"window\"." },
        { name: "title", type: "string", max: 200, desc: "Window title/process substring for target=\"window\"." },
        { name: "fps", type: "integer", min: 5, maxValue: 30, desc: "Frames per second (default 15)." },
        { name: "maxWidth", type: "integer", min: 320, maxValue: 2560, desc: "Max width in pixels (default 1280)." },
        { name: "format", type: "enum", values: ["mp4", "webm"], desc: "mp4 (default) or webm." },
        ...SEND_FIELDS,
      ],
      answer: `{"ok": true, "id", "target", "format"}: pass "id" to media.recstop to finish and deliver the video.`,
      async run(s, i) {
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const activeForSession = [...recordings.values()].filter((r) => r.session === s).length;
        if (activeForSession >= 2) throw new ApiError(429, "Stop an existing background recording before starting another.");
        const target = (i.target as "screen" | "window" | undefined) ?? "screen";
        if (target === "window" && !i.windowId && !i.title) throw bad(`Recording a window requires "windowId" or "title".`);
        if (i.savePath) cleanRel(i.savePath, "savePath");
        shouldSend(s, i.sendToChat); // fail fast if requested outside chat

        const rec = await startRecording({
          target,
          maxSeconds: i.maxSeconds ?? 60,
          display: i.display,
          windowId: i.windowId,
          title: i.title,
          fps: i.fps,
          maxWidth: i.maxWidth,
          format: (i.format as VideoFormat | undefined) ?? "mp4",
        });
        const id = randomBytes(8).toString("hex");
        recordings.set(id, { session: s, rec, savePath: i.savePath, sendToChat: i.sendToChat, caption: i.caption });
        return { ok: true, id, target, format: rec.format, ...(rec.window ? { window: { id: rec.window.id, title: rec.window.title } } : {}) };
      },
    },
    {
      name: "recstop",
      method: "POST",
      path: "/record/stop",
      summary: "Stop an active background recording and optionally save and/or send it to Doroko.",
      input: [
        { name: "id", type: "id", required: true, desc: "The recording id returned by media.recstart." },
        ...SEND_FIELDS,
      ],
      answer: `{"ok": true, "mime", "size", "durationMs", "savedPath"?, "sentToChat", "mediaId"?}`,
      async run(s, i) {
        const entry = recordings.get(i.id);
        if (!entry || entry.session !== s) throw new ApiError(404, "unknown or already stopped recording");
        recordings.delete(i.id);
        const video = await entry.rec.stop();
        const name = `${entry.rec.target}-${new Date().toISOString().replace(/[:.]/g, "-")}.${video.ext}`;
        return deliverCapture(
          s,
          { ...video, name, ...(video.window ? { extra: { window: { id: video.window.id, title: video.window.title } } } : {}) },
          {
            savePath: i.savePath ?? entry.savePath,
            sendToChat: i.sendToChat !== undefined ? i.sendToChat : entry.sendToChat,
            caption: i.caption ?? entry.caption,
            inspect: false,
          },
        );
      },
    },
    {
      name: "send",
      method: "POST",
      path: "/send",
      summary: "Send an existing document, image or video file from inside the workspace directly to Doroko chat.",
      input: [
        { name: "path", type: "string", required: true, max: 500, desc: "Workspace-relative path to a png, jpg, gif, webp, mp4, webm, pdf or docx, or any text or code file (md is shown formatted)." },
        { name: "caption", type: "string", max: CAPTION_MAX, desc: "Optional caption shown under the media in Doroko chat." },
      ],
      answer: `{"ok": true, "sentToChat": true, "mediaId", "kind", "mime", "size"}`,
      async run(s, i) {
        if (!s.hooks.media || s.mode !== "chat") throw new ApiError(409, "Sending media to chat is only available in chat mode.");
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const rel = cleanRel(i.path, "path");
        let full: string;
        try {
          full = resolveIn(s.cwd, rel, { forRead: true });
        } catch (e) {
          throw new ApiError(404, (e as Error).message);
        }
        const st = statSync(full);
        if (!st.isFile()) throw bad("target path is not a file");
        if (st.size > CAPTURE_MAX_BYTES) throw bad(`media file exceeds ${Math.round(CAPTURE_MAX_BYTES / (1024 * 1024))} MiB limit`);
        const buf = readFileSync(full);
        const saved = await attachToChat(s, buf, basename(rel), i.caption);
        s.logger?.info(`bridge: workspace media ${saved.id} (${rel}, ${saved.size}B) sent to conversation ${s.thread}`);
        return { ok: true, sentToChat: true, mediaId: saved.id, kind: saved.kind, mime: saved.mime, size: saved.size };
      },
    },
    {
      name: "inspect",
      method: "POST",
      path: "/inspect",
      summary: "Load a workspace image (resized if large) as an MCP image block so the agent can examine it visually.",
      input: [
        { name: "path", type: "string", required: true, max: 500, desc: "Workspace-relative path to a png, jpg, gif, or webp file." },
        { name: "maxWidth", type: "integer", min: 64, maxValue: 4096, desc: "Optional max width for the inspected image (default 1400)." },
      ],
      answer: `{"ok": true, "path", "mime", "size"} (+ MCP image content block)`,
      async run(s, i) {
        spend(s, "media", MAX_MEDIA_PER_TURN, "media actions");
        const rel = cleanRel(i.path, "path");
        let full: string;
        try {
          full = resolveIn(s.cwd, rel, { forRead: true });
        } catch (e) {
          throw new ApiError(404, (e as Error).message);
        }
        const st = statSync(full);
        if (!st.isFile()) throw bad("target path is not a file");
        if (st.size > CAPTURE_MAX_BYTES) throw bad(`image file exceeds ${Math.round(CAPTURE_MAX_BYTES / (1024 * 1024))} MiB limit`);
        const buf = readFileSync(full);
        const low = rel.toLowerCase();
        const mime = low.endsWith(".jpg") || low.endsWith(".jpeg") ? "image/jpeg"
          : low.endsWith(".webp") ? "image/webp"
            : low.endsWith(".gif") ? "image/gif"
              : low.endsWith(".png") ? "image/png"
                : "";
        if (!mime) throw bad("only png, jpg, webp, and gif images can be inspected");
        const prepared = await prepareInspectImage(buf, mime, i.maxWidth ?? 1400);
        return withMcpContent({ ok: true, path: rel, mime: prepared.mimeType, size: buf.length }, [{ type: "image", data: prepared.data, mimeType: prepared.mimeType }]);
      },
    },
  ],
  onClose(s) {
    for (const [id, entry] of recordings) {
      if (entry.session === s) {
        recordings.delete(id);
        entry.rec.abort();
      }
    }
  },
};
