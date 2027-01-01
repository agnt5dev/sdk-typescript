import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A test that fails would otherwise leave its worker running.
const children: ChildProcess[] = [];
afterEach(() => { for (const child of children.splice(0)) child.kill('SIGKILL'); });

/** Run the fixture, and resolve `until` when it has printed a line `times` times. */
function start(...args: string[]) {
  const child = spawn(process.execPath, ['src/__tests__/fixtures/stop-signals.mjs', ...args], {
    env: {
      ...process.env,
      AGNT5_PROJECT_ID: 'project',
      AGNT5_DEPLOYMENT_ID: 'deployment',
      AGNT5_API_KEY: 'key',
      // The worker loads the package when it is installed, as it is here.
      AGNT5_CAPTURE_OPENAI_AGENTS: String(args[0] === 'openai-agents'),
    },
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const count = (line: string) => output.split('\n').filter((printed) => printed.startsWith(`> ${line}`)).length;
  const ended = new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on('exit', (code, signal) => resolve({ code, signal })));
  return {
    child,
    count,
    async until(line: string, times = 1) {
      for (let waited = 0; count(line) < times; waited += 20) {
        if (waited > 10_000) throw new Error(`never printed "${line}":\n${output}`);
        await pause(20);
      }
    },
    /** How the process ended, or `still up` after `ms`. */
    async end(ms = 8_000) {
      const result = await Promise.race([ended, pause(ms).then(() => 'still up' as const)]);
      child.kill('SIGKILL');
      return result;
    },
  };
}

describe.skipIf(process.platform === 'win32')('stopping a worker with a signal', { timeout: 30_000 }, () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('ends run() and then the process on %s', async (signal) => {
    const worker = start('idle');
    await worker.until('running');
    worker.child.kill(signal);
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended, listeners left 0')).toBe(1);
  });

  it('takes a signal that comes while the worker starts', async () => {
    const worker = start('early');
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended, listeners left 0')).toBe(1);
  });

  it('lets runs in progress finish, and takes an echo of the signal for the same one', async () => {
    const worker = start('drain', '2500');
    await worker.until('running');
    // `npm start` passes on the signal the terminal sent to both.
    worker.child.kill('SIGINT');
    await pause(50);
    worker.child.kill('SIGINT');
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended')).toBe(1);
  });

  it.each(['SIGTERM', 'SIGINT'] as const)('ends at once on a second signal, %s', async (signal) => {
    const worker = start('drain', '60000');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    await pause(1_200);
    worker.child.kill(signal);
    expect(await worker.end(2_000)).toEqual({ code: null, signal });
    expect(worker.count('run ended')).toBe(0);
  });

  it("keeps the app's own listener, which decides about a second signal", async () => {
    const worker = start('app-listener', '3000');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    await worker.until('app heard SIGTERM');
    await pause(1_200);
    worker.child.kill('SIGTERM');
    await worker.until('app heard SIGTERM', 2);
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended, listeners left 0')).toBe(1);
  });

  it('leaves an app with other work running, and the next signal ends it as usual', async () => {
    const worker = start('app-busy');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    await worker.until('run ended, listeners left 0');
    await pause(1_500);
    expect(worker.child.exitCode).toBeNull();
    worker.child.kill('SIGTERM');
    expect(await worker.end(2_000)).toEqual({ code: null, signal: 'SIGTERM' });
  });

  it('hears the signal in a second run() of the same process', async () => {
    const worker = start('twice');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    await worker.until('run ended');
    await worker.until('running', 2);
    worker.child.kill('SIGTERM');
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended, listeners left 0')).toBe(2);
  });

  it('is not cut short by the OpenAI Agents SDK, which exits when nobody else listens', async () => {
    const worker = start('openai-agents', '1500');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    expect(await worker.end()).toEqual({ code: 0, signal: null });
    expect(worker.count('run ended')).toBe(1);
  });

  it('cannot hold back a listener that exits by itself', async () => {
    const worker = start('exits-at-once', '1500');
    await worker.until('running');
    worker.child.kill('SIGTERM');
    expect(await worker.end()).toEqual({ code: 3, signal: null });
    expect(worker.count('run ended')).toBe(0);
  });
});
