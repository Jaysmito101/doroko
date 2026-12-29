/** Stands in for web/chats-cache.ts in the sample: nothing is kept in the browser. */
export type { CachedThread } from "../chats-cache.ts";
const nothing = async () => null, done = async () => {};
export const readCachedChats = nothing, takeCarriedChats = nothing, readCachedThread = nothing, readCachedSchedule = nothing;
export const writeCachedChats = done, writeCachedThread = done, removeCachedThread = done, writeCachedSchedule = done, clearChatCache = done;
