/** What agents used over time (daemon/usagelog.ts), as a device tells it to its owner's browsers. */
export type Used = { /** Read fresh, and written. */ input: number; output: number; /** Read again from the cache: much cheaper, so counted apart. */ cached: number; cost: number; /** Tokens in `input` and `output` whose price is not known: `cost` is without them. */ unpriced: number; replies: number };
/** `who`: an agent's id, "chats" for the person's own chats, "background" for the small questions Doroko asks by itself, or "editor" for suggestions and commit messages in a code editor. `day`: days since 1970, where the browser is. */
export type UsedDay = Used & { day: number; who: string; agent: string; model: string };
export type UsedChat = Used & { thread: string; ws: string; title: string; /** It is still there to be opened. */ open: boolean };
export const RANGES = [7, 30, 90] as const;
export type Range = (typeof RANGES)[number];
export type UsageHistory = { /** The first it knows of. */ since?: number; days: UsedDay[]; names: Record<string, string>; /** The person's own chats that used most. */ chats: Record<Range, UsedChat[]> };
export const DAY = 86_400_000;
/** `tz`: minutes behind UTC, as Date.getTimezoneOffset gives it. */
export const dayOf = (at: number, tz: number) => Math.floor((at - tz * 60_000) / DAY);
export const none = (): Used => ({ input: 0, output: 0, cached: 0, cost: 0, unpriced: 0, replies: 0 });
export function addUsed<T extends Used>(to: T, u: Used): T { to.input += u.input; to.output += u.output; to.cached += u.cached; to.cost += u.cost; to.unpriced += u.unpriced; to.replies += u.replies; return to; }
