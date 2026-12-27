import type { Capability } from "../types.ts";
import { agents } from "./agents.ts";
import { ask } from "./ask.ts";
import { context } from "./context.ts";
import { devices } from "./devices.ts";
import { chat } from "./chat.ts";
import { notes } from "./notes.ts";
import { notify } from "./notify.ts";
import { progress } from "./progress.ts";
import { triggers } from "./triggers.ts";
import { skills } from "./skills.ts";
import { tools } from "./tools.ts";
import { widget } from "./widget.ts";
import { visual } from "./visual.ts";
import { code } from "./code.ts";
import { media } from "./media.ts";
import { remote } from "./remote.ts";
import { shell } from "./shell.ts";
import { tunnel } from "./tunnel.ts";
import { plan } from "./plan.ts";
import { review } from "./review.ts";
import { secret } from "./secret.ts";
import { checkpoint } from "./checkpoint.ts";
import { background } from "./process.ts";
import { usage } from "./usage.ts";

/**
 * Every capability of the bridge, in index order. To add one: write a module next to these that exports a Capability (see types.ts),
 * and list it here. Its HTTP routes, MCP access, skills, catalog entry and preamble line follow from the declaration.
 */
export const CAPABILITIES: Capability[] = [chat, triggers, ask, plan, review, secret, notify, progress, visual, code, widget, media, devices, agents, notes, tools, skills, context, usage, shell, background, checkpoint, remote, tunnel];

export { answer, waiting, secretEntered } from "./ask.ts";
export { cancelFromDashboard as cancelWait } from "./wait.ts";
export { deliver as deliverWidgetEvent } from "./widget.ts";
