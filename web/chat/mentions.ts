import { MAX_TAGS, taggedIn } from "../../shared/persona.ts";

export type OutgoingTag = { handle: string; id: string };

/** Tagged files still present in the text, in order, without repeats. */
export function mentionsIn(text: string, chosen: Set<string>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) if (chosen.has(m[1]!) && !out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** Selected people whose visible handle is still present in the message, in message order. */
export function selectedTagsIn(text: string, selected: ReadonlyMap<string, string>): OutgoingTag[] {
  const handles: string[] = [];
  for (const m of text.matchAll(/(^|\s)@([\p{L}\p{N}-]+)/gu)) {
    if (/^[./\\]\S/.test(text.slice(m.index! + m[0].length))) continue;
    handles.push(m[2]!);
  }
  const out: OutgoingTag[] = [], seen = new Set<string>();
  for (const handle of handles) {
    const id = selected.get(handle);
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push({ handle, id });
  }
  return out;
}

/** Selected IDs take precedence for picked handles; manual @handles keep their legacy resolution. */
export function tagRecipients(text: string, selected: OutgoingTag[], all: { id: string; name: string }[], files: ReadonlySet<string> = new Set()): { ids: string[]; only: boolean } {
  const picked = selectedTagsIn(text, new Map(selected.map(({ id, handle }) => [handle, id])));
  const handles = new Set(picked.map((x) => x.handle.toLowerCase()));
  const withoutPicked = text.replace(/(^|\s)@([\p{L}\p{N}-]+)/gu, (whole, gap: string, handle: string, offset: number) => {
    const after = offset + gap.length + 1 + handle.length;
    return handles.has(handle.toLowerCase()) && !/^[./\\]\S/.test(text.slice(after)) ? gap + handle : whole;
  });
  const manual = taggedIn(withoutPicked, all, files), original = taggedIn(text, all, files), ids: string[] = [];
  for (const id of [...picked.map((x) => x.id), ...manual.ids]) if (!ids.includes(id) && ids.length < MAX_TAGS) ids.push(id);
  const lead = /^\s*@([\p{L}\p{N}-]+)/u.exec(text)?.[1];
  return { ids, only: original.only || picked.some((x) => x.handle === lead) };
}
