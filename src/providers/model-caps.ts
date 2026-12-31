import { isOpenAIReasoningModel } from './openai-models.js';
import { mediaKind, normalizeMediaType, type MediaKind, type MediaProvider } from './media.js';

/**
 * What a model accepts, decided from its id. Mirrors `lm::model_caps` in
 * sdk-core, for the paths that don't go through it (edge provider, Agent
 * defaults).
 */

const CLAUDE_FAMILIES = new Set(['opus', 'sonnet', 'haiku', 'instant']);

/** Strip `provider/`, Bedrock region/vendor prefixes, `@version` and `-v1:0`. */
function bareModel(model: string): string {
  let name = model.trim().toLowerCase();
  name = name.slice(name.lastIndexOf('/') + 1);
  const vendor = name.indexOf('anthropic.');
  if (vendor >= 0) name = name.slice(vendor + 'anthropic.'.length);
  name = name.split('@')[0];
  return name.replace(/-v\d+:\d+$/, '');
}

/**
 * Claude models that reject `temperature` and `top_p` with a 400: everything
 * after Opus 4.6 / Sonnet 4.6 / Haiku 4.5 (the cutoff is per family),
 * including Fable. New or
 * unrecognised Claude models count as rejecting, since dropping a sampling
 * parameter degrades quietly while sending one fails the call (AGNT5-1403).
 */
export function claudeRejectsSamplingParams(model: string): boolean {
  return claudeIsNewerThan(model, family => (family === 'haiku' ? 5 : 6));
}

/**
 * Claude models that take `output_config.effort`: Opus from 4.5, Sonnet from
 * 4.6, Haiku from 5, and every later family. Older ones fail the call.
 */
export function claudeAcceptsEffort(model: string): boolean {
  return claudeIsNewerThan(model, family => (family === 'opus' ? 4 : 5));
}

/**
 * Whether a Claude model is newer than its family's cutoff, a minor version
 * of Claude 4. A new or unrecognised Claude model counts as newer; any other
 * model doesn't. Version-first ids (claude-3-5-haiku) are all 3.x or older.
 */
function claudeIsNewerThan(model: string, lastMinor: (family: string | undefined) => number): boolean {
  const name = bareModel(model);
  if (!name.startsWith('claude-')) return false;

  const version: number[] = [];
  let family: string | undefined;
  for (const token of name.slice('claude-'.length).split(/[-.]/)) {
    if (/^\d{1,2}$/.test(token)) {
      version.push(Number(token));
      continue;
    }
    if (version.length === 0 && !CLAUDE_FAMILIES.has(token)) return true;
    if (version.length > 0) break;
    family = token;
  }

  if (version.length === 0) return true;
  const minor = version[1] ?? 0;
  return version[0] > 4 || (version[0] === 4 && minor > lastMinor(family));
}

/** Default output budget for a Claude model; thinking counts toward it. */
export function claudeDefaultMaxTokens(model: string): number {
  return claudeRejectsSamplingParams(model) ? 16_384 : 4_096;
}

/** Whether `model` rejects `temperature`/`top_p` (OpenAI reasoning models, new Claude). */
export function rejectsSamplingParams(model: string): boolean {
  return isOpenAIReasoningModel(bareModel(model)) || claudeRejectsSamplingParams(model);
}

/** Whether a model accepts a file of a media type in a user message. */
export type MediaSupport = 'yes' | 'no' | 'unknown';

/** The media types every provider that takes files documents. */
const DOCUMENTED_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'audio/wav',
  'audio/mpeg',
]);

/**
 * What a model accepts as file input, by provider and model family. Mirrors
 * `accepts_media` in sdk-core's `lm::model_caps`, for the edge providers;
 * `test-fixtures/lm/media_caps.json` keeps the two in step. `unknown` lets
 * the call through and the provider decides, so a model or media type the
 * rules don't list isn't blocked on an SDK release.
 */
export function acceptsMedia(
  provider: MediaProvider,
  model: string,
  mediaType: string,
): MediaSupport {
  const normalized = normalizeMediaType(mediaType);
  const kind = mediaKind(normalized);
  const name = bareModel(model);
  let support: MediaSupport;
  switch (provider) {
    case 'unsupported': support = 'no'; break;
    case 'anthropic': support = claudeAcceptsMedia(name, kind); break;
    case 'google': support = name.startsWith('gemini-') ? 'yes' : 'unknown'; break;
    default: support = openAIAcceptsMedia(provider, name, kind, normalized);
  }
  // The rules only vouch for the media types providers document. Any other
  // type on a model that takes files goes to the provider, which decides.
  return support === 'yes' && !DOCUMENTED_MEDIA_TYPES.has(normalized) ? 'unknown' : support;
}

function claudeAcceptsMedia(name: string, kind: MediaKind): MediaSupport {
  // Claude takes no audio, whatever the model.
  if (kind === 'audio') return 'no';
  if (!name.startsWith('claude-')) return 'unknown';
  if (name.startsWith('claude-2') || name.startsWith('claude-instant')) return 'no';
  const version = claudeVersion(name);
  if (!version) return 'unknown';
  // Documents beyond images arrived with Claude 3.5.
  const needs: [number, number] = kind === 'pdf' || kind === 'other' ? [3, 5] : [3, 0];
  const atLeast = version[0] > needs[0] || (version[0] === needs[0] && version[1] >= needs[1]);
  return atLeast ? 'yes' : 'no';
}

/**
 * The (major, minor) version in a Claude id: claude-3-5-sonnet-20241022 is
 * 3.5, claude-3-opus-20240229 is 3.0, claude-sonnet-4-6 is 4.6.
 */
function claudeVersion(name: string): [number, number] | undefined {
  const numbers: number[] = [];
  for (const token of name.slice('claude-'.length).split('-')) {
    if (/^\d{1,2}$/.test(token)) {
      numbers.push(Number(token));
      if (numbers.length === 2) break;
    } else if (numbers.length > 0) {
      break;
    }
  }
  if (numbers.length === 0) return undefined;
  return [numbers[0], numbers[1] ?? 0];
}

function openAIAcceptsMedia(
  provider: MediaProvider,
  name: string,
  kind: MediaKind,
  mediaType: string,
): MediaSupport {
  if (kind === 'audio') {
    // Chat's input_audio part names its format, and takes only these two.
    if (mediaType !== 'audio/wav' && mediaType !== 'audio/mpeg') return 'no';
    // Audio input goes only to the audio models, on Chat Completions.
    if (provider === 'openai_chat' && name.includes('-audio')) return 'yes';
    if (name.startsWith('gpt-') || /^o\d+(-|$)/.test(name)) return 'no';
    return provider === 'openai_responses' ? 'no' : 'unknown';
  }
  const textOnly = name.startsWith('gpt-3.5')
    || name === 'gpt-4'
    || name.startsWith('gpt-4-0')
    || name.startsWith('o1-mini')
    || name.startsWith('o3-mini')
    || name.includes('-audio');
  if (textOnly) return 'no';
  const vision = name.startsWith('gpt-4o')
    || name.startsWith('gpt-4.1')
    || name.startsWith('gpt-4-turbo')
    || isNumberedGptFiveOrLater(name)
    || name === 'o1'
    || name.startsWith('o1-2')
    || name.startsWith('o3')
    || name.startsWith('o4');
  return vision ? 'yes' : 'unknown';
}

/** gpt-5 and every later numbered gpt, as sdk-core's reasoning-model rule reads them. */
function isNumberedGptFiveOrLater(name: string): boolean {
  const match = /^gpt-(\d+)/.exec(name);
  return match !== null && Number(match[1]) >= 5;
}
