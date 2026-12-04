/**
 * Message content: a string, or an ordered list of text and file parts.
 *
 * The shapes are the Vercel AI SDK's, so content written for its
 * `generateText` works here unchanged. This module is edge-safe: it reads no
 * Node builtins, so the edge providers share it with the native path.
 */

import { InvalidDataContentError } from './errors.js';

/** A run of text in a message. */
export interface TextPart {
  type: 'text';
  text: string;
}

/**
 * A file in a message, such as an image, a PDF or audio.
 *
 * Plain object literal, no constructor. `Buffer` is accepted where Node
 * provides it, as a `Uint8Array`.
 */
export interface FilePart {
  type: 'file';
  /** Bytes, a base64 string, a base64 data URL, or an http(s) URL. */
  data: Uint8Array | ArrayBuffer | string | URL;
  /** IANA media type, such as 'image/png'. */
  mediaType: string;
  filename?: string;
}

/** One item of a message's content. */
export type ContentPart = TextPart | FilePart;

/**
 * What a message holds: a string, or an ordered list of parts. A list holds
 * only part objects; wrap text as `{ type: 'text', text }`.
 */
export type Content = string | ContentPart[];

/**
 * The text of some content: the string itself, or its text parts joined by
 * newlines, as sdk-core's `Message::text` reads it. Files are left out.
 *
 * @internal
 */
export function contentText(content: Content | undefined | null): string {
  if (content === undefined || content === null) return '';
  if (typeof content === 'string') return content;
  return content
    .filter((part): part is TextPart => part.type === 'text')
    .map(part => part.text)
    .join('\n');
}

/**
 * Checks that a content list holds only text and file part objects, so a
 * bare string or a misspelled type fails with a clear error before any
 * provider call instead of a provider's 400.
 *
 * @internal
 */
export function checkContentParts(parts: readonly unknown[]): asserts parts is ContentPart[] {
  parts.forEach((part, index) => {
    if (!part || typeof part !== 'object') {
      throw new InvalidDataContentError(
        `Invalid data content: content item ${index} is a ${typeof part}, not a part; ` +
          "wrap text as { type: 'text', text }",
        { content: part },
      );
    }
    const type = (part as { type?: unknown }).type;
    if (type === 'text') {
      if (typeof (part as { text?: unknown }).text !== 'string') {
        throw new InvalidDataContentError(
          `Invalid data content: text part ${index} has no text string`,
          { content: part },
        );
      }
      return;
    }
    if (type !== 'file') {
      throw new InvalidDataContentError(
        `Invalid data content: '${String(type)}' is not a content part type; use 'text' or 'file'`,
        { content: part },
      );
    }
  });
}
