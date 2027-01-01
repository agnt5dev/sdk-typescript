const STOP_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/**
 * A signal this soon after the first is the same request: Ctrl+C reaches every
 * process of the terminal, and `npm start` then passes it on as well.
 */
const SAME_REQUEST_MS = 1_000;

/**
 * Listen for the signals that stop a worker, and return a function that stops
 * listening. sdk-core hears them by itself and lets the runs in progress finish.
 *
 * The listener is needed all the same. Without one, Node answers a signal by
 * sending it to the process again, to end it. sdk-core's own handler keeps the
 * process from ending, so that goes on forever and no JavaScript runs.
 *
 * A second signal stops the wait: with nobody else listening it goes to the
 * process again, which now ends. An app with a listener of its own decides.
 */
export function listenForStopSignals(): () => void {
  if (typeof process === 'undefined' || typeof process.on !== 'function') return () => {};
  let firstAt: number | undefined;
  const onSignal = (signal: NodeJS.Signals) => {
    firstAt ??= performance.now();
    if (performance.now() - firstAt < SAME_REQUEST_MS) return;
    stop();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  const stop = () => {
    for (const signal of STOP_SIGNALS) process.removeListener(signal, onSignal);
  };
  for (const signal of STOP_SIGNALS) process.on(signal, onSignal);
  return stop;
}
