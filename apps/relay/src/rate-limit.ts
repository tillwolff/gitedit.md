/**
 * Per-client connection limits for the relay (D-60): new connections per minute and per hour (fixed windows) and open
 * connections at once. Keys are client addresses (IPv6 by /64, `clientKey()`); nothing is written anywhere, and keys
 * are forgotten when their windows pass.
 */
export interface RateLimiterOptions {
  readonly perMinute: number;
  readonly perHour: number;
  readonly maxConcurrent: number;
  readonly now: () => number;
}

interface Entry {
  minuteStart: number;
  minute: number;
  hourStart: number;
  hour: number;
  open: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export class RateLimiter {
  private readonly entries = new Map<string, Entry>();
  private lastSweep = 0;

  constructor(private readonly options: RateLimiterOptions) {}

  /** Counts a new connection for `key`; `false` when it is over a limit (then nothing is counted). */
  tryOpen(key: string): boolean {
    if (!this.allows(key)) return false;
    this.open(key);
    return true;
  }

  /** Whether a new connection for `key` is within every limit; counts nothing (check several levels, then {@link open}). */
  allows(key: string): boolean {
    const e = this.current(key);
    return e === undefined || (e.minute < this.options.perMinute && e.hour < this.options.perHour && e.open < this.options.maxConcurrent);
  }

  /** Counts a new connection for `key`, without checking the limits ({@link allows} does). */
  open(key: string): void {
    let e = this.current(key);
    if (e === undefined) {
      const t = this.options.now();
      e = { minuteStart: t, minute: 0, hourStart: t, hour: 0, open: 0 };
      this.entries.set(key, e);
    }
    e.minute += 1;
    e.hour += 1;
    e.open += 1;
  }

  /** A connection of `key` ended. */
  release(key: string): void {
    const e = this.entries.get(key);
    if (e !== undefined && e.open > 0) e.open -= 1;
  }

  /** Keys currently tracked (tests). */
  get size(): number {
    return this.entries.size;
  }

  /** The entry of `key` with its windows rolled forward, `undefined` when there is none. */
  private current(key: string): Entry | undefined {
    const t = this.options.now();
    this.sweep(t);
    const e = this.entries.get(key);
    if (e === undefined) return undefined;
    if (t - e.minuteStart >= MINUTE) {
      e.minuteStart = t;
      e.minute = 0;
    }
    if (t - e.hourStart >= HOUR) {
      e.hourStart = t;
      e.hour = 0;
    }
    return e;
  }

  private sweep(t: number): void {
    if (t - this.lastSweep < MINUTE) return;
    this.lastSweep = t;
    for (const [key, e] of this.entries) {
      if (e.open === 0 && t - e.hourStart >= HOUR) this.entries.delete(key);
    }
  }
}
