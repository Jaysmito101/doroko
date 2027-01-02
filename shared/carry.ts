/** Files that travel with a handover: the working folder of one copy of a repository put into another copy of it (daemon/carry.ts). */
export type CarryRemote = { name: string; /** Says which repository it is without giving its address away: equal keys are the same one. */ key: string; host: string; /** The https address to clone it from, without anyone's sign-in. */ clone?: string };
export type CarryLook = {
  repo: boolean; /** It has Git submodules. */ modules?: true;
  /** The branch checked out ("" when there is none, or its name is one Doroko does not pass around). */
  branch: string; /** Its newest commits, newest first. */ commits: string[];
  /** Changed files that are not committed (secret files are never counted or moved). */ changes: number;
  remotes: CarryRemote[]; /** An agent is at work in the folder. */ busy: boolean;
  /** What the other copy asked about: the newest commit both have ("" for none), and whether commits here are missing there. */
  base?: string; ahead?: boolean;
};
export type CarryResult = { branch: string; files: number; /** Commits that arrived as commits. */ commits: number; conflicts: string[]; /** The stash that keeps what was changed there before. */ stash?: string };
export type CarryHow = "patch" | "branch" | "none";

export const CARRY = { commits: 500, find: 40 } as const;
export const CARRY_BRANCH = /^doroko\/handover-[0-9a-f]{16}$/;
/** What a workspace may be cloned from: https only, no sign-in in it, no odd characters. */
export const CLONE_URL = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/[A-Za-z0-9._~\/-]+$/;
export const OID = /^[0-9a-f]{40,64}$/;

/** The remote both copies have, "origin" first. */
export function sharedRemote(a: CarryRemote[], b: CarryRemote[]): { from: string; to: string; host: string } | null {
  for (const x of [...a].sort((p, q) => Number(q.name === "origin") - Number(p.name === "origin"))) {
    const y = b.find((r) => r.key === x.key);
    if (y) return { from: x.name, to: y.name, host: x.host };
  }
  return null;
}
