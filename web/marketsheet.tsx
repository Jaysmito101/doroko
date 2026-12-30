import { useState } from "preact/hooks";
import type { Persona } from "../shared/persona.ts";
import { SHELVES, browse, type Ready, type Shelf } from "./market.ts";
import { Avatar } from "./persona.tsx";
import { Icon } from "./icons.tsx";
import { href } from "./router.ts";
import { Button, Empty, Select, Sheet } from "./ui.tsx";

/** Ready-made characters to pick from: shelves, a search, and a closer look before one is added. */
export function Market({ have, onAdd, onClose }: { have: Persona[]; onAdd: (r: Ready) => Promise<void>; onClose: () => void }) {
  const [shelf, setShelf] = useState<Shelf | "all">("all"), [q, setQ] = useState(""), [look, setLook] = useState<Ready>(), [busy, setBusy] = useState(false);
  const there = (r: Ready) => have.find((p) => p.name === r.name), found = browse(shelf, q), mine = look && there(look);
  if (look) return <Sheet key={look.name} title={look.name} onClose={onClose} big scrollable><div class="stack">
    <div><Button sm icon="chevron-left" onClick={() => setLook(undefined)}>All characters</Button></div>
    <div class="persona-hero"><Avatar p={look} size={56} /><div class="persona-who"><div>{look.from}</div><div class="faint small">Good at {look.field}</div></div></div>
    <blockquote class="market-hello">{look.hello}</blockquote>
    <div><div class="card-title">Personality</div><p class="small">{look.voice}</p></div>
    <div><div class="card-title">Habits</div><ul class="market-list small">{look.quirks.map((x) => <li key={x}>{x}</li>)}</ul></div>
    <div><div class="card-title">Own skill: {look.skill.title}</div><p class="faint small">For {look.skill.when}</p><ol class="market-list small">{look.skill.text.split("\n").map((x) => <li key={x}>{x.replace(/^\d+\. /, "")}</li>)}</ol></div>
    <p class="faint small">It also gets the skills every agent has: getting to know you, caring, other agents, play, notes, chats, reminders and work through helpers. You can change everything about it later.</p>
    {mine ? <a class="btn btn-block" href={href(["personalities", mine.id])}>You already have {look.name}: open</a>
      : <Button block primary icon="plus" disabled={busy} onClick={() => { setBusy(true); void onAdd(look).finally(() => setBusy(false)); }}>{busy ? "Adding…" : `Add ${look.name}`}</Button>}
  </div></Sheet>;
  return <Sheet title="Browse characters" onClose={onClose} big scrollable><div class="stack">
    <p class="faint small">None of them is yours until you add it. Adding is free: it only uses your model once you talk to it.</p>
    <div class="market-find"><input type="search" value={q} placeholder="Name, series or work, like security" aria-label="Search characters" onInput={(e) => setQ(e.currentTarget.value)} />
      <Select label="Shelf" value={shelf} onChange={(v) => setShelf(v as Shelf | "all")} options={[{ value: "all", label: "All shelves" }, ...SHELVES.map(([value, label]) => ({ value, label }))]} /></div>
    {!found.length && <Empty icon="search" title="Nobody fits that">Try another word, or describe your own with New agent.</Empty>}
    {SHELVES.map(([id, label]) => { const on = found.filter((r) => r.shelf === id); return on.length > 0 && <section key={id}><div class="card-title">{label}</div>
      <div class="persona-grid">{on.map((r) => <button type="button" key={r.name} class="persona-card" onClick={() => setLook(r)}><Avatar p={r} size={44} />
        <span class="persona-card-text"><b class="truncate">{r.name}</b><span class="faint small truncate">{r.from}</span><span class="persona-meta faint xs"><span class="truncate">{r.field}</span>{there(r) && <span class="live-text"><Icon name="check" size={11} /> Added</span>}</span></span></button>)}</div></section>; })}
  </div></Sheet>;
}
