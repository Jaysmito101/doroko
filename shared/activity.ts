/** What a device keeps in its own security log (daemon/activity.ts), and how each is called on the Account page. `warn`: worth a look. */
export const ACTIVITY = {
  device_authorized: ["Device authorized", ""],
  browser_connected: ["Browser connected", ""],
  browser_refused: ["Browser refused", "warn"],
  session_opened: ["Remote session opened", ""],
  access_revoked: ["Browsers or devices signed out", "warn"],
  account_pq_enabled: ["Post-quantum account key added", ""],
  recovery_started: ["Account recovery started here", "warn"],
  recovery_saved: ["Recovery file saved", ""],
  device_connected: ["Device connected", ""],
  device_refused: ["Device refused", "warn"],
  device_key_changed: ["Device key changed", "warn"],
  update_approved: ["Update approved", ""],
  update_success: ["Daemon updated", ""],
  update_signature_failed: ["Update refused", "warn"],
  release_key_changed: ["Release keys updated", "warn"],
  turn_added: ["TURN relay added", ""],
  turn_removed: ["TURN relay removed", ""],
  meet_changed: ["How devices are found changed", ""],
  editor_approved: ["Editor approved", "warn"],
  editor_removed: ["Editor removed", ""],
  backup_made: ["Backup made", ""],
  backup_restored: ["Backup restored", "warn"],
} as const satisfies Record<string, readonly [string, "" | "warn"]>;
export type ActivityEvent = keyof typeof ACTIVITY;
export type ActivityRow = { ts: number; event: ActivityEvent; detail: string };
