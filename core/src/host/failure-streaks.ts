const TICK_MS = 5_000;
const SLEEP_GAP_MS = 15_000;
export const REPORT_AFTER_MS = 2 * 60_000;

/**
 * Says when a failure that the host retries has lasted long enough to report. Only time awake counts: timers do not
 * run while the computer sleeps, so a late tick means it slept, and every count starts again.
 */
export class FailureStreaks {
  private readonly startedAt = new Map<string, number>();
  private lastTick: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly now: () => number = Date.now) {
    this.lastTick = now();
  }

  private tick(): void {
    const at = this.now();
    if (at - this.lastTick > SLEEP_GAP_MS) this.startedAt.clear();
    this.lastTick = at;
  }

  /** Records one failed try. True when tries have failed for REPORT_AFTER_MS without a success or a sleep. */
  failed(key: string): boolean {
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), TICK_MS);
      this.timer.unref?.();
      this.lastTick = this.now();
    }
    // A retry can run before the ticker does after a wake.
    this.tick();
    const startedAt = this.startedAt.get(key) ?? this.now();
    this.startedAt.set(key, startedAt);
    return this.now() - startedAt >= REPORT_AFTER_MS;
  }

  succeeded(key: string): void {
    this.startedAt.delete(key);
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.startedAt.clear();
  }
}
