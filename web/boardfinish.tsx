import { useEffect, useState } from "preact/hooks";
import type { ThreadSummary } from "../shared/agentchat.ts";
import { DEFAULT_RULES, FINISHES, type Finish, type Next, type Rules } from "../shared/channelflow.ts";
import { rpc, toast } from "./api.ts";
import { useDirectory } from "./calendar/directory.tsx";
import { Notice, Sheet } from "./ui.tsx";

/** What becomes of a card that is done. One choice for the whole board. */
const TEXT: Record<Finish, { name: string; hint: string; /** To do it again by hand. */ act: string }> = {
  merge: { name: "Merge it here", act: "Merge", hint: "It is merged into the branch it started from, usually main, on this device. Nothing is pushed." },
  branch: { name: "Keep the branch", act: "Keep the branch", hint: "Nothing is merged or pushed. The branch stays on the device, for you to merge." },
  push: { name: "Push the branch", act: "Push the branch", hint: "Doroko pushes the branch to the workspace's remote. Nothing is merged." },
  pr: { name: "Open a pull request", act: "Open pull request", hint: "Doroko pushes the branch and opens a pull request on GitHub. The card is done once you merge it there. Comments and conflicts go back to its agent." },
};
export const finishOf = (meta: ThreadSummary): Finish => meta.channelRules?.finish ?? "merge";
export const finishName = (meta: ThreadSummary) => TEXT[finishOf(meta)].name;
export const finishAct = (next: Next) => TEXT[next.by ?? "merge"].act;

type Can = { ok: boolean; why?: string; to?: string };
type Ready = Record<"branch" | "push" | "pr", Can>;
const KNOWS = 78; // shared/version.ts

export function FinishSheet({ dev, meta, onClose, onChanged }: { dev: string; meta: ThreadSummary; onClose: () => void; onChanged: () => void }) {
  const links = meta.channelWorkspaces ?? [], dir = useDirectory(), [ready, setReady] = useState<Record<string, Ready | { why: string }>>({}), [picked, setPicked] = useState<Finish>();
  const now = picked ?? finishOf(meta), key = (w: { dev: string; ws: string }) => w.dev + "/" + w.ws, label = (w: typeof links[number]) => links.some((x) => x !== w && x.name === w.name) ? `${w.name} on ${w.device}` : w.name;
  const online = links.filter((w) => dir.devices.some((d) => d.id === w.dev && d.online && d.protocol >= KNOWS));
  useEffect(() => {
    let current = true;
    for (const w of online) if (!ready[key(w)]) void rpc<Ready>(w.dev, "git.pr.ready", { ws: w.ws }).catch((e) => ({ why: (e as Error).message })).then((r) => { if (current) setReady((old) => ({ ...old, [key(w)]: r })); });
    return () => { current = false; };
  }, [online.map(key).join()]);
  const rules = meta.channelRules ?? DEFAULT_RULES;
  const save = async (next: Rules) => { try { await rpc(dev, "channel.set", { thread: meta.id, agents: [], rules: next }); onChanged(); } catch (e) { setPicked(undefined); toast((e as Error).message, true); } };
  const pick = (finish: Finish) => {
    if (finish === now) return;
    setPicked(finish);
    const { finish: _, ...rest } = rules;
    void save({ ...rest, ...(finish === "merge" ? {} : { finish }) });
  };
  const listen = (key: "bots" | "team", on: boolean) => { const { [key]: _, ...rest } = rules; void save({ ...rest, ...(on ? { [key]: true } : {}) }); };
  // Without a branch of their own there is nothing to choose: the changes are in the folder.
  const direct = links.filter((w) => { const r = ready[key(w)]; return w.direct || !!r && "branch" in r && !r.branch.ok; }), own = links.filter((w) => !direct.includes(w));
  return <Sheet title="When a card is done" onClose={onClose} scrollable>
    <div class="stack">
      <div class="stack" role="radiogroup" aria-label="When a card is done">{FINISHES.map((f) => {
        const states = f === "push" || f === "pr" ? own.flatMap((w) => { const r = ready[key(w)]; return r ? [{ w, can: "why" in r ? { ok: false, why: r.why } : (r as Ready)[f] }] : []; }) : [];
        const not = states.filter((x) => !x.can.ok), to = [...new Set(states.flatMap((x) => x.can.to ?? []))], never = own.length > 0 && not.length === own.length;
        return <label key={f} class="finish-pick"><input type="radio" name="finish" checked={now === f} disabled={never && now !== f} onChange={() => pick(f)} />
          <div><b>{TEXT[f].name}</b>{to.length > 0 && <span class="faint small"> {to.join(", ")}</span>}<p class="small muted">{TEXT[f].hint}</p>
            {not.map(({ w, can }) => <p key={key(w)} class="small faint">Not for {label(w)}: {can.why}.</p>)}</div></label>;
      })}</div>
      {now === "pr" && <fieldset class="finish-hear"><legend>Whose comments reach the agents</legend>
        <p class="small faint">Yours, and those of people who may write to the repository, always do. GitHub is looked at about every 12 minutes.</p>
        <label><input type="checkbox" checked={!rules.team} onChange={(e) => listen("team", !e.currentTarget.checked)} /> Everybody else, after a check</label>
        <p class="small faint">A model without any tools reads these first. Only remarks about the code go on, in its own words, and the changes need a review.</p>
        <label><input type="checkbox" checked={!!rules.bots} disabled={rules.team} onChange={(e) => listen("bots", e.currentTarget.checked)} /> Review bots, after the same check</label>
      </fieldset>}
      {direct.map((w) => { const r = ready[key(w)]; return <Notice key={key(w)}>Cards in <b>{label(w)}</b> have no branch of their own{r && "branch" in r && r.branch.why ? `: ${r.branch.why.replace(/, so cards get.*/, "")}` : ""}. Agents change its folder directly, so this choice does nothing there.</Notice>; })}
      <p class="small faint">This also goes for cards that are done but not merged yet. Your own commits are never pushed along: push them first.</p>
    </div>
  </Sheet>;
}
