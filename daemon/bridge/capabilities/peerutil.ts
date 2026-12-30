import * as peerruntime from "../../peerruntime.ts";
import { PeerError, type Channel, type Contact } from "../../peer.ts";
import type { PeerOp } from "../../../shared/peerops.ts";
import { ApiError } from "../types.ts";

/** What the bridge needs to use the end-to-end encrypted channel to another device, with failures turned into clear answers. */
function failure(e: unknown): never {
  if (e instanceof ApiError) throw e;
  const m = e instanceof Error ? e.message : String(e);
  if (/unknown request/.test(m)) throw new ApiError(503, "the Doroko server is too old for encrypted channels between devices (update the server)");
  if (/not connected|too old|did not answer|offline|slow down|at most \d+/i.test(m)) throw new ApiError(503, m);
  if (/may not|turned off|read-only|policy set agents|disabled|not allowed|too many (commands|messages)/i.test(m)) throw new ApiError(403, m);
  throw new ApiError(e instanceof PeerError || /no such device|more than one device|no such|invalid/i.test(m) ? 400 : 502, m);
}

export async function openChannel(device: string | { id: string }): Promise<Channel> {
  try { return await peerruntime.node().connect(typeof device === "string" ? { name: device } : device); } catch (e) { return failure(e); }
}
export async function ask<T>(ch: Channel, op: PeerOp): Promise<T> {
  try { return await ch.call<T>(op); } catch (e) { return failure(e); }
}

/** The line of the approval card that says how this travels and whose key it is (first contact: say how to check it). */
export const trustLine = (c: Contact) => {
  const first = c.firstContact;
  c.firstContact = false; // the channel stays open: the next request on it is not the first any more
  return `End-to-end encrypted: the server cannot read it. Key of "${c.name}": ${c.fingerprint}${first ? `\nFIRST TIME with this device: to be sure it is really "${c.name}", compare that key with \`doroko fingerprint\` run on it.` : ""}`;
};
