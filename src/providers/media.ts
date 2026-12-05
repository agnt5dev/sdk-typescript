/**
 * File parts on the edge providers: reading their data, the checks every
 * provider runs before a request that holds them, and the bytes each
 * provider is sent.
 *
 * On Node, sdk-core does all of this (`lm::media`). The edge providers can't
 * call it, so this mirrors it by hand, and the shared fixtures in
 * `test-fixtures/lm/` keep the two in step. Checking before any provider
 * call is what keeps a file from being dropped silently by a provider that
 * can't take it.
 */

import { checkContentParts, type ContentPart, type FilePart } from '../content.js';
import {
  FileTooLargeError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
} from '../errors.js';
import type { GenerateRequest, Message } from '../lm.js';
import { acceptsMedia } from './model-caps.js';

/** Largest file part AGNT5 sends, in bytes. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** Largest total of file parts in one model call, in bytes. */
export const MAX_REQUEST_MEDIA_BYTES = 50 * 1024 * 1024;

/**
 * Which request format a provider speaks, for media purposes. Every
 * provider outside the first four takes no file parts in this release.
 */
export type MediaProvider =
  | 'openai_responses'
  | 'openai_chat'
  | 'anthropic'
  | 'google'
  | 'unsupported';

/** The groups of media types providers treat alike. */
export type MediaKind = 'image' | 'pdf' | 'audio' | 'other';

/** A file part's data once read: its bytes, or a URL to them. */
export type FileData = { bytes: Uint8Array } | { url: string };

/** A file part read and ready for a provider. */
export interface WireFile {
  /** The media type as providers expect it, normalized. */
  mediaType: string;
  kind: MediaKind;
  /** Standard base64 of the bytes. */
  base64: string;
  filename?: string;
  sizeBytes: number;
}

/**
 * Trims whitespace as Rust's `str::trim` does, which sdk-core uses. Unlike
 * JavaScript's `trim`, it keeps a byte order mark (U+FEFF), so data that
 * starts with one is refused on both paths alike.
 */
function rustTrim(value: string): string {
  return value.replace(/^[^\S\uFEFF]+|[^\S\uFEFF]+$/g, '');
}

/**
 * Lower-cases a media type, drops parameters such as `; charset=utf-8`, and
 * maps aliases some tools write to the names providers accept: Anthropic,
 * for one, refuses `image/jpg`.
 */
export function normalizeMediaType(mediaType: string): string {
  const bare = rustTrim(mediaType.split(';')[0]).toLowerCase();
  switch (bare) {
    case 'image/jpg':
    case 'image/pjpeg':
      return 'image/jpeg';
    case 'audio/mp3':
    case 'audio/mpeg3':
    case 'audio/x-mp3':
      return 'audio/mpeg';
    case 'audio/x-wav':
    case 'audio/wave':
    case 'audio/vnd.wave':
      return 'audio/wav';
    default:
      return bare;
  }
}

export function mediaKind(mediaType: string): MediaKind {
  const normalized = normalizeMediaType(mediaType);
  if (normalized === 'application/pdf') return 'pdf';
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';
  return 'other';
}

function invalidData(message: string, content?: unknown): InvalidDataContentError {
  return new InvalidDataContentError(`Invalid data content: ${message}`, { content });
}

/**
 * Media types are `type/subtype`, both IANA tokens, with optional
 * parameters after a `;`.
 */
export function checkMediaType(mediaType: unknown): void {
  if (typeof mediaType !== 'string' || mediaType === '') {
    throw invalidData('a file part has no media type');
  }
  const token = /^[A-Za-z0-9!#$&\-^_.+]+$/;
  const bare = rustTrim(mediaType.split(';')[0]);
  const slash = bare.indexOf('/');
  if (slash < 0 || !token.test(bare.slice(0, slash)) || !token.test(bare.slice(slash + 1))) {
    throw invalidData(`'${mediaType}' is not a media type such as image/png`);
  }
}

/** Standard base64 with padding, as sdk-core and the providers write it. */
export function encodeBase64(bytes: Uint8Array): string {
  // btoa over binary-string chunks: fast on every runtime, and no Buffer,
  // which workerd doesn't have. Chunks keep fromCharCode's argument list
  // under the engine's limit.
  const chunk = 0x8000;
  const pieces: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    pieces.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]));
  }
  return btoa(pieces.join(''));
}

/**
 * Decodes base64 as strictly as sdk-core does: ASCII whitespace is ignored,
 * padding is required, leftover bits must be zero, and the URL-safe
 * alphabet is accepted in place of the standard one. Returns undefined for
 * anything else.
 */
function decodeBase64(value: string): Uint8Array | undefined {
  let compact = value.replace(/[\t\n\f\r ]/g, '');
  if (/[-_]/.test(compact)) {
    if (/[+/]/.test(compact)) return undefined;
    compact = compact.replace(/-/g, '+').replace(/_/g, '/');
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) return undefined;
  // Leftover bits under the padding must be zero, or two strings would
  // decode to the same bytes; atob alone accepts them.
  const index = (char: string) =>
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(char);
  if (compact.endsWith('==') && (index(compact[compact.length - 3]) & 15) !== 0) return undefined;
  if (!compact.endsWith('==') && compact.endsWith('=') && (index(compact[compact.length - 2]) & 3) !== 0) {
    return undefined;
  }
  const binary = atob(compact);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Reads string data as the AI SDK does: an `http(s)` URL, a base64 `data:`
 * URL, or plain base64. Returns the media type a data URL names, if any.
 */
function readStringData(value: string): { data: FileData; dataUrlType?: string } {
  const fail = (message: string) => invalidData(message, value);
  const trimmed = rustTrim(value);
  const prefix = trimmed.slice(0, 8).toLowerCase();
  if (prefix.startsWith('http://') || prefix.startsWith('https://')) {
    return { data: { url: trimmed } };
  }
  if (trimmed.slice(0, 5).toLowerCase() === 'data:') {
    const rest = trimmed.slice(5);
    const comma = rest.indexOf(',');
    if (comma < 0) throw fail('a data URL has no comma before its data');
    const header = rest.slice(0, comma);
    if (!header.endsWith(';base64')) throw fail('only base64 data URLs are supported');
    const bytes = decodeBase64(rest.slice(comma + 1));
    if (!bytes) throw fail('file data is not valid base64');
    const mediaType = header.slice(0, -';base64'.length);
    return { data: { bytes }, ...(mediaType ? { dataUrlType: mediaType } : {}) };
  }
  const bytes = decodeBase64(trimmed);
  if (!bytes) throw fail('file data is not valid base64');
  return { data: { bytes } };
}

/** A file part's data and media type once read. */
export interface ReadFile {
  data: FileData;
  /** The declared media type, or a data URL's when none was declared. */
  mediaType: string;
}

/**
 * The last read of each part, so the durable digest, the checks and the
 * request don't decode a large file more than once. Reused only while the
 * part still holds the same data and media type.
 */
const lastRead = new WeakMap<object, { data: unknown; mediaType: unknown; read: ReadFile }>();

/**
 * Reads a file part's data and media type. A data URL's media type fills an
 * empty `mediaType`, and one that names a different type is refused rather
 * than guessed at, as sdk-core's `FilePart::from_string` does. Throws
 * `InvalidDataContentError` for data or fields it can't read.
 */
export function readFilePart(part: FilePart): ReadFile {
  const cached = lastRead.get(part);
  if (cached && cached.data === part.data && cached.mediaType === part.mediaType) return cached.read;
  const read = readUncached(part);
  lastRead.set(part, { data: part.data, mediaType: part.mediaType, read });
  return read;
}

function readUncached(part: FilePart): ReadFile {
  const raw: unknown = part.mediaType;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    throw invalidData(`a file part's mediaType must be a string, not a ${typeof raw}`, part);
  }
  const filename: unknown = part.filename;
  if (filename !== undefined && typeof filename !== 'string') {
    throw invalidData(`a file part's filename must be a string, not a ${typeof filename}`, part);
  }
  const declared = typeof raw === 'string' ? raw : '';
  const { data } = part;
  if (data instanceof Uint8Array) return { data: { bytes: data }, mediaType: declared };
  if (data instanceof ArrayBuffer) return { data: { bytes: new Uint8Array(data) }, mediaType: declared };
  if (typeof URL !== 'undefined' && data instanceof URL) return { data: { url: data.href }, mediaType: declared };
  if (typeof data !== 'string') {
    throw invalidData('file data must be bytes, a base64 string, a data URL or an http(s) URL', data);
  }
  const read = readStringData(data);
  const fromUrl = read.dataUrlType;
  if (fromUrl !== undefined && rustTrim(declared) === '') return { data: read.data, mediaType: fromUrl };
  if (fromUrl !== undefined && normalizeMediaType(fromUrl) !== normalizeMediaType(declared)) {
    throw invalidData(`the data URL says '${fromUrl}' but the part says '${declared}'`, data);
  }
  return { data: read.data, mediaType: declared };
}

/** The filename OpenAI requires on a file part when the caller gave none. */
export function defaultFilename(file: WireFile): string {
  return file.filename ?? (file.kind === 'pdf' ? 'file.pdf' : 'file');
}

/** A `data:` URL for the file's bytes. */
export function dataUrl(file: WireFile): string {
  return `data:${file.mediaType};base64,${file.base64}`;
}

/**
 * The file parts of one checked request, read once. The payload builders
 * look parts up here instead of decoding a large file a second time.
 */
export type CheckedFiles = Map<FilePart, WireFile>;

function partsOf(message: Message): ContentPart[] | undefined {
  if (!Array.isArray(message.content)) return undefined;
  checkContentParts(message.content);
  return message.content;
}

/**
 * Checks a request's file parts before any provider call, mirroring
 * sdk-core's `validate_media`, and returns them read. A request whose
 * messages hold only strings passes untouched, so text-only calls send
 * exactly what they sent before. `providerName` names the provider in errors.
 */
export function checkMedia(
  request: GenerateRequest,
  provider: MediaProvider,
  providerName: string,
): CheckedFiles {
  const files: CheckedFiles = new Map();
  const messages = request.messages ?? [];
  if (messages.every(message => typeof message.content === 'string')) return files;

  // Every part's data is read first, as the native binding does when it
  // converts the request, so undecodable data fails before the rules run.
  const read = new Map<FilePart, ReadFile>();
  for (const message of messages) {
    for (const part of partsOf(message) ?? []) {
      if (part.type === 'file') read.set(part, readFilePart(part));
    }
  }

  const unsupported = (functionality: string, model?: string) =>
    new UnsupportedFunctionalityError({ functionality, provider: providerName, ...(model ? { model } : {}) });

  let total = 0;
  for (const message of messages) {
    const parts = partsOf(message);
    if (!parts || !parts.some(part => part.type === 'file')) continue;
    if (message.role === 'system') throw unsupported('file parts in system messages');
    if (message.toolCallId) throw unsupported('file parts in tool results');
    if (message.role === 'assistant') throw unsupported('file parts in assistant messages');

    for (const part of parts) {
      if (part.type !== 'file') continue;
      const { data, mediaType } = read.get(part)!;
      checkMediaType(mediaType);
      if ('url' in data) throw unsupported('file parts with URL data');
      const size = data.bytes.byteLength;
      // An empty file is a mistake upstream, not something to send a provider.
      if (size === 0) throw invalidData('a file part has no data', part.data);
      if (size > MAX_FILE_BYTES) {
        throw new FileTooLargeError({ limit: 'per-file', limitBytes: MAX_FILE_BYTES, sizeBytes: size });
      }
      total += size;
      if (total > MAX_REQUEST_MEDIA_BYTES) {
        throw new FileTooLargeError({
          limit: 'per-call',
          limitBytes: MAX_REQUEST_MEDIA_BYTES,
          sizeBytes: total,
        });
      }

      const wireType = normalizeMediaType(mediaType);
      const functionality = `${wireType} input`;
      if (provider === 'unsupported') throw unsupported(functionality);
      // Unknown lets the provider decide, so a model id or media type we
      // haven't listed yet isn't blocked on an SDK release.
      if (acceptsMedia(provider, request.model, mediaType) === 'no') {
        throw unsupported(functionality, request.model);
      }
      files.set(part, {
        mediaType: wireType,
        kind: mediaKind(wireType),
        base64: encodeBase64(data.bytes),
        sizeBytes: size,
        ...(part.filename !== undefined ? { filename: part.filename } : {}),
      });
    }
  }
  return files;
}
