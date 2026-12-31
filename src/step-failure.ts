import { knownErrorClass } from './recorded-failure.js';

/** What a step failed with, for a resumed run. */
export type SavedFailure =
  | { type: string; message: string; name?: string; fields?: Record<string, Simple> }
  | { type: string; value?: Simple | null }
  // The error can't be made again as it was, so nothing else is kept of it.
  | { type: string; lost: true };

type Simple = string | number | boolean;

const MAX_MESSAGE_BYTES = 4096;
const MAX_FIELD_BYTES = 1024;
const SECRET = /token|secret|password|authorization|cookie|credential|signature|apikey/i;
// The words of a name: "APIKey" is "API" and "Key", and "monkey" is one word.
const WORDS = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g;

/**
 * Whether a text can be saved as it is: it is short enough and shows no secret.
 * With half of a surrogate pair in it, the runtime couldn't read the checkpoint.
 */
const isPlainText = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && !/\p{Surrogate}/u.test(value) && new TextEncoder().encode(value).length <= limit && redactText(value) === value;

const isSimple = (value: unknown): value is Simple =>
  typeof value === 'boolean' || Number.isFinite(value) || isPlainText(value, MAX_FIELD_BYTES);

const namesSecret = (name: string) =>
  SECRET.test(name) || (name.match(WORDS) ?? []).some(word => /^(key|sig)$/i.test(word));

// A name starts where no other one is running, so a long word is read only once.
const HEADER = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)["']?:[ \t]*/g;
const HEADER_NAME = /^(proxy-)?authorization$|^(set-)?cookie$/i;
// All that is between the quotes or brackets, and the rest of the line without them.
const HEADER_VALUE = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|\[[^\]]*\]?|[^ \t\r\n][^\r\n]*/y;
const QUERY = /[?&;#]([^ \t\r\n=&?;#]+)=/g;
const QUERY_VALUE = /[^ \t\r\n&;#"<>]+/y;
const ENCLOSED: Record<string, string> = { '"': '"', "'": "'", '[': ']' };
const URL_USER_INFO = /:\/\/[^ \t\r\n/?#"]*@/g;
const AUTH_SCHEME = /(bearer|basic)([ \t\r\n]+)([a-z0-9._~+/=-]+)/gi;
// An ordinary word can follow the scheme, as in "missing bearer token".
const CREDENTIAL = /[0-9_~+/=]|[a-z][A-Z]|.{20}/;

/**
 * Hides the secrets that error texts commonly show: the user info in a URL, a
 * query parameter or a header whose name suggests a secret, and the token after
 * "Bearer" or "Basic". It doesn't know every secret. The rules are the same in
 * every AGNT5 SDK.
 */
export function redactText(text: string): string {
  const shown = redactNamed(text, HEADER, HEADER_VALUE, headerNamesSecret)
    .replace(AUTH_SCHEME, (all, scheme, space, token) => CREDENTIAL.test(token) ? `${scheme}${space}REDACTED` : all)
    .replace(URL_USER_INFO, '://REDACTED@');
  return redactNamed(shown, QUERY, QUERY_VALUE, name => namesSecret(decoded(name)));
}

/** A hyphen tells a header from a word before a colon, as in "invalid api key: check the settings". */
const headerNamesSecret = (name: string) => HEADER_NAME.test(name) || (name.includes('-') && namesSecret(name));

/**
 * Redacts the value after each name that is secret. What follows another name is
 * searched too, as in "request failed: X-Api-Key: ...".
 */
function redactNamed(text: string, start: RegExp, value: RegExp, secret: (name: string) => boolean): string {
  let shown = '';
  let at = 0;
  start.lastIndex = 0;
  for (let name = start.exec(text); name; name = start.exec(text)) {
    shown += text.slice(at, start.lastIndex);
    at = value.lastIndex = start.lastIndex;
    const found = secret(name[1]) ? value.exec(text) : null;
    if (!found) continue;
    shown += redactedValue(found[0]);
    at = start.lastIndex = value.lastIndex;
  }
  return shown + text.slice(at);
}

/** Keeps the quotes or brackets around the value. */
function redactedValue(value: string): string {
  const end = ENCLOSED[value[0]];
  if (!end) return 'REDACTED';
  const closed = value.length > 1 && value.endsWith(end);
  const inner = value.slice(1, closed ? -1 : undefined);
  return inner ? `${value[0]}REDACTED${closed ? end : ''}` : value;
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Saves an error only when a resumed run can throw it again just as it was.
 *
 * JavaScript can't find a class by its name, and an error can carry a whole
 * request with its headers, which must not get into the run's record. An error
 * that comes back without its class or one of its fields could send the
 * workflow down a branch it didn't take before, so such an error counts as lost.
 * So does one whose text shows a secret or is too long.
 */
export function saveFailure(error: unknown): SavedFailure {
  try {
    return error instanceof Error ? saveError(error) : saveValue(error);
  } catch {
    // Reading the error failed, for example in a getter of its own.
    return { type: 'Error', lost: true };
  }
}

function saveValue(value: unknown): SavedFailure {
  const type = typeof value;
  if (value === undefined) return { type };
  return value === null || isPlainText(value, MAX_MESSAGE_BYTES) || isSimple(value) ? { type, value: value as Simple | null } : { type, lost: true };
}

function saveError(error: Error): SavedFailure {
  const type = String(error.constructor?.name ?? 'Error');
  const lost = { type, lost: true } as const;
  if (type === 'AggregateError' || Object.getPrototypeOf(error) !== knownErrorClass(type)?.prototype) return lost;
  const fields: Record<string, Simple> = {};
  for (const key of Reflect.ownKeys(error)) {
    if (key === 'message' || key === 'stack' || key === 'name') continue;
    const field = Object.getOwnPropertyDescriptor(error, key)!;
    if ('value' in field && field.value === undefined) continue;
    if (typeof key !== 'string' || !field.enumerable || !isSimple(field.value) || key.startsWith('_') || namesSecret(key)) return lost;
    fields[key] = field.value;
  }
  if (!isPlainText(error.name, MAX_FIELD_BYTES) || !isPlainText(error.message, MAX_MESSAGE_BYTES)) return lost;
  return { type, message: error.message, name: error.name, fields };
}

/** An earlier version can have saved a step's result here, under a name that looks like this one's. */
export const isFailure = (saved: unknown): saved is SavedFailure =>
  typeof saved === 'object' && saved !== null && typeof (saved as SavedFailure).type === 'string';

/** The error that was saved, or undefined when it is lost. In a box, because work can throw any value. */
export function restoreFailure(saved: SavedFailure): { error: unknown } | undefined {
  if (!isFailure(saved) || 'lost' in saved) return undefined;
  if (!('message' in saved)) return { error: saved.value };
  const { type, message, name, fields } = saved;
  const known = knownErrorClass(type);
  // Saved by a newer version, which knew more classes.
  if (!known) return undefined;
  // A DOMException keeps its message and name where only its constructor sets them.
  const error = type === 'DOMException' ? new DOMException(message, name)
    : Object.setPrototypeOf(new Error(message), known.prototype) as Error;
  const set = (key: string, value: unknown, enumerable: boolean) =>
    Object.defineProperty(error, key, { value, enumerable, configurable: true, writable: true });
  if (error.name !== name) set('name', name, false);
  for (const [key, value] of Object.entries(fields ?? {})) set(key, value, true);
  return { error };
}
