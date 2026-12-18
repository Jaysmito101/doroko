/**
 * What one of the person's devices may ask another over the end-to-end encrypted peer channel (daemon/peer.ts). The server relays only
 * ciphertext, so it cannot check any of this: the RECEIVING device validates every request itself, after decrypting it.
 */
import { AGENT_IDS } from "./calendar.ts";

const ID = /^[A-Za-z0-9_-]{1,32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const CTRL_NOT_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/; // a script may hold newlines and tabs; nothing else odd

export const PEER_LIMITS = { command: 1200, message: 4000, timeoutMax: 120, timeoutDefault: 30 } as const;

export type ShellOp = { op: "shell"; command: string; timeout: number; shell?: string; ws?: string; dry?: boolean };
export type SendOp = { op: "send"; message: string; thread?: string; ws?: string; agent?: string; model?: string; effort?: string; dry?: boolean };
export type PeerOp = ShellOp | SendOp;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function validPeerOp(v: unknown): PeerOp | null {
  if (!isObj(v)) return null;
  if (v.dry !== undefined && typeof v.dry !== "boolean") return null;
  const dry = v.dry === true ? { dry: true as const } : {};
  if (v.op === "shell") {
    const command = typeof v.command === "string" && v.command.trim().length >= 1 && v.command.length <= PEER_LIMITS.command && !CTRL_NOT_TEXT.test(v.command) ? v.command : null;
    const timeout = v.timeout === undefined ? PEER_LIMITS.timeoutDefault : typeof v.timeout === "number" && Number.isInteger(v.timeout) && v.timeout >= 1 && v.timeout <= PEER_LIMITS.timeoutMax ? v.timeout : null;
    const shell = v.shell === undefined ? undefined : typeof v.shell === "string" && /^[a-z0-9_-]{1,24}$/.test(v.shell) ? v.shell : null;
    const ws = v.ws === undefined ? undefined : typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    if (command === null || timeout === null || shell === null || ws === null) return null;
    return { op: "shell", command, timeout, ...(shell ? { shell } : {}), ...(ws ? { ws } : {}), ...dry };
  }
  if (v.op === "send") {
    const message = typeof v.message === "string" && v.message.trim().length >= 1 && v.message.length <= PEER_LIMITS.message && !CTRL_NOT_TEXT.test(v.message) ? v.message : null;
    if (message === null) return null;
    if (v.thread !== undefined) { // an existing conversation: its workspace and agent are the receiving device's own record, never the sender's say-so
      if (typeof v.thread !== "string" || !HEX16.test(v.thread) || v.ws !== undefined || v.agent !== undefined || v.model !== undefined || v.effort !== undefined) return null;
      return { op: "send", message, thread: v.thread, ...dry };
    }
    const ws = typeof v.ws === "string" && ID.test(v.ws) ? v.ws : null;
    const agent = typeof v.agent === "string" && (AGENT_IDS as readonly string[]).includes(v.agent) ? v.agent : null;
    const model = v.model === undefined ? undefined : typeof v.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._@:/+\[\]-]{0,179}$/.test(v.model) ? v.model : null;
    const effort = v.effort === undefined ? undefined : typeof v.effort === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(v.effort) ? v.effort : null;
    if (!ws || !agent || model === null || effort === null) return null;
    return { op: "send", message, ws, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...dry };
  }
  return null;
}
