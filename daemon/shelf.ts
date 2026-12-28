import type { AccountCred } from "../shared/account.ts";
import { cleanPersona, cleanSettings, revOf } from "../shared/persona.ts";
import * as lists from "./chatlists.ts";
import * as info from "./deviceinfo.ts";
import * as personas from "./persona.ts";

/**
 * What the owner's devices keep alike besides the settings replica (daemon/replica.ts): agents (personalities), each device's sealed
 * chat list (daemon/chatlists.ts) and what it says about itself (daemon/deviceinfo.ts). Everything has a key and a revision; devices tell their neighbors which revisions they hold, and a
 * neighbor holding another one sends its copy. Copies merge the same way in any order, so it does not matter who comes first
 * (daemon/overlay.ts passes them on, on every change).
 */
export type Shelf = {
  /** Every key here with its revision. */
  have(): Record<string, string>;
  get(key: string): unknown;
  /** Another device's copy, checked and merged. */
  put(key: string, value: unknown): void;
};
export function makeShelf(members: () => AccountCred[]): Shelf {
  return {
    have() {
      const { personas: all, settings } = personas.view(), out: Record<string, string> = {};
      if (settings.updatedAt) out.s = String(settings.updatedAt);
      for (const p of all) out["p:" + p.id] = revOf(p);
      const who = members();
      return Object.assign(out, lists.have(who), info.have(who));
    },
    get(key) {
      if (key === "s") return personas.view().settings;
      if (key.startsWith("p:")) return personas.view().personas.find((p) => p.id === key.slice(2));
      return (key.startsWith("d:") ? info : lists).get(key.slice(2));
    },
    put(key, value) {
      if (key === "s") { personas.setSettings(cleanSettings(value)); return; }
      if (key.startsWith("p:")) { const p = cleanPersona(value); if (p && p.id === key.slice(2)) personas.put(p); return; }
      if (key.startsWith("c:")) lists.put(key.slice(2), value, members());
      if (key.startsWith("d:")) info.put(key.slice(2), value, members());
    },
  };
}
