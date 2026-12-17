import type { ToolKind } from "../../shared/bridge.ts";
import type { IconName } from "../icons.tsx";

export type Ws = { id: string; name: string };
export type AgentInfo = { id: string; name: string; installed: boolean; sessions?: boolean };
export type Device = { id: string; name: string; online: boolean; protocol: number };

export const KIND: Record<ToolKind, { label: string; icon: IconName; hint: string }> = {
  script: { label: "Script", icon: "terminal", hint: "Runs a program on the device (no shell). Inputs go in {{name}} placeholders and as JSON on stdin." },
  http: { label: "Web request", icon: "external", hint: "Calls a URL with the inputs. Saved headers (like an API key) are added by Doroko, so the key never appears in the conversation." },
  skill: { label: "Skill", icon: "file", hint: "Markdown instructions an agent reads when the task matches the description." },
};
/** An older daemon does not know these methods. */
export const isMissing = (m: string) => /invalid request|unknown method/i.test(m);
