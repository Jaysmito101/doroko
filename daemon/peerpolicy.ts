import { hostname } from "node:os";
import { policyStatus } from "./policy.ts";

/**
 * The refusal an agent on ANOTHER device sees when this device's owner has not allowed what it asked. The agent (and the person reading it)
 * must be able to tell WHICH device to change: this one, not the device the agent works on. Changing the setting is the owner's call:
 * an agent is told to ask the person, never to do it.
 */
export function notAllowed(what: "run commands" | "send messages to agents" | "schedule tasks for agents" | "stop agents' replies" | "change agents' models" | "send files", key: "agents.remoteShell" | "agents.remoteMessages" | "agents.remoteFiles"): string {
  const host = hostname();
  const st = policyStatus();
  // exactly what this daemon looked at, so "I set it" and "it is off" can be reconciled (a different user or folder, a file it cannot parse)
  const looked = st.error ? `This daemon reads ${st.file} but cannot parse it (${st.error}): fix or delete that file.`
    : st.exists ? `This daemon reads ${st.file}, where ${key} is not on.` : `This daemon reads ${st.file}, which does not exist.`;
  return `"${host}" does not let agents on your other devices ${what} here. The person must allow it on "${host}" ITSELF (a terminal on "${host}", not on the device the agent works on, where it would change nothing): doroko policy set ${key} on. ${looked} Tell the person; do not change any setting yourself.`;
}
