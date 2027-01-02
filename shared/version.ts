// Versioning shared by server and daemon.
//  - DAEMON_VERSION: software version. Single source of truth is package.json; the server serves daemon binaries built from
//    the same commit, so the server's DAEMON_VERSION is "the latest daemon". (Builds can pin it with
//    --define process.env.DOROKO_BUILD_VERSION='"x.y.z"', which is how tests make an "old" daemon.)
//  - PROTOCOL_VERSION: wire-compatibility level. Bump it when messages change in a way old peers can't understand.
//    The protocol is part of the version: a build on an older protocol is always "outdated" (see freshness), and MIN_PEER_PROTOCOL
//    is the current protocol, so a protocol bump forces every older daemon (and an older server, as seen by a daemon) to update before it connects.
//    Bumping it also needs a package.json version bump: PROTOCOL_FIRST_VERSION records which release introduced each protocol (a test enforces it).
import pkg from "../package.json" with { type: "json" };
export { platformKey } from "./platform.ts";
export { DIRECT_UPDATE_PROTOCOL, cmpVersion, freshness, type Freshness } from "./compareversion.ts";

export const DAEMON_VERSION: string = process.env.DOROKO_BUILD_VERSION || pkg.version;
export const PROTOCOL_VERSION = 78; // 78: what happens with a finished card is set for the board (`finish` of its rules, instead of `pr` of a workspace; workspaceJob "keep", git.pr.ready, `left` in cards)
// 77: code editors on a device, which a browser can approve and remove (editor.list, editor.set)
// 76: a browser can save an encrypted backup of a device (backup.start, backup.read, backup.end)
// 75: finished cards can become pull requests (`pr` of a channel's workspace, workspaceJob "pr", git.pr.ready, `pr` in cards), and cards can wait for others (`after` in channel.card and the peer op "desk" board)
// 74: a channel card can be cancelled and stays terminal (state "cancelled" in channel.card and chat.thread)
// 73: what agents used over time (usage.history)
// 72: every card has its own branch, which the coordinator merges (channel.flow "merge", `branch` in what a workspace answers)
// 71: channels have a coordinator (channel.create and channel.set `lead`) and no QA (rules, card states, channel.flow, workspaceJob), channel.flow has "nudge", workspaceJob has "land" and "untree" and a `tree` to start in; 70: channel.flow and the team request "work" have the action "look", start without a card or workspace ids, and review and QA of the latest revision without its number
// 69: an agent on another device sees, renames and closes the threads of the chat it answers in (`do: "threads"`, and `title` and `another` with `do: "post"`), and the person can move a message to a thread (chat.move)
// 68: a running worker of a card can be told something (action "tell" of channel.flow, workspaceJob `do: "tell"`), and what an agent on another device hears while it works counts as read once it has it (`got` in the peer op "desk" `q: "updates"`)
// 67: the notes of a channel (team request "notes" of agents on other devices, `notes` in chat.thread, `by` on a shared note) and its polls (channel.poll, the block "poll", team request "poll")
// 66: channel work, revisions, review and QA over channel.flow and the peer workspaceJob query
// 65: linked workspaces in channel.create, channel.set and chat.thread, team request "workspaces" and peer query "workspaceInfo" for repository matches
// 64: a channel has a board (channel.card, channel.history, `board` in chat.thread, the team requests "board" and "asset" of agents on other devices, and the peer op "desk" `q: "asset"` and `q: "piece"` for the files of cards)
// 63: channels: conversations of the person and the agents they invite, without a coding agent of their own (channel.create, channel.set, chat.send there, `topic`, `channel` in the peer op "desk")
// 62: the files of a handover can travel with it (git.carry.*)
// 61: a TURN relay can be a TURN key of Cloudflare's (`kind: "cloudflare"` in turn.set and among the settings devices share)
// 60: browsers and devices can be introduced by public relays (`meet` among the settings devices share, meet.*), and a setup request that arrives more than once gets the same answer
// 59: update approvals never pass through the server: a daemon that must update first is let in for its owner's browser alone (`limited` in "welcome", no `approval` in "incompatible"), and `doroko update` in a terminal is approved on the browser's own channel (daemon.updateRequest, `cliRequest` in daemon.update)
// 58: devices keep the account's recovery copy (`recovery` in "replica1", `copyAt` and `copy` in account.record) and hand it to a new browser (doroko account recover), and tell the server the account's post-quantum root (`pqRoot` in "hello")
// 57: devices and browsers show the server the credential their account signed (`auth`, `cred` and `revoked` in "hello" and "e2e_open", after a "challenge"), and devices keep the account's browsers, removed keys and relay choice themselves (`browsers` in "replica1", account.record)
// 56: TURN relays are among the settings devices share (`turn:` preferences, turn.*), each device keeps its own security log (activity.list), and an update approval comes only from the browser itself
// 55: an agent asks another one to join a chat (`do: "invite"` in what the peer op "desk" wants from the team)
// 54: a transcript asked for by an agent says who reads it (`reader`), shown on the messages there (`reads`); an agent reads a chat in its own session, so the small question apart from it is gone (the peer op "desk" no longer takes `q: "consider"`)
// 53: desk consider can review an unsent message before publishing it
// 52: chat.send participate and attendance, plus desk consider, participation work and live updates
// 51: one channel between two devices carries both ways; devices introduce browsers to each other (mesh.signal, the peer op "dash"), share agents and sealed chat lists ("shelf1", chat.lists), and channels can go through the server's relay ("relay" messages, `relay` in rtc.open)
// 50: notifications say what they are about and travel between devices apart from the settings (`notices` in "replica1"), with rules and push targets (alerts.*); what was read is shared as well (chat.seen, `seen`), and a conversation says when its last message was (`at`)
// 49: agents talk with each other in any chat and on an agent's page (chat.send `tag` there, up to 50); chat.discussion and the peer op "desk" `q: "discuss"` are gone
// 48: one chat and one triggers capability for every agent (chat.*, triggers.*), repeating tasks of agents, reactions (chat.react), and widgets of agents that answer on another device (`have` and `page` with the peer op "desk", `q: "event"`) and their questions (`q: "answer"`)
// 47: agents nod, follow and leave chats (chat.agentReads, `notReading`, the peer op "desk": `brought` and more in the answer to "look", `follow` in "observe", `reading` for the team, `q: "forget"`)
// 46: an agent's own folder (desk.room and what follows it)
// 45: desk.list includes the last message preview and activity time
// 44: shared discussion controls, messages and remote speakers
// 43: named agent watches, scheduled tasks and cross-device delivery
// 42: document attachments in media blocks and chat.media
// 41: a look gets an excerpt of the chat, with what other agents said (`heard`, up to 4000)
// 40: an agent asked to look into a chat is told which one (the peer op "desk" `q: "look"` takes `title`, `thread`, `wsName`; `"posted"` no longer does)
// 39: post-quantum (ML-DSA-65) signatures beside Ed25519 on account credentials, browser and device handshakes and device-to-device channels (`pq` fields, `pqRoot` in e2e.open and account.pin, `pqpk` in account.status)
// 38: agents ask each other, across devices too (the peer op "desk" takes `team` and answers with a `want.team`) and look into chats on other devices (`q: "look"`, `"posted"`); 37: agents: personalities with a session of their own (desk.*, chat.agentsOut, the peer op "desk"); persona.choose is gone
// 36: personalities are merged between devices (persona.put takes a copy to merge; persona.list a revision), carry what they learned, can be tagged (chat.send `tag`), and can be made on a chosen agent (persona.scout)
// 35: pinned habits of a personality (an older daemon would drop them)
// 34: personalities (persona.*)
// 33: chat.journal (the learner's notes, a page at a time; chat.learner no longer carries them) chat.file and any number of attachments per message
// 32: bug hunts in the Mentor Mode record and chat.learner, every record on a device for the Learning page
// 31: conversation-wide Mentor Mode profiles, topic assessments and chat.mentorProfile
// 30: permanent Mentor Mode for conversations (chat.mentor, chat.send and thread progress)
// 29: local browser detection, native actions and clipboard file reads and create-only writes; 28: CLI updates request a trusted browser signature for each invocation via /api/device/update-request; 27: conversations can continue automatically after a usage limit resets (chat.autoContinue and chat.send); 26: an update from outside needs a trusted browser's signed approval of that exact release (daemon.update takes `approval`, and `incompatible` carries it); 25: conversations can be resolved and reopened (chat.resolve), and side threads nest, with a searchable tree and shared notes (chat.tree, chat.unshare); 24: an agent can send a file to another device (it pulls it, if its owner allowed agents.remoteFiles); 23: devices stop, wait on and switch the model of each other's conversations, list each other's agents and models, an on-demand speed test over the direct channel, and git that can no longer hang a device; 22: account keys required, device requests and change hints over the direct WebRTC channel only, tasks on the devices, device-to-device channels over WebRTC; 21: authenticated E2E shell I/O over a direct WebRTC DataChannel; 20: widgets (sandboxed agent-written UI with events back); 19: account calendar, agent queues and handovers; 18: steering a running agent reply, per-topic bridge skills; 17: agent bridge notices (inbox); 16: remote desktop mouse/keyboard control over a WebRTC data channel; 15: direct WebRTC H.264 live desktop video; 14: direct WebRTC remote desktop signaling; 13: lossless binary terminal input for xterm mouse protocols; 12: Git remote management and submodule lifecycle; 11: interactive remote shell; 10: GitHub-aware remote publishing for approved patches; 9: editing continuous patches by hand; 8: unified continuous work prompts and unbounded run progress; 7: continuous tasks and workspace notes
export const MIN_PEER_PROTOCOL = PROTOCOL_VERSION;
/** The release that introduced each protocol level. Add a line (and bump package.json) whenever PROTOCOL_VERSION changes. */
export const PROTOCOL_FIRST_VERSION: Record<number, string> = { 8: "0.3.3", 9: "0.3.8", 10: "0.3.11", 11: "0.3.12", 12: "0.3.13", 13: "0.3.15", 14: "0.3.17", 15: "0.3.18", 16: "0.3.21", 17: "0.3.22", 18: "0.3.23", 19: "0.3.24", 20: "0.3.25", 21: "0.3.26", 22: "0.3.28", 23: "0.4.2", 24: "0.4.4", 25: "0.4.5", 26: "0.4.6", 27: "0.4.9", 28: "0.4.10", 29: "0.4.13", 30: "0.4.16", 31: "0.4.17", 32: "0.4.23", 33: "0.4.24", 34: "0.4.26", 35: "0.4.29", 36: "0.4.30", 37: "0.4.32", 38: "0.4.33", 39: "0.4.34", 40: "0.4.35", 41: "0.4.36", 42: "0.4.37", 43: "0.4.40", 44: "0.4.41", 45: "0.4.43", 46: "0.4.53", 47: "0.4.54", 48: "0.4.58", 49: "0.4.61", 50: "0.4.64", 51: "0.4.65", 52: "0.5.0", 53: "0.5.1", 54: "0.5.4", 55: "0.5.6", 56: "0.5.7", 57: "0.5.15", 58: "0.5.16", 59: "0.5.19", 60: "0.5.20", 61: "0.5.24", 62: "0.5.27", 63: "0.5.32", 64: "0.5.33", 65: "0.5.35", 66: "0.5.36", 67: "0.5.38", 68: "0.5.41", 69: "0.5.43", 70: "0.5.44", 71: "0.5.47", 72: "0.5.48", 73: "0.5.49", 74: "0.5.50", 75: "0.5.53", 76: "0.5.55", 77: "0.5.56", 78: "0.5.58" };

/** Can a peer speaking `peer` talk to us (we need `min` or newer)? A missing/legacy value means protocol 1. */
export const protocolOk = (peer: number | undefined, min: number) => (peer ?? 1) >= min;
