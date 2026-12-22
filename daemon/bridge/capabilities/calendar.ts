import { BRIDGE_LIMITS as L } from "../../../shared/bridge.ts";
import { AGENT_IDS, CAL_LIMITS, type CalEvent, type Job } from "../../../shared/calendar.ts";
import * as schedule from "../../schedule.ts";
import { ask, openChannel, trustLine } from "./peerutil.ts";
import * as workspaces from "../../workspaces.ts";
import { getAgentModels } from "../../agentmodels.ts";
import { ApiError, bad, spend, type Capability } from "../types.ts";
import { digest, preview, requireApproval } from "./ask.ts";
import { wsName } from "./util.ts";


export const calendar: Capability = {
  id: "calendar", base: "/calendar", section: "Plan ahead", title: "Schedule work on the calendar",
  summary: "Put a task on this device's calendar for yourself or another agent here, or on another of the person's devices; it runs when that agent is free.",
  use: [
    "Waiting on something slow (a deploy, CI, a review): schedule a check instead of sleeping.",
    "Recurring work the person asked for (a nightly check).",
    "Handing a piece of work to another agent on this device (for example a review by a different CLI), with this conversation shared as context.",
  ],
  avoid: ["Polling every few minutes for no reason.", "Scheduling what you can simply do now."],
  rules: [
    `At most ${L.schedulesPerTurn} per reply, and ${CAL_LIMITS.agentEventsPerHour} per hour from this device.`,
    `Repeats are at least ${CAL_LIMITS.minEvery} minutes apart.`,
    "Tasks live on the device that runs them, never on the server. With \"device\" the task goes to another of the person's devices over an end-to-end encrypted channel; the person approves it here, and that device's owner must allow it there (doroko policy set agents.remoteMessages on).",
    "Handing a task to a different agent or workspace asks the person to approve it first (shown with the task text and when it runs); a task for yourself, in your own workspace, does not. Pick the agent and model from agents.list / agents.models.",
    "A task waits in the target agent's queue while that agent is busy or the device is offline, and is retried if delivery fails.",
    "By default it continues this conversation; with newThread, or another agent, it starts a fresh one and gets this conversation's transcript (shareContext) unless you turn that off.",
  ],
  related: ["notify", "ask"],
  example: { action: "calendar.create", input: { prompt: "Check whether the deploy finished and report the result.", inMinutes: 30 } },
  actions: [
    {
      name: "create", method: "POST", path: "", mcp: "doroko_schedule",
      summary: "Put a task on the calendar.",
      input: [
        { name: "prompt", type: "text", required: true, max: CAL_LIMITS.prompt, desc: "What the run should do, written to make sense on its own later." },
        { name: "inMinutes", type: "number", min: 0, maxValue: 30 * 24 * 60, desc: `Run this many minutes from now (0: as soon as the agent is free). Give this or "at".` },
        { name: "at", type: "string", max: 40, desc: "ISO date-time, within 30 days." },
        { name: "every", type: "integer", min: CAL_LIMITS.minEvery, maxValue: CAL_LIMITS.maxEvery, desc: "Repeat every N minutes; omit for once." },
        { name: "title", type: "string", max: CAL_LIMITS.title, desc: "Short label shown on the calendar." },
        { name: "agent", type: "enum", values: [...AGENT_IDS], desc: "Which agent CLI runs it (default: you). Another agent asks the person first." },
        { name: "model", type: "string", max: 100, desc: "Model for the run, exactly as agents.models lists it for that agent (default: the agent's own default, or yours if it is you)." },
        { name: "effort", type: "string", max: 32, desc: "Effort level, from that model's list in agents.models." },
        { name: "workspace", type: "string", max: 64, desc: "Workspace id on this device (default: yours; GET /context shows it). Another workspace asks the person first." },
        { name: "newThread", type: "boolean", desc: "Start a fresh conversation instead of continuing this one." },
        { name: "shareContext", type: "boolean", desc: "Give the run this conversation's transcript (default: on when it starts fresh or goes to another agent). Not for another device." },
        { name: "device", type: "string", max: 100, desc: "Another of the person's devices, by name (devices.list). Needs \"workspace\" (its id there) and \"agent\"; always asks the person first." },
      ],
      answer: `{"id", "at", "every", "target": {"ws", "agent", "thread"?}, "context": boolean}`,
      async run(s, i) {
        let at = i.inMinutes !== undefined ? Date.now() + Math.round(i.inMinutes * 60_000) : undefined;
        if (i.at !== undefined) {
          const t = Date.parse(i.at);
          if (!Number.isFinite(t) || t < Date.now() - 60_000 || t > Date.now() + 30 * 86400_000) throw bad(`"at" must be an ISO time within the next 30 days`);
          at = Math.max(t, Date.now());
        }
        if (at === undefined) throw bad(`give "inMinutes" or "at"`);
        if (i.device && i.device.toLowerCase() !== (await import("node:os")).hostname().toLowerCase()) { // another device: over the encrypted channel, to its own calendar
          if (!i.workspace || !i.agent) throw bad(`for another device give "workspace" (its id there, from devices.list) and "agent"`);
          const ch = await openChannel(i.device);
          const op = { op: "schedule" as const, prompt: i.prompt, at, ...(i.every ? { every: i.every } : {}), ...(i.title ? { title: i.title } : {}), ws: i.workspace, agent: i.agent, ...(i.model ? { model: i.model } : {}), ...(i.effort ? { effort: i.effort } : {}) };
          const where = await ask<{ device: string; workspace: string; agent: string }>(ch, { ...op, dry: true }); // that device describes the target (and refuses early)
          const when = at - Date.now() < 90_000 ? "as soon as it is free" : `at ${new Date(at).toLocaleString()}`;
          await requireApproval(s, `calendar-remote:${i.device.toLowerCase()}:${digest(`${i.prompt}\0${at}\0${i.every ?? ""}\0${i.workspace}\0${i.agent}`)}`,
            `Let this ${s.agent} agent schedule a task for ${where.agent} in "${where.workspace}" on ${where.device}, ${when}${i.every ? `, repeating every ${i.every} min` : ""}?\n\n"${preview(i.prompt)}"\n\n${trustLine(ch.contact)}`,
            "The person did not allow scheduling that task on the other device. Continue without it.");
          spend(s, "calendar", L.schedulesPerTurn, "calendar tasks");
          const r = await ask<{ id: string; at: number; every: number | null }>(ch, op);
          s.hooks.scheduled?.({ id: r.id, title: i.title ?? i.prompt.split("\n")[0]!.slice(0, 60), at: r.at, ...(r.every ? { every: r.every } : {}) });
          return { id: r.id, at: new Date(r.at).toISOString(), every: r.every, device: where.device, target: { ws: i.workspace, agent: i.agent }, context: false };
        }
        const agent = i.agent ?? s.agent, ws = i.workspace ?? s.ws;
        const fresh = !!i.newThread || agent !== s.agent || ws !== s.ws || !s.thread;
        const share = s.thread ? (i.shareContext ?? fresh) : false;
        try { workspaces.get(ws); } catch { throw bad(`unknown workspace "${ws}" on this device (GET /context shows yours)`); }
        // the model and effort must be ones the agent's CLI really offers (copied from agents.models, never guessed)
        if (i.model !== undefined || i.effort !== undefined) {
          const cat = await getAgentModels(agent);
          const m = cat.models.find((x) => x.id === (i.model ?? cat.defaultModel));
          if (i.model !== undefined && !m) throw bad(`"${i.model}" is not a model of ${agent} here (agents.models lists them)`);
          if (i.effort !== undefined && !m?.efforts.some((e) => e.id === i.effort)) throw bad(`"${i.effort}" is not an effort level of that model (agents.models lists them)`);
        }
        if (agent !== s.agent || ws !== s.ws) { // work for someone else's conversation space: the person decides
          const when = at - Date.now() < 90_000 ? "as soon as it is free" : `at ${new Date(at).toLocaleString()}`;
          await requireApproval(s, `calendar-handoff:${agent}:${ws}:${digest(`${i.prompt}\0${at}\0${i.every ?? ""}\0${i.model ?? ""}\0${i.effort ?? ""}`)}`,
            `Let this ${s.agent} agent hand a task to ${agent}${i.model ? ` (${i.model}${i.effort ? `, ${i.effort}` : ""})` : ""} in "${wsName(ws)}", ${when}${i.every ? `, repeating every ${i.every} min` : ""}?\n\n"${preview(i.prompt)}"`,
            "The person did not allow handing that task to another agent. Continue without it.");
        }
        spend(s, "calendar", L.schedulesPerTurn, "calendar tasks");
        const same = agent === s.agent;
        let context: { dev: string; thread: string; title: string; text: string } | undefined;
        if (share && s.thread) { // this conversation's transcript, kept with the task here (it never leaves this device)
          const chat = await import("../../agentchat.ts");
          const t = chat.transcript(s.thread, CAL_LIMITS.context);
          context = { dev: "self", thread: s.thread, title: t.title.slice(0, 120), text: t.text.slice(0, CAL_LIMITS.context) };
        }
        const ev: CalEvent = schedule.saveEvent({
          title: i.title ?? "", notes: "", prompt: i.prompt, at, ...(i.every ? { every: i.every } : {}), enabled: true, createdBy: "agent",
          target: { ws, agent, ...(i.model ? { model: i.model } : same && s.model && !i.effort ? { model: s.model } : {}), ...(i.effort ? { effort: i.effort } : same && s.effort && !i.model ? { effort: s.effort } : {}), ...(!fresh ? { thread: s.thread } : {}) },
          ...(context ? { context } : {}),
        });
        s.hooks.scheduled?.({ id: ev.id, title: ev.title, at: ev.at, ...(ev.every ? { every: ev.every } : {}) });
        s.logger?.info(`bridge: calendar task ${ev.id} for ${new Date(ev.at).toISOString()}${ev.every ? `, every ${ev.every} min` : ""}`);
        return { id: ev.id, at: new Date(ev.at).toISOString(), every: ev.every ?? null, target: { ws: ev.target.ws, agent: ev.target.agent, ...(ev.target.thread ? { thread: ev.target.thread } : {}) }, context: !!ev.context };
      },
    },
    {
      name: "list", method: "GET", path: "",
      summary: "Upcoming tasks for this device.",
      answer: `[{"id", "title", "prompt", "at", "every", "nextAt", "enabled", "createdBy", "target"}]`,
      run: () => schedule.list().events,
    },
    {
      name: "queue", method: "GET", path: "/queue",
      summary: "This device's agent queues: what is waiting, running, or failed.",
      answer: `[{"id", "title", "state", "target", "attempts", "lastError"}]`,
      run: () => schedule.list().jobs.map(({ prompt, ...j }: Job) => ({ ...j, prompt: prompt.slice(0, 200) })),
    },
    {
      name: "cancel", method: "DELETE", path: "/{id}",
      summary: "Cancel a task (and its queued runs).",
      input: [{ name: "id", type: "id", required: true, in: "path", desc: "The task's id." }],
      answer: `{"ok": true}`,
      run: (_s, i) => {
        if (!schedule.list().events.some((e) => e.id === i.id)) throw new ApiError(404, "unknown task on this device (calendar.list shows them)");
        return schedule.deleteEvent(i.id);
      },
    },
  ],
};
