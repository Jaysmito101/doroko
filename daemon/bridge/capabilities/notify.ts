import { BRIDGE_LIMITS as L } from "../../../shared/bridge.ts";
import { sendNotice } from "../../uplink.ts";
import { spend, type Capability } from "../types.ts";

export const notify: Capability = {
  id: "notify", base: "/notify", section: "Show and ask", title: "Notify the person",
  summary: "Send a notification to the conversation, their inbox and their phone or browser.",
  use: ["A milestone or the result of long work (tests pass, migration done).", "A problem that needs them (build broken, quota hit, blocked)."],
  avoid: ["Narrating each step: your reply already shows that.", "Anything secret: notices can remain in their conversation and encrypted inbox."],
  rules: [`At most ${L.noticesPerTurn} per reply.`, "Your title and the start of your text can appear on a lock screen: keep them short, and nothing private."],
  related: ["progress", "ask"],
  example: { action: "notify.send", input: { title: "Tests pass", body: "All 120 tests pass on the new branch.", level: "success" } },
  actions: [{
    name: "send", method: "POST", path: "", mcp: "doroko_notify",
    summary: "Send a notification.",
    input: [
      { name: "title", type: "string", required: true, max: L.noticeTitle, desc: "One line." },
      { name: "body", type: "text", max: L.noticeBody, desc: "Details." },
      { name: "level", type: "enum", values: ["info", "success", "warn", "error"], desc: "How it is shown (default info)." },
    ],
    answer: `{"ok": true}`,
    run(s, i) {
      spend(s, "notices", L.noticesPerTurn, "notifications");
      const n = { level: i.level ?? "info", title: i.title, body: i.body ?? "" };
      s.hooks.notice?.(n);
      sendNotice({ ws: s.ws, ...(s.thread ? { thread: s.thread } : {}), kind: "notify", ...n });
      return { ok: true };
    },
  }],
};
