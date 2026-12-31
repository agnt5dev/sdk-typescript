import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGNT5Error,
  Client,
  ConnectedAccountNotFoundError,
  ConnectLinkError,
  CredentialBrokerError,
  PrincipalAccounts,
  PrincipalProxy,
  ValidationError,
} from '../index.js';

const KEY = 'agnt5_sk_test';
const SECRET = 'MARKERtoken';
const LINK_URL = `https://connect.example.com/connect/${SECRET}`;
const LINK = { url: LINK_URL, expires_at: '2026-12-23T18:15:00Z' };
const GITHUB = {
  connected_account_id: '3f0c0f0e-6a55-4a37-8a0c-0d7f0f1f2a11',
  provider: 'github',
  state: 'active',
  scopes: ['read:user', 'repo'],
  provider_account_id: 'octocat' as string | null,
  connected_at: '2026-12-23T18:00:00Z',
};
// What the API answers for an account connected with a pasted key.
const RESEND = {
  ...GITHUB,
  provider: 'resend',
  scopes: [],
  provider_account_id: null,
  connected_at: '2026-12-23T18:00:00.123456789Z',
};

interface Sent { method?: string; path?: string; headers: IncomingHttpHeaders; body: string }

let server: Server;
let sent: Sent[];
let answer: { status: number; body: string } | 'never';
let gatewayUrl: string;

function answers(status: number, body: unknown): void {
  answer = { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
}

beforeEach(async () => {
  for (const name of ['AGNT5_API_KEY', 'AGNT5_DEPLOYMENT_ID', 'AGNT5_TENANT_ID']) vi.stubEnv(name, '');
  sent = [];
  server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      sent.push({ method: request.method, path: request.url, headers: request.headers, body });
      if (answer !== 'never') response.writeHead(answer.status).end(answer.body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  gatewayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

function sam(options = {}, userId = 'u_sam'): PrincipalProxy {
  return new Client({ gatewayUrl, apiKey: KEY, ...options }).principal(userId);
}

async function rejection(call: Promise<unknown>): Promise<any> {
  return call.then(() => { throw new Error('the call succeeded'); }, error => error);
}

const calls = [
  ['connectLink', (principal: PrincipalProxy, signal?: AbortSignal) => principal.connectLink('github', { signal })],
  ['accounts.list', (principal: PrincipalProxy, signal?: AbortSignal) => principal.accounts.list({ signal })],
  ['accounts.revoke', (principal: PrincipalProxy, signal?: AbortSignal) => principal.accounts.revoke('account-1', { signal })],
] as const;

describe('connectLink', () => {
  it('returns the URL and its expiry', async () => {
    answers(201, LINK);
    const link = await sam().connectLink('github', { returnTo: 'https://app.example.com/settings' });
    expect(link).toEqual({ url: LINK_URL, expiresAt: new Date('2026-12-23T18:15:00Z') });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/v1/principals/u_sam/connect-links' });
    expect(sent[0].headers['x-api-key']).toBe(KEY);
    expect(JSON.parse(sent[0].body)).toEqual({ provider: 'github', return_to: 'https://app.example.com/settings' });
  });

  it('sends returnTo only when given, and leaves an empty one for the API to refuse', async () => {
    answers(201, LINK);
    await sam().connectLink('github');
    await sam().connectLink('github', { returnTo: '' });
    expect(sent.map(request => JSON.parse(request.body))).toEqual([
      { provider: 'github' },
      { provider: 'github', return_to: '' },
    ]);
  });

  it.each(['provider_not_supported', 'no_oauth_app', 'return_to_not_allowed', 'a_newer_reason'])(
    'rejects a refused link with its reason: %s',
    async reason => {
      const said = 'This environment has no OAuth app for github. Set one up first.';
      answers(400, { error: said, error_code: 'CONNECT_LINK_REFUSED', reason, provider: 'github' });
      const error = await rejection(sam().connectLink('github'));
      expect(error).toBeInstanceOf(ConnectLinkError);
      expect(error).toBeInstanceOf(CredentialBrokerError);
      expect(error).toBeInstanceOf(AGNT5Error);
      expect(error).toMatchObject({ name: 'ConnectLinkError', reason, code: 'CONNECT_LINK_REFUSED', retryable: false });
      expect(error.message).toContain(said);
    },
  );

  it('keeps the URL out of printed output', async () => {
    answers(201, LINK);
    const link = await sam().connectLink('github');
    for (const shown of [inspect(link), inspect({ deep: [link] }), inspect(link, { showHidden: true }), String(link)]) {
      expect(shown).not.toContain(SECRET);
    }
    expect(inspect(link)).toContain('2026-12-23T18:15:00.000Z');
    // The application still sends the link on as it likes.
    expect({ ...link }.url).toBe(LINK_URL);
    expect(Object.keys(link)).toEqual(['url', 'expiresAt']);
  });

  it.each([
    ['cut off', JSON.stringify(LINK).slice(0, -1)],
    ['not JSON', LINK_URL],
    ['no expiry', { url: LINK_URL }],
    ['a bad expiry', { url: LINK_URL, expires_at: SECRET }],
    ['a URL that is no text', { url: [LINK_URL], expires_at: LINK.expires_at }],
    ['an empty URL', { url: '', expires_at: LINK.expires_at }],
    ['null', 'null'],
  ])('rejects an unreadable answer without showing it: %s', async (_name, body) => {
    answers(201, body);
    const error = await rejection(sam().connectLink('github'));
    expect(error).toBeInstanceOf(CredentialBrokerError);
    expect(error.code).toBe('invalid_response');
    expect(inspect(error, { showHidden: true })).not.toContain(SECRET);
  });
});

describe('accounts.list', () => {
  it("returns the principal's accounts", async () => {
    answers(200, { accounts: [GITHUB, RESEND] });
    expect(await sam().accounts.list()).toEqual([
      {
        connectedAccountId: GITHUB.connected_account_id,
        provider: 'github',
        state: 'active',
        scopes: ['read:user', 'repo'],
        providerAccountId: 'octocat',
        connectedAt: new Date('2026-12-23T18:00:00Z'),
        missingScopes: [],
      },
      {
        connectedAccountId: GITHUB.connected_account_id,
        provider: 'resend',
        state: 'active',
        scopes: [],
        providerAccountId: undefined,
        connectedAt: new Date('2026-12-23T18:00:00.123Z'),
        missingScopes: [],
      },
    ]);
    expect(sent[0]).toMatchObject({ method: 'GET', path: '/v1/principals/u_sam/accounts', body: '' });
    expect(sent[0].headers['x-api-key']).toBe(KEY);
  });

  it("says why an account can't be used", async () => {
    const lacksScope = { ...GITHUB, reason: 'permission_missing', reason_since: '2026-12-24T09:30:00Z', missing_scopes: ['gist'] };
    answers(200, { accounts: [lacksScope, { ...GITHUB, reason: null, reason_since: null, missing_scopes: [] }] });
    const [first, second] = await sam().accounts.list();
    expect(first).toMatchObject({
      state: 'active', reason: 'permission_missing', reasonSince: new Date('2026-12-24T09:30:00Z'), missingScopes: ['gist'],
    });
    expect([second.reason, second.reasonSince, second.missingScopes]).toEqual([undefined, undefined, []]);
  });

  it('is empty for a principal with no accounts', async () => {
    answers(200, { accounts: [] });
    expect(await sam().accounts.list()).toEqual([]);
  });

  it('takes states and fields a newer runtime adds', async () => {
    answers(200, { accounts: [{ ...GITHUB, state: 'sleeping', new: 1 }], next: 'x' });
    expect((await sam().accounts.list())[0].state).toBe('sleeping');
  });

  it.each([['{'], [{}], [{ accounts: ['x'] }], [{ accounts: [{ ...GITHUB, connected_at: null }] }]])(
    'rejects an unreadable list rather than reading it as empty: %j',
    async body => {
      answers(200, body);
      expect(await rejection(sam().accounts.list())).toMatchObject({ code: 'invalid_response' });
    },
  );
});

describe('accounts.revoke', () => {
  it('ends one account', async () => {
    answers(200, { connected_account_id: 'a/b', state: 'revoked', key_still_valid: true });
    expect(await sam().accounts.revoke(' a/b ')).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: 'DELETE', path: '/v1/principals/u_sam/accounts/a%2Fb', body: '' });
    expect(sent[0].headers['x-api-key']).toBe(KEY);
  });

  it('rejects for an account the person does not have', async () => {
    answers(404, { error: 'No such account.', error_code: 'CONNECTED_ACCOUNT_NOT_FOUND' });
    const error = await rejection(sam().accounts.revoke('someone-elses'));
    expect(error).toBeInstanceOf(ConnectedAccountNotFoundError);
    expect(error).toBeInstanceOf(CredentialBrokerError);
    expect(error).toMatchObject({ code: 'connected_account_not_found', connectedAccountId: 'someone-elses', retryable: false, message: 'No such account.' });
  });

  it.each([['{'], [{}], [{ state: 'active' }]])('rejects an answer that does not say revoked: %j', async body => {
    answers(200, body);
    expect(await rejection(sam().accounts.revoke('account-1'))).toMatchObject({ code: 'invalid_response' });
  });

  it.each(['', ' ', '..', undefined])('refuses an id it cannot send: %j', async id => {
    expect(await rejection(sam().accounts.revoke(id as string))).toBeInstanceOf(ValidationError);
    expect(sent).toHaveLength(0);
  });
});

describe('principal', () => {
  it.each([
    ['u/sam', 'u%2Fsam'],
    ['../../runs', '..%2F..%2Fruns'],
    ['...', '...'],
    ['sam smith', 'sam%20smith'],
    ['sam?x=1#y', 'sam%3Fx%3D1%23y'],
    ['50%2F', '50%252F'],
    ['zoë', 'zo%C3%AB'],
    ['  u_sam\n', 'u_sam'],
  ])('sends the user id %j as one encoded path segment', async (userId, segment) => {
    answers(201, LINK);
    await sam({}, userId).connectLink('github');
    answers(200, { accounts: [] });
    await sam({}, userId).accounts.list();
    expect(sent.map(request => request.path)).toEqual([
      `/v1/principals/${segment}/connect-links`,
      `/v1/principals/${segment}/accounts`,
    ]);
  });

  // fetch() reads "%2E%2E" as "..", so these would reach another route.
  it.each(['', ' \t\n', '.', '..', '\ud800', undefined, 7])('refuses a user id it cannot send: %j', userId => {
    expect(() => new Client({ gatewayUrl }).principal(userId as string)).toThrow(ValidationError);
  });

  it('gives typed handles and nothing that is not built', () => {
    expect(sam()).toBeInstanceOf(PrincipalProxy);
    expect(sam().accounts).toBeInstanceOf(PrincipalAccounts);
    expect('audit' in sam().accounts).toBe(false);
  });
});

describe.each(calls)('%s', (_name, ask) => {
  it('rejects with scope_required for a key without the accounts scope', async () => {
    answers(403, {
      error: 'insufficient scope: this operation requires the `accounts` scope',
      error_code: 'INSUFFICIENT_SCOPES',
      required_scope: 'accounts',
    });
    const error = await rejection(ask(sam()));
    expect(error).not.toBeInstanceOf(ConnectLinkError);
    expect(error).toMatchObject({ name: 'CredentialBrokerError', code: 'scope_required', retryable: false });
    expect(error.message).toContain('`accounts` scope');
  });

  it.each([
    [400, { error: 'bad', error_code: 'INVALID_PRINCIPAL' }, 'INVALID_PRINCIPAL', false],
    [401, { error: 'bad', error_code: 'INVALID_API_KEY' }, 'INVALID_API_KEY', false],
    [403, { error: 'bad', error_code: 'KEY_NOT_FOR_ENVIRONMENT' }, 'KEY_NOT_FOR_ENVIRONMENT', false],
    [404, { error: 'off', error_code: 'CONNECTED_ACCOUNTS_NOT_ENABLED' }, 'CONNECTED_ACCOUNTS_NOT_ENABLED', false],
    [503, { error: 'try again', error_code: 'CONNECT_LINKS_UNAVAILABLE' }, 'CONNECT_LINKS_UNAVAILABLE', true],
    [429, { error: 'slow down' }, 'http_429', true],
    // A gateway older than these routes has no such path.
    [404, '', 'CONNECTED_ACCOUNTS_NOT_ENABLED', false],
    [401, { error: 'authentication required' }, 'http_401', false],
    [502, '<html>bad gateway</html>', 'http_502', true],
    [400, [1], 'http_400', false],
  ])("keeps the API's code for a %i %j", async (status, body, code, retryable) => {
    answers(status, body);
    // Asking again is the caller's choice, whatever the client's setting for run().
    const error = await rejection(ask(sam({ maxRetries: 2, retryDelayMs: 1 })));
    expect(error).toMatchObject({ name: 'CredentialBrokerError', code, retryable });
    expect(sent).toHaveLength(1);
  });

  it('stops for the caller, and at the client timeout', async () => {
    answer = 'never';
    const controller = new AbortController();
    const reason = new Error('caller cancelled');
    const pending = rejection(ask(sam(), controller.signal));
    controller.abort(reason);
    expect(await pending).toBe(reason);
    expect(await rejection(ask(sam({ timeout: 30 })))).toMatchObject({ name: 'TimeoutError' });
  });

  it('is not pinned to the ambient deployment', async () => {
    vi.stubEnv('AGNT5_DEPLOYMENT_ID', 'dep-ambient');
    answers(200, { ...LINK, accounts: [], state: 'revoked' });
    await ask(sam());
    expect(sent[0].headers).not.toHaveProperty('x-deployment-id');
  });
});

describe('the credential broker errors', () => {
  it('keep their cause', () => {
    const cause = new Error('why');
    expect(new CredentialBrokerError('no', { code: 'x', cause })).toMatchObject({ cause, retryable: false });
    expect(new ConnectLinkError('no', { reason: 'no_oauth_app', cause })).toMatchObject({ cause });
  });
});
