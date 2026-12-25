/**
 * Reviews waiting for a decision, such as the exact prompt of a recipe. What they hold is private text, so it is kept
 * for as long as it can still be used and no longer: one that expired, whose conversation is gone or whose basis
 * changed is dropped at once, and the oldest give way when there are too many. A dropped one leaves only the reason.
 */
type Entry<T> = { value: T; expires: number; bytes: number };
export type PendingLimits = { entries: number; bytes: number };
export class PendingReviews<T> {
  now = () => Date.now();
  readonly limits: PendingLimits; bytes = 0;
  private readonly entries = new Map<string, Entry<T>>(); private readonly reasons = new Map<string, string>();
  private readonly problem: (value: T) => string; private readonly expired: string; private timer?: NodeJS.Timeout;
  /** `problem` says why a review no longer holds, or nothing while it does; `expired` is said for one that ran out. */
  constructor(limits: PendingLimits, expired: string, problem: (value: T) => string) { this.limits = limits; this.expired = expired; this.problem = problem; }
  get size() { return this.entries.size; }
  add(token: string, value: T, expires: number) {
    const bytes = Buffer.byteLength(JSON.stringify(value)); if (bytes > this.limits.bytes) throw new Error('This is too large to review');
    this.sweep(); while (this.entries.size && (this.entries.size >= this.limits.entries || this.bytes + bytes > this.limits.bytes)) this.drop(this.entries.keys().next().value!, this.expired);
    this.entries.set(token, { value, expires, bytes }); this.bytes += bytes; this.schedule();
  }
  /** The review of a token, once. Throws why when it cannot be used any more. */
  take(token: unknown): T {
    this.sweep(); const entry = typeof token === 'string' ? this.entries.get(token) : undefined;
    if (!entry) throw new Error(typeof token === 'string' && this.reasons.get(token) || this.expired);
    this.remove(token as string); return entry.value;
  }
  discard(token: string) { this.remove(token); }
  /** Drops the reviews of something that is going away. */
  forget(match: (value: T) => boolean) { for (const [token, entry] of this.entries) if (match(entry.value)) this.drop(token, this.expired); }
  /** Drops everything that cannot be used any more. Costs nothing while no review is waiting. */
  sweep() {
    if (!this.entries.size) return; const now = this.now();
    for (const [token, entry] of this.entries) { let reason = entry.expires <= now ? this.expired : ''; if (!reason) try { reason = this.problem(entry.value); } catch { reason = this.expired; } if (reason) this.drop(token, reason); }
  }
  clear() { clearTimeout(this.timer); this.timer = undefined; this.entries.clear(); this.reasons.clear(); this.bytes = 0; }
  private remove(token: string) { const entry = this.entries.get(token); if (!entry) return; this.entries.delete(token); this.bytes -= entry.bytes; if (!this.entries.size) { clearTimeout(this.timer); this.timer = undefined; } }
  private drop(token: string, reason: string) { this.remove(token); this.reasons.delete(token); this.reasons.set(token, reason); while (this.reasons.size > this.limits.entries) this.reasons.delete(this.reasons.keys().next().value!); }
  /** An abandoned review goes when it expires, also when nobody asks for another one. */
  private schedule() {
    if (this.timer || !this.entries.size) return; const next = Math.min(...[...this.entries.values()].map(entry => entry.expires));
    this.timer = setTimeout(() => { this.timer = undefined; this.sweep(); this.schedule(); }, Math.max(1000, next - this.now() + 50)); this.timer.unref();
  }
}
