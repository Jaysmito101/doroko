/** Channels carry RPCs in one direction. Keep both directions warm for each ring neighbor. */
export function neighbors(self: string, ids: string[]): string[] {
  const ring = [...new Set([self, ...ids])].sort();
  const i = ring.indexOf(self), n = ring.length;
  const offsets = n <= 15 ? [1, -1, 2, -2] : [1, -1];
  return [...new Set(offsets.map(d => ring[(i + d + n) % n]!))].filter(id => id !== self);
}

export type Roster = { id: string; idpk: string }[];

export class Mesh {
  private polling = false;
  private dialing = new Set<string>();
  private attempts: number[] = [];
  private retry = new Map<string, number>();

  constructor(private self: string, private roster: () => Promise<Roster>, private peer: {
    maintain(ids: string[]): void;
    connected(id: string): boolean;
    connect(who: { id: string }): Promise<unknown>;
  }) {}

  async refresh(revoked: string[]) {
    if (this.polling) return;
    this.polling = true;
    try {
      const rows = await this.roster();
      if (!Array.isArray(rows) || rows.length > 200) return;
      const ids = rows.filter(r => typeof r?.id === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(r.id)
        && typeof r.idpk === "string" && /^[0-9a-f]{64}$/.test(r.idpk) && !revoked.includes(r.idpk)).map(r => r.id);
      const targets = neighbors(this.self, ids);
      this.peer.maintain(targets);
      const now = Date.now();
      for (const [id, until] of this.retry) if (until <= now) this.retry.delete(id);
      this.attempts = this.attempts.filter(at => now - at < 3600_000);
      for (const id of targets) {
        if (this.attempts.length >= 80 || this.dialing.size >= 4) break;
        if (this.dialing.has(id) || this.peer.connected(id) || this.retry.has(id)) continue;
        this.attempts.push(now);
        this.dialing.add(id);
        // Leave room under the server's hourly channel limit for interactive requests.
        void this.peer.connect({ id }).catch(() => this.retry.set(id, Date.now() + 180_000))
          .finally(() => this.dialing.delete(id));
      }
    } catch {
      // Discovery can disappear while existing WebRTC channels are still healthy.
    } finally {
      this.polling = false;
    }
  }
}
