import type { Capability } from "../types.ts";
import { agents } from "./agents.ts";
import { ask } from "./ask.ts";
import { context } from "./context.ts";
import { devices } from "./devices.ts";
import { conversations } from "./conversations.ts";
import { notes } from "./notes.ts";
import { notify } from "./notify.ts";
import { progress } from "./progress.ts";
import { calendar } from "./calendar.ts";
import { skills } from "./skills.ts";
import { tools } from "./tools.ts";
import { widget } from "./widget.ts";
import { media } from "./media.ts";
import { remote } from "./remote.ts";
import { shell } from "./shell.ts";
import { tunnel } from "./tunnel.ts";

/**
 * Every capability of the bridge, in index order. To add one: write a module next to these that exports a Capability (see types.ts),
 * and list it here. Its HTTP routes, MCP access, skills, catalog entry and preamble line follow from the declaration.
 */
export const CAPABILITIES: Capability[] = [ask, notify, progress, widget, media, calendar, tools, skills, notes, conversations, agents, remote, shell, tunnel, devices, context];

export { answer, waiting } from "./ask.ts";
export { deliver as deliverWidgetEvent } from "./widget.ts";
