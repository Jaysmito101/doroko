/** Limits on background processes (daemon/procs.ts). Kept apart so the bridge's docs can use them without loading the process code. */
export const PROC_LIMITS = { perConversation: 6, total: 24, maxHours: 12, defaultHours: 4, keepBytes: 256 * 1024, line: 4000 } as const;
