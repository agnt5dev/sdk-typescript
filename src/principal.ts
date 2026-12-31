/**
 * One of your users, from your backend (preview).
 *
 * `client.principal(userId)` names one of your own users. `connectLink` makes
 * a link where that person connects their account at a provider, such as
 * GitHub, and `accounts` lists and revokes the accounts they connected.
 */

import type { Client } from './client.js';
import { ConnectedAccountNotFoundError, ConnectLinkError, CredentialBrokerError, ValidationError } from './errors.js';

/** A one-time link where one person connects their account. */
export interface ConnectLink {
  /**
   * Where to send the person. Treat it as a secret: give it to them alone, and
   * don't log it. `console.log` of the link hides it; `JSON.stringify` doesn't.
   */
  readonly url: string;
  /** When the link stops working. */
  readonly expiresAt: Date;
}

/** An account a person connected. It never holds a token or a key. */
export interface ConnectedAccountInfo {
  /** The connected account's id. Connecting again keeps it. */
  readonly connectedAccountId: string;
  /** The provider, such as `'github'`. */
  readonly provider: string;
  /** Whether agents can use it. A newer runtime can answer other states. */
  readonly state: 'pending' | 'active' | 'needs_reconnect' | 'revoked' | (string & {});
  /** The scopes the person granted; empty for a pasted key. */
  readonly scopes: readonly string[];
  /**
   * What the account is known by at the provider, such as a GitHub login.
   * Missing when the provider didn't say, as for some pasted keys.
   */
  readonly providerAccountId?: string;
  /** When the person last connected it. */
  readonly connectedAt: Date;
  /**
   * Why it can't be used now, or missing: `'access_removed'`, `'access_lost'`
   * or `'permission_missing'`, which connecting again fixes; `'setup_broken'`,
   * when your OAuth app has to be fixed in Studio first; or `'revoked'`. An
   * `'active'` account can have one: with `'permission_missing'` it still works
   * for agents that need less. A newer runtime can answer other reasons.
   */
  readonly reason?: string;
  /** When that began. Missing with no `reason`. */
  readonly reasonSince?: Date;
  /** The scopes your agents need and the person hasn't granted, for `'permission_missing'`. */
  readonly missingScopes: readonly string[];
}

/** One of your users. Get it from {@link Client.principal} (preview). */
export class PrincipalProxy {
  /** The accounts the person connected. */
  readonly accounts: PrincipalAccounts;
  private readonly path: string;

  /** @internal */
  constructor(private readonly client: Client, userId: string) {
    this.path = `/v1/principals/${pathSegment(userId, 'userId')}`;
    this.accounts = new PrincipalAccounts(client, this.path);
  }

  /**
   * Make a link where the person connects their account at `provider`.
   *
   * The page behind it asks for their consent or for a key, whichever the
   * provider uses. Each call makes a new link, so calling again after a
   * failure is safe. Needs an API key with the `accounts` scope.
   *
   * `returnTo` is where the page sends the person afterwards: an `https`
   * address on one of the environment's allowed redirect hosts. Without it
   * they end on a page that says the account is connected.
   *
   * Rejects with {@link ConnectLinkError} when the link can't be made, and
   * with {@link CredentialBrokerError} for any other refusal.
   *
   * @example
   * ```typescript
   * const link = await client.principal('u_sam')
   *   .connectLink('github', { returnTo: 'https://app.example.com/settings' });
   * response.redirect(link.url);
   * ```
   */
  async connectLink(
    provider: string,
    options: { returnTo?: string; signal?: AbortSignal } = {},
  ): Promise<ConnectLink> {
    const body = { provider, return_to: options.returnTo };
    return request(this.client, 'POST', `${this.path}/connect-links`, 'the connect link', parseConnectLink, options.signal, body);
  }
}

/** The accounts a person connected (preview). */
export class PrincipalAccounts {
  /** @internal */
  constructor(private readonly client: Client, private readonly path: string) {}

  /**
   * The person's connected accounts, with no token or key.
   *
   * The accounts in use come first, then revoked ones, newest first, at most
   * 100 in all. A person has one account in use for each provider, so only old
   * revoked ones can be left out.
   *
   * Rejects with {@link CredentialBrokerError} when the gateway refuses, with
   * the reason as its `code`: `'scope_required'` for an API key without the
   * `accounts` scope.
   */
  async list(options: { signal?: AbortSignal } = {}): Promise<ConnectedAccountInfo[]> {
    return request(this.client, 'GET', `${this.path}/accounts`, 'the list of connected accounts', parseAccounts, options.signal);
  }

  /**
   * Disconnect one of the person's accounts, by its id from `list`.
   *
   * AGNT5 stops using the account within 30 seconds, in runs under way too,
   * deletes its copy of the token and asks the provider to revoke it. A key
   * the person pasted keeps working at its provider until they delete it
   * there. Revoking a revoked account changes nothing, and connecting again
   * makes a new account with a new id.
   *
   * Rejects with {@link ConnectedAccountNotFoundError} when the person has no
   * connected account with this id, and with {@link CredentialBrokerError}
   * for any other refusal, as `list` does.
   */
  async revoke(connectedAccountId: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    const account = pathSegment(connectedAccountId, 'connectedAccountId');
    return request(this.client, 'DELETE', `${this.path}/accounts/${account}`, 'revoking the connected account', checkRevoked, options.signal, undefined, connectedAccountId.trim());
  }
}

function pathSegment(id: string, name: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!trimmed) {
    throw new ValidationError(`${name} must be a string that is not empty`, name, id);
  }
  // fetch() resolves "." and ".." in a path even when they are encoded, so
  // these two would reach another route.
  if (trimmed === '.' || trimmed === '..') {
    throw new ValidationError(`${name} can't be ${JSON.stringify(trimmed)}`, name, id);
  }
  try {
    return encodeURIComponent(trimmed);
  } catch {
    throw new ValidationError(`${name} must be valid Unicode text`, name, id);
  }
}

async function request<T>(
  client: Client,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  what: string,
  parse: (body: any) => T,
  signal: AbortSignal | undefined,
  body?: Record<string, unknown>,
  accountId?: string,
): Promise<T> {
  return client['withRequestSignal'](client['timeout'], signal, async requestSignal => {
    const response = await fetch(`${client['gatewayUrl']}${path}`, {
      method,
      // A person's accounts belong to the key's environment, not to the
      // deployment this code runs in.
      headers: client['buildHeaders'](undefined, undefined, { includeAmbientDeploymentId: false }),
      body: body && JSON.stringify(body),
      signal: requestSignal,
    });
    const text = await response.text();
    let answer: unknown;
    try {
      answer = JSON.parse(text);
      if (response.ok) return parse(answer);
    } catch {
      // The parser's error quotes the answer, and with it the link, so it
      // isn't kept as the cause.
    }
    if (response.ok) {
      throw new CredentialBrokerError(`The gateway's answer to ${what} can't be read`, { code: 'invalid_response' });
    }
    throw refusal(response.status, answer, what, accountId);
  });
}

function refusal(status: number, answer: unknown, what: string, accountId = ''): CredentialBrokerError {
  const body = (answer ?? {}) as Record<string, unknown>;
  let said = typeof body.error === 'string' ? body.error : '';
  let code = typeof body.error_code === 'string' ? body.error_code : '';
  if (code === 'CONNECT_LINK_REFUSED') {
    return new ConnectLinkError(said || 'The gateway refused to make the connect link', {
      reason: typeof body.reason === 'string' ? body.reason : '',
    });
  }
  if (code === 'CONNECTED_ACCOUNT_NOT_FOUND') {
    return new ConnectedAccountNotFoundError(said || 'This person has no connected account with that id', {
      connectedAccountId: accountId,
    });
  }
  if (code === 'INSUFFICIENT_SCOPES') {
    return new CredentialBrokerError(
      "This API key can't make connect links, or list or revoke connected accounts. Use a key with the `accounts` scope.",
      { code: 'scope_required' },
    );
  }
  if (!code) {
    // The gateway names every refusal of these routes, so a bare 404 is from
    // one older than they are.
    code = status === 404 ? 'CONNECTED_ACCOUNTS_NOT_ENABLED' : `http_${status}`;
    if (status === 404) said ||= "it doesn't serve connected accounts";
  }
  return new CredentialBrokerError(`The gateway refused ${what} with HTTP ${status}${said ? `: ${said}` : ''}`, {
    code,
    retryable: status >= 500 || status === 429,
  });
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new TypeError('expected text');
  return value;
}

function date(value: unknown): Date {
  const parsed = new Date(text(value));
  if (Number.isNaN(parsed.getTime())) throw new TypeError('expected a time');
  return parsed;
}

function parseConnectLink(body: any): ConnectLink {
  const link: ConnectLink = { url: text(body.url), expiresAt: date(body.expires_at) };
  // Whoever opens the link connects their account as this person, so printing
  // it, as console.log does, hides the URL.
  Object.defineProperty(link, Symbol.for('nodejs.util.inspect.custom'), {
    value: () => ({ url: '<redacted>', expiresAt: link.expiresAt }),
  });
  return link;
}

function checkRevoked(body: any): void {
  if (body.state !== 'revoked') throw new TypeError("the account isn't revoked");
}

function parseAccounts(body: any): ConnectedAccountInfo[] {
  return (body.accounts as any[]).map(account => ({
    connectedAccountId: text(account.connected_account_id),
    provider: text(account.provider),
    state: text(account.state),
    scopes: account.scopes ?? [],
    providerAccountId: account.provider_account_id || undefined,
    connectedAt: date(account.connected_at),
    reason: account.reason || undefined,
    reasonSince: account.reason_since ? date(account.reason_since) : undefined,
    missingScopes: account.missing_scopes ?? [],
  }));
}
