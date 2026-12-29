import { useEffect, useRef, useState } from "preact/hooks";
import type { CarryHow, CarryLook } from "../../shared/carry.ts";
import { rpc } from "../api.ts";
import { cloneThere, lookAt, waysBetween } from "../calendar/carry.ts";
import type { Place } from "../calendar/directory.tsx";
import { Button, Field, Notice, Segmented } from "../ui.tsx";

const n = (x: number, one: string) => `${x} ${one}${x === 1 ? "" : "s"}`;

/** Compares the two folders of a handover, points at the copy of the same repository on the other device, and keeps how the files travel. */
export function useCarry(devId: string, wsId: string, place: Place, online: boolean, setWs: (dev: string, ws: string) => void, reload: (dev: string) => Promise<void>) {
  const [found, setFound] = useState<{ dev: string; ids: string[] }>(), [cloning, setCloning] = useState<{ dev: string; error?: string }>();
  const [mine, setMine] = useState<CarryLook>(), [there, setThere] = useState<{ at: string; look?: CarryLook; error?: string }>(), [picked, pick] = useState<CarryHow>();
  const byHand = useRef(false), at = `${place.dev}/${place.ws}`, away = !!place.ws && at !== `${devId}/${wsId}`;
  useEffect(() => { let on = true; lookAt({ dev: devId, ws: wsId }).then((l) => { if (on) setMine(l); }, () => { if (on) setMine({ repo: false, branch: "", commits: [], changes: 0, remotes: [], busy: false }); }); return () => { on = false; }; }, [devId, wsId]);
  useEffect(() => { byHand.current = false; }, [place.dev]);
  useEffect(() => { // the same repository over there, unless someone chose a workspace themselves
    if (!mine?.repo || !online || place.dev === devId) return;
    let on = true;
    rpc<string[]>(place.dev, "git.carry.find", { keys: mine.remotes.map((r) => r.key), ...(mine.commits.length ? { commit: mine.commits.at(-1) } : {}) })
      .then((ids) => { if (on) setFound({ dev: place.dev, ids }); if (on && !byHand.current && ids[0]) setWs(place.dev, ids[0]); }, () => {});
    return () => { on = false; };
  }, [mine, place.dev, online]);
  useEffect(() => {
    if (!mine?.repo || !online || !away) return;
    let on = true; pick(undefined);
    lookAt(place, mine).then((look) => { if (on) setThere({ at, look }); }, (e) => { if (on) setThere({ at, error: (e as Error).message }); });
    return () => { on = false; };
  }, [mine, at, online]);
  const look = there?.at === at ? there.look : undefined, error = there?.at === at ? there.error : undefined;
  const ways = mine && look ? waysBetween(mine, look) : undefined, nothing = !!mine && !!ways && ways.patch && !mine.changes && !ways.missing;
  const how: CarryHow = !away || !ways || nothing ? "none" : picked ?? (ways.patch ? "patch" : ways.branch ? "branch" : "none");
  const source = [...mine?.remotes ?? []].sort((a, b) => Number(b.name === "origin") - Number(a.name === "origin")).find((r) => r.clone), job = cloning?.dev === place.dev ? cloning : undefined;
  const missing = online && place.dev !== devId && !!mine?.repo && found?.dev === place.dev && !found.ids.length && !ways?.patch && !ways?.branch;
  const clone = async () => {
    const dev = place.dev; setCloning({ dev });
    try { const ws = await cloneThere(dev, source!.clone!); await reload(dev); byHand.current = true; setFound({ dev, ids: [ws] }); setWs(dev, ws); setCloning(undefined); }
    catch (e) { setCloning({ dev, error: (e as Error).message }); }
  };
  return { missing, source, clone, cloning: !!job && !job.error, cloneError: job?.error, away, mine, look, error, ways, nothing, how, pick, checking: away && online && (!mine || (mine.repo && !look && !error)), handPicked: () => { byHand.current = true; } };
}

/** How the files travel: as a patch, over a temporary branch, or not at all. */
export function CarryFiles({ carry: c, device, disabled }: { carry: ReturnType<typeof useCarry>; device: string; disabled?: boolean }) {
  if (c.missing && !c.checking && c.source) return (
    <Field label="Files"><div class="stack">
      <p class="small faint">{device} does not have this repository yet, so the files stay here. Clone it there from {c.source.host}, and your changes can come along. It goes into Doroko/repos in the home folder.</p>
      {c.cloneError && <Notice tone="warn">It could not be cloned: {c.cloneError.replace(/\.$/, "")}. A private repository needs a git sign-in on {device} itself.</Notice>}
      <Button sm icon="download" disabled={disabled || c.cloning} onClick={() => void c.clone()}>{c.cloning ? "Cloning…" : "Clone it there"}</Button>
    </div></Field>
  );
  if (!c.away) return null;
  const said = (text: string) => <Field label="Files"><p class="small faint">{text}</p></Field>;
  if (c.checking) return said("Checking whether both folders are the same repository…");
  if (c.error) return said(`The files stay here: ${c.error}`);
  const { mine, look, ways } = c;
  if (!mine?.repo || !look || !ways || (!ways.patch && !ways.branch)) return said("The files stay here: these two workspaces are not copies of the same git repository.");
  if (c.nothing) return said(`Nothing to bring along: ${device} already has every change.`);
  const options: [CarryHow, string][] = [...(ways.patch ? [["patch", "Patch"] as [CarryHow, string]] : []), ...(ways.branch ? [["branch", "Temporary branch"] as [CarryHow, string]] : []), ["none", "Leave here"]];
  const what = [mine.changes && n(mine.changes, "uncommitted file"), ways.missing && `${n(ways.missing, "commit")} ${device} does not have`].filter(Boolean).join(" and ");
  return (
    <Field label="Files">
      <Segmented label="How the files travel" value={c.how} onChange={c.pick} disabled={disabled} options={options} />
      <p class="small faint">
        {c.how === "none" ? <>{what ? `${what[0]!.toUpperCase()}${what.slice(1)} will stay here.` : "The files stay here."}</>
          : <>{what && <>Brings {what}{mine.branch && <>, on <b>{mine.branch}</b></>}. </>}
            {c.how === "patch" ? <>Goes straight to {device}, encrypted, and arrives uncommitted{ways.missing ? "; the commits become plain changes" : ""}.</>
              : <>Pushed to {ways.remote!.host}, fetched on {device}, then deleted there. Commits stay commits. Anyone who can read that repository could see it, and it may start your CI.</>}
            {" "}Secret files (.env, keys) and ignored files never move.</>}
      </p>
      {c.how !== "none" && look.changes > 0 && <p class="small warn-text">{device} has {n(look.changes, "changed file")} of its own. They go into a git stash first.</p>}
      {c.how !== "none" && look.ahead && <p class="small faint">{device} has commits of its own too, so some files may end up in conflict.</p>}
      {c.how !== "none" && look.busy && <p class="small warn-text">An agent is working in that workspace. Wait until it is done.</p>}
    </Field>
  );
}
