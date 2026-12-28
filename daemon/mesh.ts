/** Whom to stay connected to. A channel carries both devices' requests, so one per pair is enough: whichever device makes it. */
export function neighbors(self: string, ids: string[]): string[] {
  const ring = [...new Set([self, ...ids])].sort();
  const i = ring.indexOf(self), n = ring.length;
  const offsets = n <= 15 ? [1, -1, 2, -2] : [1, -1];
  return [...new Set(offsets.map(d => ring[(i + d + n) % n]!))].filter(id => id !== self);
}

export type Roster = { id: string; idpk: string; name?: string }[];
/** The device with the lower id dials; the other steps in when nothing came of that (the lower one may be older, or have forgotten this one). */
const TURN_MS = 30_000, RETRY_MIN_MS = 10_000, RETRY_MAX_MS = 180_000, STRAIGHTEN_MIN_MS = 60_000, STRAIGHTEN_MAX_MS = 10 * 60_000;

export class Mesh {
  private polling = false;
  private again = false;
  private dialing = new Set<string>();
  private attempts: number[] = [];
  private retry = new Map<string, { failures: number; until: number }>();
  private missing = new Map<string, number>();
  /** Devices only reached the long way: when a straight path is looked for next, and how often it was. */
  private straightened = new Map<string, { tries: number; at: number }>();

  constructor(private self: string, private roster: () => Promise<Roster>, private peer: {
    maintain(ids: string[]): void;
    connected(id: string): boolean;
    /** Connected, but only through another device or the server. */
    roundabout?(id: string): boolean;
    connect(who: { id: string }, straight?: boolean): Promise<unknown>;
  }, private log: (m: string) => void = () => {}, private now: () => number = Date.now) {}

  /** Something changed (the server is back, this machine woke up, a device appeared): do not wait out earlier failures. */
  reset() { this.retry.clear(); this.straightened.clear(); }

  async refresh(revoked: string[]) {
    if (this.polling) { this.again = true; return; }
    this.polling = true;
    try {
      const rows = await this.roster();
      if (!Array.isArray(rows) || rows.length > 200) return;
      const ids = rows.filter(r => typeof r?.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(r.id)
        && typeof r.idpk === "string" && /^[0-9a-f]{64}$/.test(r.idpk) && !revoked.includes(r.idpk)).map(r => r.id);
      const targets = neighbors(this.self, ids);
      this.peer.maintain(targets);
      const now = this.now();
      this.attempts = this.attempts.filter(at => now - at < 3600_000);
      for (const id of this.missing.keys()) if (!targets.includes(id)) this.missing.delete(id);
      for (const id of targets) {
        const up = this.peer.connected(id);
        if (up) { this.missing.delete(id); this.retry.delete(id); }
        // Leave room under the server's hourly channel limit for interactive requests.
        if (this.attempts.length >= 80 || this.dialing.size >= 4 || this.dialing.has(id)) continue;
        if (up) {
          if (!this.peer.roundabout?.(id)) { this.straightened.delete(id); continue; }
          const due = this.straightened.get(id) ?? { tries: 0, at: now + STRAIGHTEN_MIN_MS };
          if (due.at <= now) { this.dial(id, now, true); due.tries++; due.at = now + Math.min(STRAIGHTEN_MAX_MS, STRAIGHTEN_MIN_MS * 2 ** due.tries); }
          this.straightened.set(id, due);
          continue;
        }
        this.straightened.delete(id);
        const since = this.missing.get(id) ?? now;
        this.missing.set(id, since);
        if (this.self > id && now - since < TURN_MS) continue;
        if ((this.retry.get(id)?.until ?? 0) > now) continue;
        this.dial(id, now);
      }
    } catch {
      // Discovery can disappear while existing WebRTC channels are still healthy.
    } finally {
      this.polling = false;
      if (this.again) { this.again = false; void this.refresh(revoked); }
    }
  }
  private dial(id: string, now: number, straight = false) {
    this.attempts.push(now);
    this.dialing.add(id);
    void this.peer.connect({ id }, straight).then(() => { this.retry.delete(id); }, (e) => {
      if (straight) return; // the roundabout channel is still there
      const failures = (this.retry.get(id)?.failures ?? 0) + 1, wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
      this.retry.set(id, { failures, until: this.now() + wait });
      this.log(`could not connect to device ${id} (attempt ${failures}, next in ${wait / 1000}s): ${(e instanceof Error ? e.message : String(e)).slice(0, 160)}`);
    }).finally(() => this.dialing.delete(id));
  }
}
