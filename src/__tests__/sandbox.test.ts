import { beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemorySandbox, Sandbox } from '../sandbox.js';
import { loadProvidersFromEnv } from '../sandbox-providers.js';

vi.mock('../sandbox-providers.js', async importOriginal => ({
  ...await importOriginal<typeof import('../sandbox-providers.js')>(),
  loadProvidersFromEnv: vi.fn(),
}));

describe('InMemorySandbox', () => {
  it('round-trips, lists, and deletes files', async () => {
    const sandbox = new InMemorySandbox();

    const written = await sandbox.writeFile('/tmp/example.txt', 'hello');
    const read = await sandbox.readFile('/tmp/example.txt');
    const listed = await sandbox.listFiles('/tmp');

    expect(written).toMatchObject({ success: true, size: 5 });
    expect(read.content.toString('utf8')).toBe('hello');
    expect(listed.files.map((file) => file.path)).toEqual(['/tmp/example.txt']);
    await expect(sandbox.deleteFile('/tmp/example.txt')).resolves.toBe(true);
    await expect(sandbox.listFiles('/tmp')).resolves.toMatchObject({ total: 0 });
  });

  it('rejects reads for missing files', async () => {
    const sandbox = new InMemorySandbox();

    await expect(sandbox.readFile('/tmp/missing.txt')).rejects.toThrow('sandbox file not found');
  });

  it('labels deterministic execution output', async () => {
    const sandbox = new InMemorySandbox();

    await expect(sandbox.executeCode("console.log('hello')", 'javascript')).resolves.toMatchObject({
      exitCode: 0,
      stdout: "[javascript] console.log('hello')",
    });
  });
});

describe('Sandbox with a provider', () => {
  let created: string[];
  let destroyed: string[];
  /** One for each start under way: lets it finish, or fails it. */
  let starts: Array<{ finish: () => void; fail: (error: Error) => void }>;

  beforeEach(() => {
    created = [];
    destroyed = [];
    starts = [];
    const create = () => new Promise((resolve, reject) => {
      starts.push({
        finish: () => {
          const sandboxId = `instance-${created.length + 1}`;
          created.push(sandboxId);
          resolve({
            sandboxId,
            readFile: async (path: string) => ({ path, content: Buffer.from(sandboxId) }),
            listFiles: async (path: string) => ({ path, total: 0, files: [] }),
          });
        },
        fail: reject,
      });
    });
    const destroy = async (sandboxId: string) => { destroyed.push(sandboxId); };
    vi.mocked(loadProvidersFromEnv).mockReturnValue({ fake: { create, destroy } } as any);
  });

  const read = async (sandbox: Sandbox) => (await sandbox.readFile('a.txt')).content.toString();

  it('starts one instance for calls that overlap, and destroys it', async () => {
    const sandbox = new Sandbox({ provider: 'fake' });
    const calls = Promise.all([read(sandbox), sandbox.listFiles('.'), read(sandbox)]);
    for (const start of starts) start.finish();

    expect(await calls).toMatchObject(['instance-1', { total: 0 }, 'instance-1']);
    await sandbox.close();
    expect(created).toEqual(['instance-1']);
    expect(destroyed).toEqual(['instance-1']);
  });

  it('starts again after a start that failed', async () => {
    const sandbox = new Sandbox({ provider: 'fake' });
    const calls = Promise.allSettled([read(sandbox), read(sandbox)]);
    for (const start of starts) start.fail(new Error('no capacity'));
    expect(await calls).toMatchObject([
      { status: 'rejected', reason: { message: 'no capacity' } },
      { status: 'rejected', reason: { message: 'no capacity' } },
    ]);

    const again = read(sandbox);
    starts.at(-1)!.finish();
    expect(await again).toBe('instance-1');
  });

  it('destroys the instance of a start under way when it closes', async () => {
    const sandbox = new Sandbox({ provider: 'fake' });
    const starting = sandbox.start();
    const closing = sandbox.close();
    starts[0].finish();
    await Promise.all([starting, closing]);
    expect(destroyed).toEqual(['instance-1']);

    const next = read(sandbox);
    starts.at(-1)!.finish();
    expect(await next).toBe('instance-2');
  });

  it('closes when the start under way fails', async () => {
    const sandbox = new Sandbox({ provider: 'fake' });
    const starting = sandbox.start().catch((error: Error) => error.message);
    const closing = sandbox.close();
    starts[0].fail(new Error('no capacity'));

    await expect(closing).resolves.toBeUndefined();
    expect(await starting).toBe('no capacity');
    expect(destroyed).toEqual([]);
  });
});
