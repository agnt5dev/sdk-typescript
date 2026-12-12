import { describe, expect, it } from 'vitest';
import { startEventLoopLagProbe } from '../event-loop-lag.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('event loop lag probe', () => {
  it('reports little lag on an idle loop', async () => {
    const reports: number[] = [];
    const stop = startEventLoopLagProbe((lag) => reports.push(lag), 10);
    await sleep(100);
    stop();

    expect(reports.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...reports)).toBeLessThan(50);
  });

  it('reports the delay when code keeps the loop busy', async () => {
    const reports: number[] = [];
    const stop = startEventLoopLagProbe((lag) => reports.push(lag), 10);
    await sleep(20);
    const until = performance.now() + 200;
    while (performance.now() < until) {
      // A run holding the loop with code delays every timer on it.
    }
    await sleep(30);
    stop();

    expect(Math.max(...reports)).toBeGreaterThanOrEqual(150);
  });

  it('stops reporting once stopped', async () => {
    const reports: number[] = [];
    const stop = startEventLoopLagProbe((lag) => reports.push(lag), 10);
    await sleep(30);
    stop();
    const count = reports.length;
    await sleep(50);

    expect(reports.length).toBe(count);
  });
});

describe('worker run', () => {
  it('reports the event loop lag to the native worker while it runs, and stops after', async () => {
    const { Worker } = await import('../worker.js');
    const reports: number[] = [];
    const native: Record<string, unknown> = new Proxy(
      {
        run: () => sleep(700),
        reportRuntimeLag: (lag: number) => reports.push(lag),
      } as Record<string, unknown>,
      { get: (target, key: string) => (key in target ? target[key] : () => undefined) },
    );
    const worker = new Worker('lag-test', { serviceVersion: 'v1' });
    (worker as any).initialize = async () => {
      (worker as any).nativeWorker = native;
    };

    await worker.run();
    const count = reports.length;
    await sleep(300);

    expect(count).toBeGreaterThanOrEqual(2);
    expect(reports.length).toBe(count);
  });
});
