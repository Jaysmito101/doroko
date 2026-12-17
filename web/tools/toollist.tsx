import { useState } from "preact/hooks";
import type { CustomToolView } from "../../shared/bridge.ts";
import { rpc, toast, useLoad } from "../api.ts";
import { Icon } from "../icons.tsx";
import { Badge, Button, Card, Empty, ErrorBox, IconButton, Notice, Spinner } from "../ui.tsx";
import { KIND, isMissing, type Ws } from "./common.ts";
import { ToolEditor, blank, fromTool, type Draft } from "./tooleditor.tsx";
import { ToolTest } from "./tooltest.tsx";

const groupOf = (t: CustomToolView) => t.group ?? "general";
/** Group names in the order agents see them: "general" first, then alphabetical. */
function byGroup(list: CustomToolView[]): [string, CustomToolView[]][] {
  const m = new Map<string, CustomToolView[]>();
  for (const t of list) (m.get(groupOf(t)) ?? m.set(groupOf(t), []).get(groupOf(t))!).push(t);
  return [...m].sort(([a], [b]) => (a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b)));
}

/** The person's tools and skills, laid out as agents browse them: tools, then skills, each by group. */
export function ToolsList({ devId, ws, wsName }: { devId: string; ws: Ws[]; wsName: (id?: string) => string }) {
  const list = useLoad(() => rpc<CustomToolView[]>(devId, "tools.list"), [devId]);
  const [edit, setEdit] = useState<Draft | null>(null);
  const [test, setTest] = useState<CustomToolView | null>(null);
  const remove = async (t: CustomToolView) => {
    if (!confirm(`Delete ${t.kind === "skill" ? "skill" : "tool"} “${t.name}”?`)) return;
    try { await rpc(devId, "tools.delete", { id: t.id }); list.reload(); } catch (e) { toast((e as Error).message, true); }
  };
  if (list.error) return isMissing(list.error) ? <Notice tone="warn">This device's daemon is too old for agent tools. Update it first.</Notice> : <ErrorBox msg={list.error} retry={list.reload} />;
  if (!list.data) return <Spinner />;
  const all = list.data;
  const groups = [...new Set(all.map(groupOf))].sort();
  const row = (t: CustomToolView) => (
    <div class={"item" + (t.enabled ? "" : " item-off")} key={t.id}>
      <div class="item-lead grow"><Icon name={KIND[t.kind].icon} size={16} />
        <div class="item-main"><div class="item-title mono">{t.name}</div><div class="item-sub">{t.description || KIND[t.kind].label}</div>
          <div class="tool-badges">
            <Badge>{KIND[t.kind].label}</Badge>{t.ws && <Badge>{wsName(t.ws)}</Badge>}{t.pinned && <Badge tone="accent">pinned</Badge>}{!t.enabled && <Badge tone="warn">Off</Badge>}
            {t.params.length > 0 && <Badge>{t.params.length} input{t.params.length === 1 ? "" : "s"}</Badge>}
          </div></div></div>
      <div class="item-end">
        {t.kind !== "skill" && <IconButton icon="play" label={`Test ${t.name}`} onClick={() => setTest(t)} />}
        <IconButton icon="pencil" label={`Edit ${t.name}`} onClick={() => setEdit(fromTool(t))} />
        <IconButton icon="trash" label={`Delete ${t.name}`} onClick={() => void remove(t)} />
      </div>
    </div>
  );
  const section = (title: string, items: CustomToolView[]) => items.length > 0 && (
    <div class="stack tight">
      <h3 class="eyebrow">{title} · {items.length}</h3>
      {byGroup(items).map(([g, ts]) => (
        <div key={g} class="tool-group">
          {byGroup(items).length > 1 || g !== "general" ? <div class="tool-group-head"><span class="mono">{g}</span><span class="faint xs">{ts.length}</span></div> : null}
          <div class="list">{ts.map(row)}</div>
        </div>
      ))}
    </div>
  );
  return (
    <>
      <div class="row"><p class="faint small grow">Agents started from Doroko reach these through the Doroko bridge, group by group. Pin the few they should always see.</p>
        <Button sm primary icon="plus" onClick={() => setEdit(blank("script"))}>Add</Button></div>
      {all.length === 0 ? <Card><Empty icon="tool" title="No tools or skills yet">
        <p class="small">Give agents a deploy script, a call to your API (with its key kept on the device), or written instructions for recurring tasks.</p>
      </Empty></Card> : <>
        {section("Tools", all.filter((t) => t.kind !== "skill"))}
        {section("Skills", all.filter((t) => t.kind === "skill"))}
      </>}
      {edit && <ToolEditor devId={devId} ws={ws} draft={edit} groups={groups} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); list.reload(); }} />}
      {test && <ToolTest devId={devId} ws={ws} tool={test} onClose={() => setTest(null)} />}
    </>
  );
}
