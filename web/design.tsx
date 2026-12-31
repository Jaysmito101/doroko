import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { toast } from "./api.ts";
import { TOKENS, type TokenShow } from "./designtokens.ts";
import { Icon, ICON_NAMES } from "./icons.tsx";
import { Menu } from "./menu.tsx";
import { href } from "./router.ts";
import { applyTheme } from "./theme.ts";
import { Badge, Button, Card, Disclosure, Dot, Empty, ErrorBoundary, ErrorBox, Field, FilePath, Header, IconButton, Item, LinkButton, List, Notice, Section, Segmented, Select, Sheet, Spinner, Stat, Stats, Tabs, type Tone } from "./ui.tsx";

/**
 * #/design: every token and shared component, drawn with the real ones, so it shows what the app looks like now. For whoever builds pages; the
 * rules are in docs/design.md. A new token or component has to be added here (design.test.ts).
 */
const TONES: Tone[] = ["neutral", "ok", "warn", "danger", "accent"];
const PLACES = ["Berlin", "Kolkata", "Lagos", "Lima", "Lisbon", "Nairobi", "Oslo", "Quito", "Seoul", "Tokyo"];

function Sample({ show, name }: { show: TokenShow; name: string }) {
  const v = `var(--${name})`;
  if (show === "colour") return <span class="ds-swatch" style={{ background: v }} />;
  if (show === "text") return <span style={{ fontSize: v }}>Aa</span>;
  if (show === "font") return <span style={{ fontFamily: v }}>Aa 01</span>;
  if (show === "space") return <span class="ds-bar" style={{ width: v }} />;
  if (show === "corner") return <span class="ds-box" style={{ borderRadius: v }} />;
  if (show === "shadow") return <span class="ds-box" style={{ boxShadow: v }} />;
  return null;
}
/** The value as it is on this screen, so a phone shows the phone's sizes. */
function Tokens({ look }: { look: string }) {
  const box = useRef<HTMLDivElement>(null), [now, setNow] = useState<Record<string, string>>({});
  useEffect(() => {
    const read = () => { const css = getComputedStyle(box.current!); setNow(Object.fromEntries(TOKENS.flatMap((g) => g.tokens).map(([n]) => [n, css.getPropertyValue("--" + n).trim()]))); };
    const wide = matchMedia("(max-width: 700px)"), dark = matchMedia("(prefers-color-scheme: dark)");
    read();
    for (const m of [wide, dark]) m.addEventListener("change", read);
    return () => { for (const m of [wide, dark]) m.removeEventListener("change", read); };
  }, [look]);
  return (
    <div class="stack loose" ref={box}>
      {TOKENS.map((g) => (
        <Section key={g.title} title={g.title}>
          <div class="ds-tokens">
            {g.tokens.map(([name, use]) => (
              <div class="ds-token" key={name}>
                {g.show !== "size" && <div class="ds-sample"><Sample show={g.show} name={name} /></div>}
                <div class="ds-words"><code>--{name}</code><span class="small">{use}</span>{g.show !== "font" && g.show !== "shadow" && <span class="xs faint truncate">{now[name]}</span>}</div>
              </div>
            ))}
          </div>
        </Section>
      ))}
    </div>
  );
}

/** One component: its name, when to use it, and the real thing. */
const Show = ({ name, use, children }: { name: string; use: string; children: ComponentChildren }) => (
  <Section title={name}><p class="small muted">{use}</p><Card><div class="stack">{children}</div></Card></Section>
);

function Crash(): never { throw new Error("An example of a crash"); }

function Components() {
  const [seg, setSeg] = useState("all"), [place, setPlace] = useState("Oslo"), [size, setSize] = useState("");
  const [sheet, setSheet] = useState<"" | "small" | "large" | "big">(""), [crash, setCrash] = useState(false), [row, setRow] = useState(1);
  const nothing = () => toast("Only an example");
  return (
    <div class="stack loose">
      <Show name="Button" use="Every action. One primary at most in a view; danger only for what cannot be undone.">
        <div class="cluster"><Button primary onClick={nothing}>Primary</Button><Button onClick={nothing}>Default</Button><Button ghost onClick={nothing}>Ghost</Button><Button danger onClick={nothing}>Danger</Button><Button link onClick={nothing}>Link</Button></div>
        <div class="cluster"><Button primary disabled>Primary</Button><Button disabled>Default</Button><Button ghost disabled>Ghost</Button><Button danger disabled>Danger</Button><Button link disabled>Link</Button></div>
        <div class="cluster"><Button sm primary icon="check" onClick={nothing}>Small</Button><Button sm icon="search" onClick={nothing}>Small</Button><Button icon="folder" onClick={nothing}>With icon</Button></div>
        <Button block onClick={nothing}>Block, for the end of a form on a phone</Button>
      </Show>
      <Show name="IconButton" use="An action whose icon everyone knows. The label is read out and shown on hover.">
        <div class="cluster"><IconButton icon="search" label="Search" onClick={nothing} /><IconButton icon="x" label="Close" onClick={nothing} /><IconButton icon="history" label="History" disabled /></div>
      </Show>
      <Show name="LinkButton" use="Goes to another page but should look like a button.">
        <div class="cluster"><LinkButton href={href(["design"])}>Link</LinkButton></div><LinkButton block href={href(["design"])}>Block</LinkButton>
      </Show>
      <Show name="Menu" use="More than two actions on one thing. A popover on a computer, a sheet on a phone.">
        <div class="cluster"><Menu label="More" title="Example" start note="A note, when one is needed." items={[{ icon: "file", label: "Open", onClick: nothing }, { icon: "history", label: "History", hint: "With a second line", onClick: nothing }, { icon: "x", label: "Remove", danger: true, onClick: nothing }]} /></div>
      </Show>
      <Section title="Card">
        <p class="small muted">Things that belong together. Not a card inside a card: use a List or a line.</p>
        <Card>A card</Card><Card tap role="button" tabIndex={0} onClick={nothing}>A card to tap</Card>
      </Section>
      <Show name="Section" use="A titled part of a page, with at most one action beside the title.">
        <Section title="Title" action={<Button sm ghost onClick={nothing}>Action</Button>}><span>What is in it</span></Section>
      </Show>
      <Show name="Badge" use="A state or a count in a word or two. The colour says how it is, never what kind it is.">
        <div class="cluster">{TONES.map((t) => <Badge key={t} tone={t}>{t}</Badge>)}<Badge mono>a1b2c3d</Badge></div>
      </Show>
      <Show name="Dot" use="Whether a device is there."><div class="cluster"><Dot on /> Online <Dot on={false} /> Offline</div></Show>
      <Show name="Notice" use="Something to know about this page, where it matters. For the result of an action, use a toast.">
        {TONES.map((t) => <Notice key={t} tone={t}>A notice with the tone {t}.</Notice>)}
        <Notice tone="warn" action={<Button sm onClick={nothing}>Fix it</Button>}>With an action.</Notice>
      </Show>
      <Show name="toast" use="The short result of what was just done.">
        <div class="cluster"><Button onClick={() => toast("Saved")}>It worked</Button><Button onClick={() => toast("Could not save", true)}>It failed</Button></div>
      </Show>
      <Show name="Spinner, ErrorBox, Empty" use="Every list and page has all three: loading, failed (with a way to retry) and nothing there yet (with what to do).">
        <Spinner /><ErrorBox msg="Could not load." retry={nothing} /><Empty icon="folder" title="Nothing here yet"><Button sm onClick={nothing}>Add one</Button></Empty>
      </Show>
      <Show name="List and Item" use="Rows. A link with href, a button with onClick; never a handmade row.">
        <List>
          {["First", "Second", "Third"].map((t, i) => <Item key={t} selected={row === i} onClick={() => setRow(i)}><span class="item-title">{t}</span><span class="item-end">{row === i ? "Selected" : ""}</span></Item>)}
          <Item disabled onClick={nothing}><span class="item-title">Disabled</span></Item>
          <Item href={href(["design"])} col><span class="item-title">In two lines</span><span class="item-sub">With col, and a link</span></Item>
          <Item><span class="item-title">Only to read</span></Item>
        </List>
      </Show>
      <Show name="Stats" use="A few numbers side by side."><Stats><Stat label="Requests">1,204</Stat><Stat label="State"><Dot on /> Online</Stat></Stats></Show>
      <Show name="Disclosure" use="What few people need most of the time. Closed at first.">
        <Disclosure title="Closed" icon="folder" meta="3 files">Inside</Disclosure><Disclosure title="Open" defaultOpen>Inside</Disclosure><Disclosure title="Flat, inside a card" flat>Inside</Disclosure>
      </Show>
      <Show name="Field" use="A label above, a hint below, any input inside.">
        <Field label="Name" id="ds-name" hint="A hint, when the label is not enough."><input id="ds-name" placeholder="Placeholder" /></Field>
        <Field label="Disabled" id="ds-off"><input id="ds-off" value="Cannot be changed" disabled /></Field>
        <Field label="Longer text" id="ds-long"><textarea id="ds-long" rows={3} /></Field>
      </Show>
      <Show name="Segmented" use="Two to four choices that switch what is shown right away.">
        <div class="cluster"><Segmented label="Show" value={seg} onChange={setSeg} options={[["all", "All"], ["new", "New", 3], ["done", "Done"]]} /></div>
        <div class="cluster"><Segmented label="Show, disabled" disabled value="all" onChange={setSeg} options={[["all", "All"], ["new", "New"]]} /></div>
      </Show>
      <Show name="Select" use="One choice of many. It gets a search box by itself when there are more than eight.">
        <Select label="Place" value={place} onChange={setPlace} options={PLACES.map((p) => ({ value: p, label: p }))} />
        <Select label="Size" placeholder="Nothing chosen" value={size} onChange={setSize} options={[{ value: "s", label: "Small" }, { value: "l", label: "Large", hint: "with a hint" }, { value: "x", label: "Huge", disabled: true }]} />
        <Select label="None" value="" onChange={setSize} options={[]} empty="Nothing to choose" />
        <div class="cluster">Small and in a line <Select sm inline label="Place, small" value={place} onChange={setPlace} options={PLACES.slice(4, 8).map((p) => ({ value: p, label: p }))} /></div>
      </Show>
      <Show name="Sheet" use="A task that comes back to this page. From below on a phone, in the middle on a computer.">
        <div class="cluster">{(["small", "large", "big"] as const).map((s) => <Button key={s} onClick={() => setSheet(s)}>Open {s}</Button>)}</div>
      </Show>
      <Show name="FilePath" use="The name first, the folder after it."><FilePath path="web/styles/tokens.css" /></Show>
      <Show name="ErrorBoundary" use="Around each page already: a crash there leaves the rest of the app working.">
        {crash ? <ErrorBoundary><Crash /></ErrorBoundary> : <div class="cluster"><Button onClick={() => setCrash(true)}>Crash here</Button></div>}
      </Show>
      {sheet && <Sheet title={`A ${sheet} sheet`} large={sheet === "large"} big={sheet === "big"} scrollable onClose={() => setSheet("")}><p>What the task needs, and nothing else.</p><Button primary onClick={() => setSheet("")}>Done</Button></Sheet>}
    </div>
  );
}

const PARTS = [["components", "Components"], ["tokens", "Colours and sizes"], ["icons", "Icons"]] as const;
export function DesignPage({ part = "components" }: { part?: string }) {
  const [look, setLook] = useState("own");
  // Only for as long as this page is open: the theme picked in Account stays as it is.
  useEffect(() => { if (look === "own") applyTheme(); else document.documentElement.setAttribute("data-theme", look); return applyTheme; }, [look]);
  return (
    <>
      <Header title="Design system"><Segmented label="Theme on this page" value={look} onChange={setLook} options={[["own", "Yours"], ["light", "Light"], ["dark", "Dark"]]} /></Header>
      <Tabs current={part} items={PARTS.map(([id, label]) => ({ id, label, href: href(["design"], { part: id }) }))} />
      <div class="page">
        {part === "tokens" ? <Tokens look={look} /> : part === "icons" ? <div class="ds-icons">{[...ICON_NAMES].sort().map((n) => <div class="ds-icon" key={n}><Icon name={n} size={20} /><span class="xs muted">{n}</span></div>)}</div> : <Components />}
      </div>
    </>
  );
}
