
import { clipboardText, droppedPaths, useLocal } from "../local.tsx";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { fmtSize, toast } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Menu, type MenuItem } from "../menu.tsx";
import { type Picked, prepareFile } from "./images.ts";
import { back, forward, fresh, remember } from "./history.ts";
import { SuggestList, type Suggestion, suggestKey } from "./suggest.tsx";
import { mentionsIn, selectedTagsIn, type OutgoingTag } from "./mentions.ts";

export type { OutgoingTag } from "./mentions.ts";
export type Outgoing = { text: string; /** Pictures and files. */ images: Picked[]; /** File paths referenced in the message. */ mentions: string[]; /** Selected people, paired with the visible handle that was inserted. */ tags?: OutgoingTag[]; /** How much of them has been sent, 0 to 1. */ onProgress?: (part: number) => void };
/** Words to put in the box from outside (a starter, "edit and send again"). A new `n` applies it, even with the same text. */
/** Text put in the box from outside; `append` keeps what was already typed. */
export type Prefill = { text: string; n: number; append?: boolean };
export const quoted = (text: string) => text.split("\n").map((l) => "> " + l).join("\n") + "\n\n";
/** A "/name" command the box runs instead of sending ("/compact", "/fork"…). `arg`: what it takes after the name, if anything. */
export type SlashCommand = { name: string; hint: string; icon?: Suggestion["icon"]; arg?: string; run: (arg: string) => void };

const coarse = () => typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
function fitDraft(box: HTMLTextAreaElement) {
  box.style.height = "auto";
  box.style.height = Math.min(box.scrollHeight, 220) + "px";
}
const HIST = "doroko-sent";
const loadHistory = (): string[] => { try { const v = JSON.parse(sessionStorage.getItem(HIST) ?? "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(-30) : []; } catch { return []; } };
const saveHistory = (l: string[]) => { try { sessionStorage.setItem(HIST, JSON.stringify(l)); } catch { /* private mode */ } };
const draftKey = (k: string) => "doroko-draft-" + k;
const readDraft = (k: string) => { try { return sessionStorage.getItem(draftKey(k)) ?? ""; } catch { return ""; } };
/** Leave a message in a conversation's box, after what is already there, for when it is opened. */
export const appendDraft = (k: string, v: string) => { const old = readDraft(k); writeDraft(k, old.trim() ? old.trimEnd() + "\n\n" + v : v); };
const writeDraft = (k: string, v: string) => { try { v ? sessionStorage.setItem(draftKey(k), v) : sessionStorage.removeItem(draftKey(k)); } catch { /* private mode */ } };

/** The @word being typed right before the caret, if any. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([^\s@]{0,120})$/.exec(text.slice(0, caret));
  return m ? { start: caret - m[2]!.length - 1, query: m[2]! } : null;
}

/**
 * A rich prompt box: grows with its text, takes pasted/dropped/chosen images, completes people and file @tags, and sends with
 * Enter (desktop) or the button (always). While a reply runs the button stops it; type something and it sends that as a redirection, with Stop
 * beside it. `floating` is the chat's form (a card centred under the conversation; on phones one row, with the extras behind "+").
 * It knows nothing about agents: the owner decides what "send" does and what files can be suggested.
 */
export function Composer({ dev, workspace, id, onSend, onStop, onQueue, running, disabled, placeholder, suggestFiles, allowImages = true, maxLength = 8000, tools, more = [], notice, foot, floating, prefill, commands, people }: {
  dev?: string; workspace?: string; id: string; onSend: (o: Outgoing) => Promise<boolean | void> | boolean | void; onStop?: () => void; running?: boolean; disabled?: boolean;
  /** While running: queue the message to be sent when the reply finishes. Without it, a running reply can only be stopped. */
  onQueue?: (o: Outgoing) => Promise<boolean | void> | boolean | void;
  placeholder?: string; suggestFiles?: (q: string) => Promise<string[]>; allowImages?: boolean; maxLength?: number; tools?: ComponentChildren; notice?: ComponentChildren;
  /** More entries behind "+" on phones, where `tools` does not fit. */
  more?: MenuItem[];
  /** A quiet line under the box (wide screens). */
  foot?: ComponentChildren; floating?: boolean; prefill?: Prefill;
  /** Slash commands: typing "/" at the start offers them; Enter on "/name …" runs one instead of sending. */
  commands?: SlashCommand[];
  /** Who can be tagged with @, offered before files. `id`: what is written after the @. */
  people?: Suggestion[];
}) {
  const [text, setText] = useState(() => readDraft(id));
  const [images, setImages] = useState<Picked[]>([]);
  const [sending, setSending] = useState(false), [progress, setProgress] = useState<number | null>(null);
  const [caret, setCaret] = useState(0);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [active, setActive] = useState(0);
  const local = useLocal(dev || "");
  const [dragging, setDragging] = useState(false);
  const chosen = useRef(new Set<string>());
  const chosenPeople = useRef(new Map<string, string>());
  const box = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const token = useRef(0);
  const recall = useRef(fresh());

  useEffect(() => { setText(readDraft(id)); setImages([]); chosen.current = new Set(); chosenPeople.current = new Map(); }, [id]);
  useEffect(() => { writeDraft(id, text); }, [text, id]);
  useEffect(() => { if (box.current) fitDraft(box.current); }, [text]);
  // Opening or resizing a side panel can rewrap the draft without changing its text.
  useEffect(() => {
    const t = box.current;
    if (!t) return;
    let width = t.offsetWidth;
    const observer = new ResizeObserver(() => {
      if (width === t.offsetWidth) return;
      width = t.offsetWidth;
      fitDraft(t);
    });
    observer.observe(t);
    return () => observer.disconnect();
  }, []);

  useEffect(() => { if (prefill) { const next = prefill.append && text.trim() ? text.trimEnd() + "\n\n" + prefill.text : prefill.text; setText(next); recall.current = fresh(); placeCaret(next, next.length); } }, [prefill?.n]);

  const m = mentionAt(text, caret);
  const [listShown, setListShown] = useState(false);
  // "/com…" at the very start, before any space: the commands that match
  const slashQ = commands?.length && /^\/[^\s]*$/.test(text.slice(0, caret)) && !text.includes("\n") ? text.slice(1, caret).toLowerCase() : null;
  const slashItems = slashQ === null ? [] : commands!.filter((c) => c.name.startsWith(slashQ)).map((c): Suggestion => ({ id: c.name, label: "/" + c.name + (c.arg ? ` ${c.arg}` : ""), hint: c.hint, icon: c.icon }));
  const [slashOff, setSlashOff] = useState(false);
  useEffect(() => { setSlashOff(false); setActive(0); }, [slashQ]);
  const slashOpen = slashItems.length > 0 && !slashOff;
  const peopleEnabled = !!people?.length;
  const canSuggestAt = !!suggestFiles || peopleEnabled;
  const open = !slashOpen && !!m && canSuggestAt && listShown;
  useEffect(() => {
    if (!m || !canSuggestAt) { setListShown(false); return; }
    const my = ++token.current;
    const t = setTimeout(async () => {
      const q = m.query.toLowerCase(), who = (people ?? []).filter((p) => p.id.toLowerCase().startsWith(q) || p.id.toLowerCase().includes("-" + q)).slice(0, 5);
      try {
        const r = suggestFiles ? await suggestFiles(m.query) : [];
        if (my !== token.current) return;
        setItems([...who, ...r.slice(0, 8 - who.length).map((raw) => {
          const dir = raw.endsWith("/"), p = dir ? raw.slice(0, -1) : raw; // a folder is offered as "name/", tagged as its path
          return { id: p, filePath: p, label: (p.split("/").pop() ?? p) + (dir ? "/" : ""), hint: p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "", icon: dir ? ("folder" as const) : ("file" as const) };
        })]);
        setActive(0); setListShown(true);
      } catch {
        if (my === token.current) { setItems(who); setActive(0); setListShown(peopleEnabled); }
      }
    }, 120);
    return () => clearTimeout(t);
  }, [m?.start, m?.query, !!suggestFiles, people]);

  const addFiles = async (files: Iterable<File>) => {
    for (const f of files) {
      try { const p = await prepareFile(f, !!allowImages); setImages((cur) => [...cur, p]); }
      catch (e) { toast((e as Error).message, true); }
    }
  };
  /** Put the caret at `pos` once the new text is on screen, but only if the person has not typed in the meantime (moving it then would scramble what they typed). */
  const placeCaret = (expected: string, pos: number) => requestAnimationFrame(() => {
    const t = box.current; if (!t) return;
    t.focus();
    if (t.value === expected) { t.setSelectionRange(pos, pos); setCaret(pos); }
  });
  const tag = () => {
    const t = box.current; if (!t) return;
    const p = t.selectionStart ?? text.length, pre = text.slice(0, p), gap = pre && !/\s$/.test(pre) ? " " : "", next = pre + gap + "@" + text.slice(p);
    setText(next); placeCaret(next, p + gap.length + 1);
  };
  const pick = (s: Suggestion | undefined) => {
    if (!s || !m) return;
    const after = text.slice(caret);
    const next = text.slice(0, m.start) + "@" + s.id + " " + after.replace(/^\S*/, "");
    if (s.filePath) { chosen.current.add(s.filePath); chosenPeople.current.delete(s.id); }
    else if (s.personId) { chosen.current.delete(s.id); chosenPeople.current.set(s.id, s.personId); }
    setText(next); setListShown(false);
    const pos = m.start + s.id.length + 2;
    placeCaret(next, pos);
  };

  /** "/name rest": the command and what follows it, when the text is one. */
  const commandIn = (t: string) => { const c = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(t.trim()); const cmd = c && commands?.find((x) => x.name === c[1]!.toLowerCase()); return cmd ? { cmd, arg: (c![2] ?? "").trim() } : null; };
  const runCommand = (cmd: SlashCommand, arg: string) => { setText(""); writeDraft(id, ""); cmd.run(arg); };
  const pickSlash = (sug: Suggestion | undefined) => {
    const cmd = sug && commands?.find((c) => c.name === sug.id);
    if (!cmd) return;
    if (cmd.arg) { const next = "/" + cmd.name + " "; setText(next); placeCaret(next, next.length); setSlashOff(true); }
    else runCommand(cmd, "");
  };

  const queueing = !!running && !!onQueue;
  const canSend = !disabled && !sending && (!running || queueing || !!commandIn(text)) && (text.trim().length > 0) && text.length <= maxLength;
  const [launched, setLaunched] = useState(0); // plays the send animation, once per message
  const send = async () => {
    const c = commandIn(text);
    if (c && !disabled) { runCommand(c.cmd, c.arg); return; }
    if (!canSend) return;
    setSending(true); setLaunched((n) => n + 1);
    try {
      const ok = await (queueing ? onQueue! : onSend)({ text: text.trim(), images, mentions: mentionsIn(text, chosen.current), tags: selectedTagsIn(text, chosenPeople.current), ...(images.length ? { onProgress: setProgress } : {}) });
      if (ok !== false) {
        saveHistory(remember(loadHistory(), text)); recall.current = fresh(); setText(""); writeDraft(id, ""); setImages([]); chosen.current = new Set(); chosenPeople.current = new Map(); }
    } finally { setSending(false); setProgress(null); }
  };

  const onKey = (e: KeyboardEvent) => {
    if (slashOpen && suggestKey(e, { count: slashItems.length, active, setActive, pick: () => pickSlash(slashItems[active]), close: () => setSlashOff(true) })) return;
    if (open && suggestKey(e, { count: items.length, active, setActive, pick: () => pick(items[active]), close: () => setListShown(false) })) return;
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !open) {
      const step = e.key === "ArrowUp" ? back(loadHistory(), recall.current, text) : forward(loadHistory(), recall.current);
      if (step) { e.preventDefault(); recall.current = step.r; setText(step.text); setCaret(step.text.length); return; } // the browser puts the caret at the end of a value that is set programmatically
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && (e.ctrlKey || e.metaKey || !coarse())) { e.preventDefault(); void send(); }
  };

  const canSendWhileWorking = queueing && text.trim().length > 0;
  return (
    <div class={"composer" + (floating ? " floating" : "") + (dragging ? " drag" : "") + (running ? " running" : "")}
      onDragOver={(e) => { if (!disabled && e.dataTransfer?.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { setDragging(false);
        const files = Array.from(e.dataTransfer?.files ?? []);
        if (disabled || !files.length) return;
        // on this machine: a file that is in the workspace is named rather than copied
        if (local && dev && workspace && (e.shiftKey || files.some(f => !f.type.startsWith("image/")))) {
          e.preventDefault();
          void droppedPaths(dev, workspace, files.map(f => f.name)).then(paths => {
            if (paths) setText(old => (old + " " + paths).trimStart());
          }).catch(() => addFiles(files));
          return;
        }
        e.preventDefault(); void addFiles(files); }}>
      {notice}
      {open && <SuggestList id={id + "-sug"} items={items} active={active} onPick={pick} onHover={setActive} above empty={suggestFiles ? "No matching suggestions" : "No matching people"} />}
      {slashOpen && <SuggestList id={id + "-sug"} items={slashItems} active={active} onPick={pickSlash} onHover={setActive} above empty="No such command" />}
      <div class="composer-box">
        {images.length > 0 && (
          <div class="composer-imgs">
            {images.map((im, i) => (
              <div class={"composer-img" + (im.url ? "" : " composer-file")} key={im.key}>
                {im.url ? <img src={im.url} alt={im.name} /> : <><Icon name="file" size={16} /><span><b class="truncate">{im.name}</b><span class="faint">{fmtSize(im.blob.size)}</span></span></>}
                <button type="button" aria-label={`Remove ${im.name}`} onClick={() => { setImages(images.filter((_, k) => k !== i)); }}><Icon name="x" size={12} /></button>
              </div>
            ))}
          </div>
        )}
        <textarea ref={box} id={id} rows={1} value={text} maxLength={maxLength} disabled={disabled} aria-label="Message" placeholder={placeholder}
          aria-haspopup={canSuggestAt ? "listbox" : undefined} aria-expanded={canSuggestAt ? open : undefined} aria-controls={open ? id + "-sug" : undefined} aria-autocomplete={canSuggestAt ? "list" : undefined}
          aria-activedescendant={open && items[active] ? `${id}-sug-${active}` : undefined}
          enterkeyhint={coarse() ? "enter" : "send"} autocapitalize="sentences"
          onInput={(e) => { const t = e.target as HTMLTextAreaElement; recall.current = fresh(); setText(t.value); setCaret(t.selectionStart ?? t.value.length); }}
          onKeyDown={onKey}
          onKeyUp={(e) => { const t = e.target as HTMLTextAreaElement; if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) setCaret(t.selectionStart ?? 0); }}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onPaste={(e) => {
            const fs = Array.from(e.clipboardData?.files ?? []);
            if (fs.length) { e.preventDefault(); void addFiles(fs); }
          }} />
        <div class="composer-bar">
          <div class="composer-tools">
            <button type="button" class="btn btn-ghost btn-icon composer-extra" aria-label="Attach files" title="Attach images or files (or paste / drop them)" disabled={disabled} onClick={() => file.current?.click()}><Icon name="attach" size={18} /></button>
            <input ref={file} type="file" multiple hidden onChange={(e) => { const t = e.target as HTMLInputElement; void addFiles(Array.from(t.files ?? [])); t.value = ""; }} />
            {suggestFiles && <button type="button" class="btn btn-ghost btn-icon composer-extra" aria-label="Tag a file" title="Tag a file with @" disabled={disabled} onClick={tag}><span class="at">@</span></button>}
            {floating && <Menu class="composer-plus" icon="plus" label="Add to message" title="Add to message" items={[
              { icon: "attach", label: "Attach files", hint: "Photos, documents, anything", onClick: () => file.current?.click() },
              { icon: "file", label: "Paste from Doroko", onClick: () => {
                const value = clipboardText();
                if (value) setText(old => old + value); else toast("No text in the Doroko clipboard");
              } },
              !!suggestFiles && { icon: "file", label: "Tag a file or folder", hint: "Or type @ in the message", onClick: tag }, ...more,
            ]} />}
            {tools}
          </div>
          {progress !== null && progress < 1 && <span class="faint xs" role="status">Sending {Math.round(progress * 100)}%</span>}
          {text.length > maxLength * 0.9 && <span class="faint xs">{maxLength - text.length} left</span>}
          <div class="composer-actions">
            {launched > 0 && <span class="send-burst" key={launched} aria-hidden="true"><Icon name="arrow-up" size={18} /></span>}
            {running && (canSendWhileWorking
              ? <button type="button" class="btn btn-ghost btn-icon composer-stop" onClick={onStop} aria-label="Stop" title="Stop the agent"><Icon name="stop" size={16} /></button>
              : <button type="button" class="btn btn-icon composer-send stopping" onClick={onStop} aria-label="Stop" title="Stop the agent"><Icon name="stop" size={16} /></button>)}
            {(!running || canSendWhileWorking) && <button type="button" class="btn btn-primary btn-icon composer-send" disabled={!canSend} onClick={send} aria-label={sending ? "Sending" : queueing ? "Queue" : "Send"} title={queueing ? "Queue: sent when the agent finishes (Send now on it interrupts)" : coarse() ? "Send" : "Send (Enter)"}><Icon name="send" size={16} /></button>}
          </div>
        </div>
      </div>
      {foot && <p class="composer-foot faint xs">{foot}</p>}
    </div>
  );
}
