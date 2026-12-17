/** Where a two-key "g then x" shortcut goes. Returns an address, or null when the key means nothing here. */
export function chordTarget(key: string, route: string[]): string | null {
  const [a, dev, w, ws] = route;
  const inWs = a === "d" && w === "w" && !!dev && !!ws;
  const tab = (t: string) => (inWs ? "#/" + ["d", dev, "w", ws, t].map(encodeURIComponent).join("/") : null);
  switch (key.toLowerCase()) {
    case "f": return tab("files");
    case "g": return tab("git");
    case "a": return tab("agent");
    case "d": return "#/devices";
    case "h": return "#/";
    case "c": return "#/calendar";
    default: return null;
  }
}

/** Is the keyboard focus somewhere you type? (Then single-letter shortcuts must stay out of the way.) */
export function isTyping(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (el as HTMLElement).isContentEditable === true;
}
