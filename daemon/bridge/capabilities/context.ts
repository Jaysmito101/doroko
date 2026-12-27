import { hostname } from "node:os";
import { DAEMON_VERSION } from "../../../shared/version.ts";
import * as workspaces from "../../workspaces.ts";
import { list as listNotes } from "../../workspacenotes.ts";
import * as store from "../toolstore.ts";
import type { Capability } from "../types.ts";

export const context: Capability = {
  id: "context", base: "/context", section: "Devices and setup", title: "Where you are",
  summary: "Device, workspace, working folder, conversation, notes, and how many tools and skills there are.",
  use: ["At the start, if you need to know which workspace or conversation you are in."],
  avoid: [],
  rules: [],
  related: [],
  actions: [{
    name: "get", method: "GET", path: "", mcp: "doroko_context",
    summary: "Describe your context.",
    answer: `{"device", "mode", "agent", "workspace": {"id", "name", "path"}, "cwd", "conversation", "canAsk", "notes", "tools", "skills"}`,
    run(s) {
      let w: { id: string; name: string; path: string } | null = null;
      try { const x = workspaces.get(s.ws); w = { id: x.id, name: x.name, path: x.path }; } catch {}
      const all = store.list(s.ws);
      return {
        doroko: DAEMON_VERSION, device: hostname(), mode: s.mode, agent: s.agent, workspace: w, cwd: s.cwd, conversation: s.thread ?? null,
        canAsk: s.mode === "chat", notes: (() => { try { return listNotes(s.ws).map((n) => n.title); } catch { return []; } })(),
        tools: all.filter((t) => t.kind !== "skill").length, skills: all.filter((t) => t.kind === "skill").length,
      };
    },
  }],
};
