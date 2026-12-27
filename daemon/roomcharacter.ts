import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHARACTER, characterEdit, mergeCharacter, same, type CharacterState, type Parts, type Who } from "../shared/character.ts";
import type { Persona } from "../shared/persona.ts";
import { roomText, roomWrite } from "./rooms.ts";

/** Keeps an agent's character file (shared/character.ts) in its room and its profile the same. */
export { CHARACTER };
const STATE = ".character.json";
const read = (root: string) => { try { return roomText(root, CHARACTER); } catch (e) { if (existsSync(join(root, CHARACTER))) throw e; return undefined; } };
/** What the agent's own changes to the file change in its profile, or undefined. */
export function syncCharacter(root: string, p: Who, mayEdit: boolean): Partial<Parts> | undefined {
  let was: CharacterState | undefined; try { was = JSON.parse(readFileSync(join(root, STATE), "utf8")); } catch { /* the first time */ }
  const file = read(root), { text, patch, state } = mergeCharacter(file, p, was, mayEdit);
  if (text !== file) roomWrite(root, CHARACTER, text);
  if (!same(state, was)) writeFileSync(join(root, STATE), JSON.stringify(state), { mode: 0o600 });
  return patch;
}
/** The person saved the file: what that changes. */
export const editedCharacter = (root: string, p: Who): Partial<Persona> => characterEdit(p, read(root) ?? "");
