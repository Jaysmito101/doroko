/** What the mentor of a Mentor Mode chat decided about a comment nobody there asked for just now: the text to post, or none. */
export type Verdict = { text: string; why: string; changed: boolean };
const HELD: Verdict = { text: "", why: "The mentor could not be asked.", changed: true };

/** The mentor's answer as a verdict. Whatever cannot be read as a clear yes or a hint keeps the comment out. */
export function verdict(v: any, comment: string): Verdict {
  const why = typeof v?.why === "string" ? v.why.replace(/\s+/g, " ").trim().slice(0, 200) : "", hint = typeof v?.hint === "string" ? v.hint.trim().slice(0, 600) : "";
  if (v?.say === "allow") return { text: comment, why, changed: false };
  if (v?.say === "hint" && hint) return { text: hint, why, changed: true };
  return { text: "", why: v?.say === "no" ? why : HELD.why, changed: true };
}

/**
 * Asks once per comment, in the background: `check` says undefined until the answer is there, and whoever delivers the comment comes back
 * for it. So a slow mentor never holds up a request from another device.
 */
export function mentorGate(max = 100) {
  const seen = new Map<string, Verdict | undefined>();
  return (id: string, ask: () => Promise<Verdict>): Verdict | undefined => {
    if (seen.has(id)) return seen.get(id);
    seen.set(id, undefined);
    if (seen.size > max) seen.delete(seen.keys().next().value!);
    void ask().catch(() => HELD).then((v) => { if (seen.has(id)) seen.set(id, v); });
    return undefined;
  };
}
