// Widgets: small interactive pages an agent writes (HTML, CSS, JavaScript) and shows in its reply. The dashboard runs each one in a sandboxed
// frame with no access to Doroko and no network (server/widgetframe.ts); what the person does in it comes back to the agent as events.

// Visuals travel as ordinary widgets. Only these frames need the D3 player.
export const VISUAL_MARKER = '<div id="doroko-visual">';

export const WIDGET_LIMITS = {
  /** The page itself. It travels with every refresh of the reply, so it stays small. */
  html: 60_000,
  /** JSON the agent hands the widget (and replaces with widget.update). */
  data: 30_000,
  title: 80,
  /** One event from the widget to the agent, JSON. */
  event: 8000,
  /** Events kept per widget for the agent to read. */
  events: 50,
  perTurn: 10,
  /** Events the dashboard relays per widget: this many per 10 seconds. */
  burst: 10,
  minHeight: 40,
  maxHeight: 1600,
} as const;

const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const HEX16 = /^[0-9a-f]{16}$/;

/** An event from the dashboard (rpc chat.widget): which widget, and JSON text it sent. */
export function validWidgetEvent(p: Record<string, unknown>): { thread: string; widget: string; data: string } | null {
  if (typeof p.thread !== "string" || !HEX16.test(p.thread) || typeof p.widget !== "string" || !HEX16.test(p.widget) || typeof p.data !== "string") return null;
  if (!p.data || p.data.length > WIDGET_LIMITS.event || CTRL.test(p.data)) return null;
  try { JSON.parse(p.data); } catch { return null; }
  return { thread: p.thread, widget: p.widget, data: p.data };
}

export const clampHeight = (h: unknown, fallback = 160) =>
  typeof h === "number" && Number.isFinite(h) ? Math.round(Math.min(WIDGET_LIMITS.maxHeight, Math.max(WIDGET_LIMITS.minHeight, h))) : fallback;
