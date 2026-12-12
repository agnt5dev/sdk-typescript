/**
 * Measure how late the worker's event loop runs, for sdk-core's slot limit.
 *
 * sdk-core lets a worker take more than its base limit of runs at once, up to
 * a ceiling, only while the event loop keeps up. Agent runs mostly wait on
 * model and tool calls, so a loop serving them fires a timer within a few
 * milliseconds. When runs keep it busy with code, the timer fires late, and
 * sdk-core stops growing and retires the extra slots.
 */

/**
 * sdk-core treats reports older than 2 seconds as lag, so several reports a
 * second keep a healthy worker's limit up, while costing one short wakeup.
 */
export const LAG_REPORT_INTERVAL_MS = 250;

/**
 * Report, every `intervalMs`, how late a timer on this loop fired. Returns a
 * function that stops the probe. The timer never keeps the process alive.
 */
export function startEventLoopLagProbe(
  report: (lagMs: number) => void,
  intervalMs: number = LAG_REPORT_INTERVAL_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const schedule = () => {
    const started = performance.now();
    timer = setTimeout(() => {
      if (stopped) return;
      report(Math.max(0, performance.now() - started - intervalMs));
      schedule();
    }, intervalMs);
    (timer as { unref?: () => void }).unref?.();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}
