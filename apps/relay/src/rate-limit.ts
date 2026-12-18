/**
 * Per-client limits for the relay (D-60): new connections per minute and per hour (fixed windows), open connections at
 * once, and bytes forwarded per hour (the same hour window). Keys are client addresses (IPv6 by /64, `clientKey()`);
 * nothing is written anywhere, and keys are forgotten when their windows pass.
 */
export interface RateLimiterOptions {
  readonly perMinute: number;
  readonly perHour: number;
  readonly maxConcurrent: number;
  /**
   * Bytes a key may have forwarded in an hour, both directions and all its connections together (round 3 review,
   * R3-4: the per-connection cap alone lets one address move terabytes a day). Unset: no budget.
   */
  readonly bytesPerHour?: number;
  readonly now: () => number;
}

interface Entry {
  minuteStart: number;
  minute: number;
  hourStart: number;
  hour: number;
  /** Bytes forwarded in the hour that began at `hourStart`. */
  bytes: number;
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
    return (
      e === undefined || (e.minute < this.options.perMinute && e.hour < this.options.perHour && e.open < this.options.maxConcurrent && this.withinBytes(e))
    );
  }

  /** Counts a new connection for `key`, without checking the limits ({@link allows} does). */
  open(key: string): void {
    let e = this.current(key);
    if (e === undefined) {
      const t = this.options.now();
      e = { minuteStart: t, minute: 0, hourStart: t, hour: 0, bytes: 0, open: 0 };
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

  /**
   * Counts `n` forwarded bytes for `key`; `false` once the key is over its hourly budget (the caller ends the
   * connection). A key without an entry (its connection was never counted) is not tracked.
   */
  addBytes(key: string, n: number): boolean {
    const e = this.current(key);
    if (e === undefined) return true;
    e.bytes += n;
    return this.withinBytes(e);
  }

  private withinBytes(e: Entry): boolean {
    return this.options.bytesPerHour === undefined || e.bytes <= this.options.bytesPerHour;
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
      e.bytes = 0;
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
