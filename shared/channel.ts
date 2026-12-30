/**
 * A channel is a conversation without a coding agent of its own: the person and the agents they invited. It is a thread like any other
 * (daemon/agentchat.ts) in a pseudo workspace, kept on one device; its members may live on others. Only members read and post there.
 */
export const CHANNEL_WS = "doroko-channels";
/** What stands in its `agent` field: no connector has this id, so nothing can be started for it. */
export const CHANNEL_AGENT = "channel";
export const CHANNEL = { name: 40, topic: 250, members: 30 } as const;

export const isChannel = (t: { ws: string }) => t.ws === CHANNEL_WS;
/** "Release  Plans!" -> "release-plans". Empty when nothing usable is left. */
export const channelName = (s: string): string =>
  s.normalize("NFC").toLowerCase().replace(/[\s.,/\\]+/g, "-").replace(/[^\p{L}\p{M}\p{N}_-]/gu, "").replace(/-{2,}/g, "-").slice(0, CHANNEL.name).replace(/^-+|-+$/g, "");
