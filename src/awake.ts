import { setTimeout as delay } from "node:timers/promises";

/** How much of a limit one timer covers. A timer that spans a sleep still counts as this much at most. */
const SLICE_MS = 5_000;

/**
 * Like setTimeout, but only time the machine is awake counts. A time limit is for the work a run
 * does, and a sleeping Mac does none: a closed laptop on battery wakes for seconds every quarter
 * of an hour, so a limit on the clock ended runs that had hardly started. The limit is spent a
 * slice at a time; timers stand still during sleep (or fire once, overdue, on waking), so however
 * long a sleep lasts it uses up one slice at most.
 */
export function awakeTimeout(onDue: () => void, ms: number, sliceMs = SLICE_MS): { clear(): void; elapsedAwakeMs(): number } {
  let left = ms;
  let spent = 0;
  let sliceStart = Date.now();
  let cleared = false;
  let timer: NodeJS.Timeout;
  const arm = () => {
    const slice = Math.min(left, sliceMs);
    sliceStart = Date.now();
    timer = setTimeout(() => {
      spent += slice;
      left -= slice;
      if (left > 0) arm();
      else onDue();
    }, slice);
  };
  arm();
  return {
    clear: () => {
      if (!cleared) {
        cleared = true;
        spent += Math.min(Math.max(0, Date.now() - sliceStart), sliceMs);
      }
      clearTimeout(timer);
    },
    elapsedAwakeMs: () => (cleared ? spent : spent + Math.min(Math.max(0, Date.now() - sliceStart), sliceMs)),
  };
}

export interface WakefulnessOptions {
  /** How long the machine must stay awake after a sleep before work starts. */
  settleMs?: number;
  /** How often it looks; a gap of three of these between looks is a sleep. */
  tickMs?: number;
  /** A clock, in milliseconds, that keeps running while the machine sleeps. */
  now?: () => number;
}

/**
 * Tells a machine that is awake to stay from one that woke for a moment. A sleeping Mac wakes by
 * itself every quarter of an hour or so, on battery for seconds at a time: timers that came due
 * fire, and work started then is cut off at once, its network gone (most of this machine's failed
 * runs began that way). A sleep shows as a gap between looks at a clock that runs through it (on
 * macOS, Node's monotonic clock does); work waits until the machine has since stayed awake for `settleMs`.
 * A server whose event loop was blocked for three looks reads as a sleep too, which costs a wait of
 * `settleMs`, not a run.
 */
export class Wakefulness {
  readonly settleMs: number;
  private readonly tickMs: number;
  private readonly now: () => number;
  private seen: number;
  /** When it last woke; null while no sleep has been seen (a server starts on a machine in use). */
  private wokeAt: number | null = null;
  private stopped = false;
  private readonly ticker: NodeJS.Timeout;

  constructor({ settleMs = 60_000, tickMs = SLICE_MS, now = () => performance.now() }: WakefulnessOptions = {}) {
    this.settleMs = settleMs;
    this.tickMs = tickMs;
    this.now = now;
    this.seen = now();
    // Without regular looks, the first question after a quiet spell would read as a wake.
    this.ticker = setInterval(() => this.settlesIn(), tickMs);
    this.ticker.unref();
  }

  /** How long until the machine has stayed awake long enough for work to start; 0 when it has. */
  settlesIn(): number {
    if (this.stopped) return 0;
    const now = this.now();
    if (now - this.seen > this.tickMs * 3) this.wokeAt = now;
    this.seen = now;
    return this.wokeAt === null ? 0 : Math.max(0, this.wokeAt + this.settleMs - now);
  }

  /** Resolves once the machine has stayed awake long enough; at once when it already has. */
  async settled(): Promise<void> {
    for (let wait = this.settlesIn(); wait > 0; wait = this.settlesIn()) await delay(wait, undefined, { ref: false });
  }

  /** Stops looking; whoever waits is let go. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.ticker);
  }
}
