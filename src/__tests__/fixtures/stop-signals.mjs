// A worker in a process of its own, for the tests that stop it. Prints what
// happened, one line each, and never ends the process itself.
import { createServer } from 'node:http';
import { Worker } from '../../../dist/worker.js';
import { workflow } from '../../../dist/workflow.js';

const print = (line) => process.stdout.write(`> ${line}\n`);
const [mode, drainMs] = process.argv.slice(2);
console.log = () => {};
workflow('work', async () => 'done');

if (mode === 'app-listener') process.on('SIGTERM', () => print('app heard SIGTERM'));
if (mode === 'exits-at-once') process.on('SIGTERM', () => process.exit(3));
const before = process.listenerCount('SIGTERM');

// Nothing listens on port 1: the native worker keeps trying to connect, which
// is enough to see how it takes a signal.
const worker = () => new Worker('stop-signals', { coordinatorEndpoint: 'http://127.0.0.1:1' });
const run = async (target) => {
  const running = target.run();
  setTimeout(() => print('running'), 1000);
  await running;
  print(`run ended, listeners left ${process.listenerCount('SIGTERM') - before}`);
};

const first = worker();
if (drainMs) {
  // Runs in progress: the real native run() ends that much later.
  let native;
  Object.defineProperty(first, 'nativeWorker', {
    get: () => native,
    set(created) {
      native = created;
      if (!native) return;
      const run = native.run.bind(native);
      native.run = () => run().then(() => new Promise((resolve) => setTimeout(resolve, Number(drainMs))));
    },
  });
}
if (mode === 'early') {
  // The signal comes before sdk-core has begun to listen.
  let native;
  Object.defineProperty(first, 'nativeWorker', {
    get: () => native,
    set(created) {
      native = created;
      if (!native) return;
      const run = native.run.bind(native);
      native.run = () => {
        const running = run();
        process.kill(process.pid, 'SIGTERM');
        return running;
      };
    },
  });
}
if (mode === 'app-busy') createServer().listen(0, '127.0.0.1');
await run(first);
if (mode === 'twice') await run(worker());
