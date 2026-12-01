/** How much of a limit one timer covers. A timer that spans a sleep still counts as this much at most. */
const SLICE_MS = 5_000;

/**
 * Like setTimeout, but only time the machine is awake counts. A time limit is for the work a run
 * does, and a sleeping Mac does none: a closed laptop on battery wakes for seconds every quarter
 * of an hour, so a limit on the clock ended runs that had hardly started. The limit is spent a
 * slice at a time; timers stand still during sleep (or fire once, overdue, on waking), so however
 * long a sleep lasts it uses up one slice at most.
 */
export function awakeTimeout(onDue: () => void, ms: number, sliceMs = SLICE_MS): { clear(): void } {
  let left = ms;
  let timer: NodeJS.Timeout;
  const arm = () => {
    const slice = Math.min(left, sliceMs);
    timer = setTimeout(() => {
      left -= slice;
      if (left > 0) arm();
      else onDue();
    }, slice);
  };
  arm();
  return { clear: () => clearTimeout(timer) };
}
