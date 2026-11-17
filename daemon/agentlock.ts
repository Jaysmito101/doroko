/** One provider process at a time across chat, single runs and continuous development. */
let current: { owner: string; mode: string; ws: string } | null = null;

export function claim(owner: string, mode: string, ws: string) {
  if (current && current.owner !== owner) throw new Error(`agent is busy in ${current.mode} mode`);
  current = { owner, mode, ws };
}

export function release(owner: string) {
  if (current?.owner === owner) current = null;
}

export function active() { return current ? { mode: current.mode, ws: current.ws } : null; }
