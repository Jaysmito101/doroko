import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * A code editor on the same computer (the extension in vscode/) and the daemon, over a named pipe or socket file of this user: one JSON
 * message per line. No account key is involved. The editor has a key of its own, which the owner approves once by comparing a code, and each
 * time both prove to have theirs. What the editor may then ask for is the list below and nothing else.
 *
 *   daemon  {t:"hello", v, nonce, pk, name, version, app?, dev}
 *   editor  {t:"auth", nonce, pk, name, sig}
 *   daemon  {t:"wait", code, sig}    not approved yet: both show the code
 *   daemon  {t:"ready", sig}         then {id, m, p} is answered with {id, ok, r | e}
 */
export const EDITOR_VERSION = 1;
export const EDITOR_FILE = "doroko-vscode.vsix", EDITOR_ID = "doroko.doroko";
/** The longest line: before somebody is known, and after. */
export const SMALL_LINE = 8 * 1024, BIG_LINE = 1024 * 1024;

export type Hello = { t: "hello"; v: number; nonce: string; pk: string; name: string; version: string; dev: string; /** Where the owner's web app is. */ app?: string };
export type Auth = { t: "auth"; nonce: string; pk: string; name: string; sig: string };
export type Verdict = { t: "wait"; code: string; sig: string } | { t: "ready"; sig: string };

const HEX = /^[0-9a-f]{64}$/, NONCE = /^[0-9a-f]{32}$/, SIG = /^[0-9a-f]{128}$/;
export const editorName = (v: unknown) => typeof v === "string" ? v.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 60) || "Editor" : "Editor";
export function parseAuth(v: unknown): Auth | null {
  const a = v as Auth | null;
  return a?.t === "auth" && NONCE.test(a.nonce) && HEX.test(a.pk) && SIG.test(a.sig) ? { t: "auth", nonce: a.nonce, pk: a.pk, name: editorName(a.name), sig: a.sig } : null;
}
export function parseHello(v: unknown): Hello | null {
  const h = v as Hello | null;
  return h?.t === "hello" && Number.isInteger(h.v) && NONCE.test(h.nonce) && HEX.test(h.pk) && typeof h.name === "string" && typeof h.version === "string" && typeof h.dev === "string" ? h : null;
}
/** What each signs: who it is talking to, where, and both random values, so nothing said once is good again or somewhere else. */
export const editorText = (who: "editor" | "daemon", pipe: string, hello: Pick<Hello, "nonce" | "pk">, auth: Pick<Auth, "nonce" | "pk">) =>
  utf8ToBytes(`doroko-editor-v1|${who}|${bytesToHex(sha256(utf8ToBytes(pipe)))}|${hello.pk}|${hello.nonce}|${auth.pk}|${auth.nonce}`);
const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** The code both show. It stands for both keys, so a stranger's request shows another one. */
export const editorCode = (pipe: string, hello: Pick<Hello, "nonce" | "pk">, auth: Pick<Auth, "nonce" | "pk">) =>
  [...sha256(editorText("editor", pipe, hello, auth)).subarray(0, 8)].map((x) => ALPHA[x & 31]).join("").replace(/^.{4}/, "$&-");

/** Chats, channels and their boards. Suggestions and commit messages (shared/assist.ts). No account, settings, terminal, screen, files, secrets, deleting, or other devices. */
export const EDITOR_METHODS: ReadonlySet<string> = new Set(["agents.detect", "ws.list", "ws.add", "persona.list", "chat.threads", "chat.thread", "chat.send", "chat.stop", "chat.answer", "chat.rename", "chat.resolve", "chat.react",
  "chat.seen", "chat.queue.send", "chat.queue.remove", "chat.image", "channel.card", "channel.flow", "channel.history", "channel.poll", ...["agents", "models", "complete", "commit", "cancel"].map((x) => "assist." + x)]);

/** What the owner's browsers see of it (editor.list). */
export type EditorView = { enabled: boolean; trusted: { pk: string; name: string; at: number; on: boolean }[]; waiting: { pk: string; name: string; code: string; at: number }[] };
/** The first protocol whose devices have it. */
export const EDITOR_FROM = 77;
