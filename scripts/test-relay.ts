import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/** A small Nostr relay for tests, as strict about notes as the real ones: `mode` makes it misbehave. Keeps what it saw. */
export function testRelay(port = 0) {
  type Sub = { kinds?: number[]; ids?: string[]; "#t"?: string[] };
  const subs = new Map<any, Map<string, Sub>>(), seen: { label: string; content: string; pubkey: string }[] = [];
  const r = { mode: "ok" as "ok" | "drop" | "refuse" | "twice" | "garble", down: false, seen, url: "", connections: () => subs.size, labels: () => [...subs.values()].flatMap((m) => [...m.values()].flatMap((f) => f["#t"] ?? [])),
    kick: () => { for (const ws of [...subs.keys()]) ws.close(); }, stop: () => server.stop(true) };
  const server = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req, srv) => !r.down && srv.upgrade(req) ? undefined : new Response("relay", { status: 503 }), websocket: {
    maxPayloadLength: 128 * 1024,
    open(ws) { subs.set(ws, new Map()); }, close(ws) { subs.delete(ws); },
    message(ws, raw) {
      const [kind, a, b] = JSON.parse(String(raw)), say = (m: unknown[], to: any = ws) => to.send(JSON.stringify(m));
      if (kind === "REQ") { subs.get(ws)!.set(a, b); say(["EOSE", a]); }
      else if (kind === "CLOSE") subs.get(ws)!.delete(a);
      else if (kind === "EVENT") {
        const id = sha256(utf8ToBytes(JSON.stringify([0, a.pubkey, a.created_at, a.kind, a.tags, a.content])));
        const valid = Buffer.from(id).toString("hex") === a.id && schnorr.verify(hexToBytes(a.sig), id, hexToBytes(a.pubkey));
        if (!valid || r.mode === "refuse") { say(["OK", a.id, false, valid ? "blocked: not here" : "invalid: bad signature"]); return; }
        say(["OK", a.id, true, ""]);
        const label = a.tags.find((t: string[]) => t[0] === "t")?.[1]; seen.push({ label, content: a.content, pubkey: a.pubkey });
        if (r.mode === "drop") return;
        const ev = r.mode === "garble" ? { ...a, content: a.content.slice(0, 40) + (a.content[40] === "A" ? "B" : "A") + a.content.slice(41) } : a;
        for (const [to, m] of subs) for (const [sub, f] of m) if (f.kinds?.includes(a.kind) && f["#t"]?.includes(label)) for (let i = 0; i < (r.mode === "twice" ? 2 : 1); i++) say(["EVENT", sub, ev], to);
      }
    },
  } });
  r.url = `ws://127.0.0.1:${server.port}`;
  return r;
}
