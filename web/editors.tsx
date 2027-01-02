import { EDITOR_FROM, type EditorView } from "../shared/editor.ts";
import { useEffect } from "preact/hooks";
import { ago, rpc, toast, useLoad } from "./api.ts";
import { Badge, Button, Item, List, Notice } from "./ui.tsx";

/** The code editors on a device that may use its chats (daemon/editor.ts): approve the one that asks, remove one. */
export function useEditors({ id, online, protocol }: { id: string; online: boolean; protocol: number }) {
  const able = online && protocol >= EDITOR_FROM, { data, reload } = useLoad<EditorView | null>(() => able ? rpc(id, "editor.list") : Promise.resolve(null), [id, able]);
  // No event says that an editor asks, and somebody with the code before them should not have to wait for it here.
  useEffect(() => { if (!able) return; const t = setInterval(() => { if (!document.hidden) void reload(); }, 3000); return () => clearInterval(t); }, [id, able]);
  const set = async (pk: string, trust: boolean, said: string) => {
    try { await rpc(id, "editor.set", { pk, trust }); toast(said); } catch (e) { toast((e as Error).message, true); }
    void reload();
  };
  return { data, set };
}
type Editors = ReturnType<typeof useEditors>;
/** At the top of the page: somebody waits for it. */
export const EditorsAsking = ({ editors: { data, set } }: { editors: Editors }) => <>{data?.waiting.map((w) => <Notice key={w.code} tone="warn" action={<Button sm primary onClick={() => void set(w.pk, true, "Approved")}>Approve</Button>}>
  <b>{w.name}</b> on this device wants to use its chats. Approve it only if it shows <code>{w.code}</code>.
</Notice>)}</>;
export const EditorsList = ({ editors: { data, set } }: { editors: Editors }) => <div class="stack">
  {!!data?.trusted.length && <List>{data.trusted.map((t) => <Item key={t.pk}>
    <span class="item-main grow"><span class="item-title">{t.name}</span><span class="item-sub">Approved {ago(t.at)}</span></span>
    {t.on && <Badge tone="ok">Connected</Badge>}
    <Button sm ghost danger onClick={() => { if (confirm(`Remove ${t.name}? It can no longer use the chats on this device.`)) void set(t.pk, false, "Removed"); }}>Remove</Button>
  </Item>)}</List>}
  <p class="faint small">Use Doroko inside VS Code, Cursor, Windsurf or VSCodium: run <code>doroko vscode</code> on this device. It installs the extension and keeps it up to date.</p>
</div>;
