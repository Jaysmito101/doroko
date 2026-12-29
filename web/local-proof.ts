import { BASE } from "./build.ts";
export async function matchesProof(proof: unknown, hash: string): Promise<boolean> {
  if (typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) return false;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("") === hash;
}

// The dashboard uses COOP same-origin. Return the proof to the waiting tab
// without an opener, persistent storage or sending it to the server.
export function finishLocalCheck() {
  const match = /^#local-check=([a-f0-9]{48})\.([a-f0-9]{64})$/.exec(location.hash);
  if (!match) return false;
  history.replaceState(null, "", BASE);
  const channel = new BroadcastChannel("doroko-local-" + match[1]);
  channel.postMessage(match[2]);
  channel.close();
  document.body.textContent = "Return to the Doroko tab where you started verification.";
  window.close();
  return true;
}
