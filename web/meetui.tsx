import { useEffect, useState } from "preact/hooks";
import { nostrBoard, tryBoard } from "../shared/board.ts";
import { MAX_MEET_RELAYS, PUBLIC_RELAYS, relayName, relayUrl, viaName, type MeetMode, type MeetView, type RelayState, type Via } from "../shared/meet.ts";
import { toast } from "./api.ts";
import { STATIC } from "./build.ts";
import { deviceNameOf } from "./devicekeys.ts";
import { meetView, setMeet } from "./meet.ts";
import { Button, Card, Field, Section, Segmented, Sheet } from "./ui.tsx";

/** What introduced this browser and a device: "Met through nos.lol". */
export const metText = (v: Via | undefined) => v ? `Met through ${viaName(v, deviceNameOf)}` : "";

const seen = (s: RelayState | undefined) => !s || s.state === "idle" || s.state === "connecting" ? "connecting…" : s.state === "open" ? s.ms !== undefined ? `${s.ms} ms from your device` : "works from your device" : `not working from your device: ${s.error ?? "no answer"}`;

/**
 * Account → Finding devices: whether browsers and devices are introduced to each other by public relays or by the Doroko server. A choice
 * all the owner's devices share (web/meet.ts).
 */
export function FindDevices() {
  const [view, setView] = useState<MeetView | null>(null), [problem, setProblem] = useState(""), [busy, setBusy] = useState(false), [adding, setAdding] = useState(false);
  const [tested, setTested] = useState<Record<string, string>>({});
  const mode = view?.settings?.mode ?? "off", relays = view?.settings?.relays ?? PUBLIC_RELAYS, on = mode !== "off";
  const load = () => meetView().then((v) => { setView(v); setProblem(""); }, (e: Error) => setProblem(e.message));
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (!on) return; const t = setInterval(() => { if (!document.hidden) void load(); }, 5000); return () => clearInterval(t); }, [on]);
  const save = async (change: { mode?: MeetMode; relays?: string[] }, done: string) => {
    setBusy(true);
    try { setView(await setMeet(change)); setProblem(""); toast(done); return true; }
    catch (e) { toast((e as Error).message, true); return false; }
    finally { setBusy(false); }
  };
  const test = async (url: string) => {
    setTested((t) => ({ ...t, [url]: "testing…" }));
    const board = nostrBoard(url);
    const said = await tryBoard(board).then((ms) => `${ms} ms from this browser`, (e: Error) => `does not work from this browser: ${e.message}`);
    board.close();
    setTested((t) => ({ ...t, [url]: said }));
  };
  const remove = (url: string) => {
    if (relays.length === 1) return toast(STATIC ? "Add another relay first: without one nothing finds your devices" : "Add another relay first, or choose Server only to stop using them", true);
    if (confirm(`Stop using ${relayName(url)}?`)) void save({ relays: relays.filter((u) => u !== url) }, "Relay removed");
  };
  return (
    <Section title="Finding devices" action={<Button sm icon="plus" disabled={!view || busy || relays.length >= MAX_MEET_RELAYS} onClick={() => setAdding(true)}>Add relay</Button>}>
      <Card class="stack">
        <p class="faint small">Before a browser and a device connect directly, something has to introduce them. Public relays can do that instead of the Doroko server, so you reach your devices even while it is down. If one way does not answer, the other is tried.</p>
        {!STATIC && <Segmented label="Find devices through" value={mode} disabled={!view || busy} onChange={(m) => { if (m !== mode) void save({ mode: m }, m === "off" ? "Relays off" : m === "relays" ? "Relays first" : "Server first"); }}
          options={[["relays", "Relays first"], ["server", "Server first"], ["off", "Server only"]]} />}
        <p class="faint small">A relay sees the IP addresses of your browsers and devices, and when and how much they send. It cannot read or change it, or tell whose it is.{!STATIC && <> Devices that use no server are only found this way.</>}</p>
        {problem && <p class="faint small">{problem}</p>}
        {view && <div class="list">{relays.map((url) => (
          <div class="item" key={url}>
            <span class="item-main"><span class="item-title mono truncate">{relayName(url)}</span>
              <span class="item-sub">{tested[url] ?? (on ? seen(view.relays.find((r) => r.url === url)) : "not in use")}</span></span>
            <Button sm ghost disabled={tested[url] === "testing…"} onClick={() => void test(url)}>Test</Button>
            <Button sm ghost danger disabled={busy} onClick={() => remove(url)}>Remove</Button>
          </div>
        ))}</div>}
      </Card>
      {adding && <AddMeetRelay have={relays} onClose={() => setAdding(false)} onAdd={async (url) => { if (await save({ relays: [...relays, url] }, "Relay added")) setAdding(false); }} />}
    </Section>
  );
}

function AddMeetRelay({ have, onClose, onAdd }: { have: string[]; onClose: () => void; onAdd: (url: string) => Promise<void> }) {
  const [text, setText] = useState(""), [busy, setBusy] = useState(false);
  const missing = PUBLIC_RELAYS.filter((u) => !have.includes(u));
  const add = async (raw: string) => {
    const url = relayUrl(raw.includes("://") ? raw : "wss://" + raw.trim());
    if (!url) return toast("Enter an address like wss://relay.example.com", true);
    if (have.includes(url)) return toast("That one is in the list already", true);
    setBusy(true); await onAdd(url); setBusy(false);
  };
  return (
    <Sheet title="Add a relay" onClose={onClose}>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void add(text); }}>
        <Field label="Address" id="meet-url" hint="A Nostr relay that takes messages from anyone. It can be your own.">
          <input id="meet-url" class="mono" autocomplete="off" spellcheck={false} placeholder="wss://relay.example.com" value={text} onInput={(e) => setText(e.currentTarget.value)} />
        </Field>
        {missing.length > 0 && <div class="cluster">{missing.map((u) => <Button sm key={u} disabled={busy} onClick={() => void add(u)}>{relayName(u)}</Button>)}</div>}
        <Button primary block type="submit" disabled={busy || !text.trim()}>{busy ? "Adding…" : "Add relay"}</Button>
      </form>
    </Sheet>
  );
}
