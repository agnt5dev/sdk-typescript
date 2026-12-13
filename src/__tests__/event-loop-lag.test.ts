import { afterEach, describe, expect, it, vi } from 'vitest';
import { startEventLoopLagProbe } from '../event-loop-lag.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('event loop lag probe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports no lag for an on-time timer and the delay for a late one', () => {
    vi.useFakeTimers();
    // The clock read when each timer is set, then when it fires.
    const readings = [1_000, 1_250, 1_250, 1_620];
    const reports: number[] = [];
    const stop = startEventLoopLagProbe((lag) => reports.push(lag), 250, () => readings.shift()!);

    vi.advanceTimersByTime(500);
    stop();

    expect(reports).toEqual([0, 120]);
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

  it('stops reporting once stopped', () => {
    vi.useFakeTimers();
    const reports: number[] = [];
    const stop = startEventLoopLagProbe((lag) => reports.push(lag), 10);
    vi.advanceTimersByTime(30);
    stop();
    const count = reports.length;
    vi.advanceTimersByTime(100);

    expect(count).toBe(3);
    expect(reports.length).toBe(count);
  });
});

describe('worker run', () => {
  function workerWith(native: Record<string, unknown>) {
    return import('../worker.js').then(({ Worker }) => {
      const stub = new Proxy(native, {
        get: (target, key: string) => (key in target ? target[key] : () => undefined),
      });
      const worker = new Worker('lag-test', { serviceVersion: 'v1' });
      (worker as any).initialize = async () => {
        (worker as any).nativeWorker = stub;
      };
      return worker;
    });
  }

  it('reports the event loop lag to the native worker while it runs, and stops after', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reports: number[] = [];
    let finish!: () => void;
    const worker = await workerWith({
      run: () => new Promise<void>((resolve) => { finish = resolve; }),
      reportRuntimeLag: (lag: number) => reports.push(lag),
    });

    const running = worker.run();
    await vi.advanceTimersByTimeAsync(1_000);
    finish();
    await running;
    const count = reports.length;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(count).toBeGreaterThanOrEqual(3);
    expect(reports.length).toBe(count);
  });

  it('stops reporting when the native run fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reports: number[] = [];
    let fail!: (error: Error) => void;
    const worker = await workerWith({
      run: () => new Promise<void>((_, reject) => { fail = reject; }),
      reportRuntimeLag: (lag: number) => reports.push(lag),
    });

    const running = worker.run();
    const outcome = running.then(() => 'resolved', () => 'rejected');
    await vi.advanceTimersByTimeAsync(600);
    fail(new Error('connection lost'));
    expect(await outcome).toBe('rejected');
    const count = reports.length;
    await vi.advanceTimersByTimeAsync(1_000);

    expect(count).toBeGreaterThanOrEqual(2);
    expect(reports.length).toBe(count);
  });

  it('runs with a native binding that has no lag report', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let finish!: () => void;
    const native: Record<string, unknown> = {
      run: () => new Promise<void>((resolve) => { finish = resolve; }),
      reportRuntimeLag: undefined,
    };
    const worker = await workerWith(native);

    const running = worker.run();
    await vi.advanceTimersByTimeAsync(600);
    finish();

    await expect(running).resolves.toBeUndefined();
  });
});
