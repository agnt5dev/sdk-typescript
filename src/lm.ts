/**
 * Language Model (LLM) integration for AGNT5 TypeScript SDK
 *
 * Provides unified interface to multiple LLM providers:
 * - OpenAI (GPT-4, o1, o3)
 * - Anthropic (Claude)
 * - Azure OpenAI
 * - Baseten
 * - AWS Bedrock
 * - Groq
 * - OpenRouter
 * - DeepSeek
 * - Fireworks AI
 * - Google (Gemini)
 * - Lepton
 * - Mistral
 * - Moonshot AI (Kimi)
 * - Ollama (local LLM)
 * - Together AI
 * - xAI (Grok)
 * - HuggingFace
 * - OpenAI Chat (custom OpenAI-compatible APIs)
 */

import {
  ActivationError,
  ActivationErrorCode,
  ConfigurationError,
  FileTooLargeError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
} from './errors.js';
import { checkContentParts, contentText, type Content, type ContentPart, type FilePart } from './content.js';
import { normalizeMediaType, readFilePart } from './providers/media.js';
import { createHash, randomUUID } from 'node:crypto';
import { abortable, combineSignals, throwIfAborted } from './cancellation.js';
import type { Context, JSONSchema, RecoveryPolicy } from './types.js';
import { getCurrentContext } from './async-context.js';
import { getCurrentSpanInfo } from './tracing.js';
import {
  ActivationKind,
  ActivationRecoveryPolicy,
  activationDecisionError,
  activationRequestFromContext,
  recordedState,
  runWithActivation,
  sha256,
  stateEvidence,
} from './activation.js';
import type {
  ActivationClient,
  ActivationDecision,
  ActivationEvidence,
  BeginActivationRequest,
} from './activation.js';
import { failureRecord, recordedFailure } from './recorded-failure.js';
import { MAX_STATE_CHANGES_BYTES } from './step-state.js';
import type { StepStateRun } from './step-state.js';
import { tryLoadNativeBindings } from '#native-loader';
import {
  createEdgeLanguageModel,
  type EdgeProviderConfig,
  type EdgeProviderName,
} from './providers/edge.js';
import { resolvePromptFromManifest } from './prompt-manifest.js';
import type { LLMRuntimeOptions } from './runtime-context.js';

// ============================================================================
// Types
// ============================================================================

export type MessageRole = 'system' | 'user' | 'assistant';

export interface Message {
  role: MessageRole;
  /**
   * A string, or an ordered list of text and file parts. File parts go in
   * user messages; a system message holds text only.
   */
  content: Content;
  /** Tool calls made by an assistant turn. Preserve providerData unchanged. */
  toolCalls?: ToolCall[];
  /** ID of the assistant tool call answered by this user-role tool result. */
  toolCallId?: string;
  /** Tool name, retained for edge providers that require it on the result. */
  name?: string;
}

export interface ToolDefinition {
  name: string;
  description?: string;
  parameters?: string; // JSON string
  strict?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // JSON string
  /** Opaque provider state; preserve unchanged when replaying a tool call. */
  providerData?: unknown;
}

export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  /** Web search billing units observed in the provider response. */
  webSearchRequests?: number;
  cacheCreationTokens?: number;
}

/** One source a provider tied to an answer, such as a page a built-in web search used. */
export interface Citation {
  url: string;
  title?: string;
  /** The passage the provider quoted from the source, when it sends one. */
  citedText?: string;
}

export interface GenerateResponse {
  id: string;
  model: string;
  created?: number;
  text: string;
  usage?: TokenUsage;
  finishReason?: string;
  toolCalls?: ToolCall[];
  structuredOutput?: unknown;
  raw?: string; // JSON string
  /**
   * Sources the provider cited. Responses from `LM` always carry a list,
   * empty when nothing was cited; the field is optional so models you
   * implement yourself don't have to set it.
   */
  citations?: Citation[];
}

export interface StreamChunk {
  chunkType: 'delta' | 'completed';
  content?: string;
  response?: GenerateResponse;
}

/** gpt-6 takes none/low/medium/high and rejects minimal; gpt-5 takes minimal. */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';
export type Modality = 'text' | 'audio' | 'image';
export type BuiltInTool = 'web_search' | 'code_interpreter' | 'file_search' | 'web_fetch';

export interface PromptCache {
  enabled?: boolean;
  /** Provider TTL hint. Anthropic maps this to its ephemeral cache TTL. */
  ttl?: string;
  /** Provider routing key hint. OpenAI Responses maps this to prompt_cache_key. */
  key?: string;
  /** Provider retention hint. OpenAI Responses maps this to prompt_cache_retention. */
  retention?: string;
  /** Reusable explicit context-cache resource. Gemini maps this to cachedContent. */
  resource?: string;
}

export interface ContextCache {
  name: string;
  model: string;
  provider: 'google';
}

export type CacheOption = boolean | PromptCache | ContextCache | string;

export interface GenerationConfig {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  responseFormat?: ResponseFormatOption;
  /** Provider-neutral prompt cache policy. */
  cache?: CacheOption;
  /** @deprecated Use cache: true or cache: { ttl: '1h' }. */
  cacheControl?: boolean;
  /** @deprecated Use cache: { ttl: '1h' }. */
  cacheTtl?: string;
  /** @deprecated Use cache: { resource: 'cachedContents/abc123' }. */
  googleCachedContent?: string;
  reasoningEffort?: ReasoningEffort;
  modalities?: Modality[];
  builtInTools?: BuiltInTool[];
  /** Interrupted-work policy; model calls default to unknown_outcome. */
  recoveryPolicy?: RecoveryPolicy;
}

export interface ResponseFormatOption {
  formatType: 'text' | 'json' | 'json_schema';
  schemaName?: string;
  schema?: string; // JSON string
  strict?: boolean;
}

export interface ToolChoiceOption {
  choiceType: 'auto' | 'none' | 'tool';
  toolName?: string;
}

export interface GenerateRequest {
  /** Cancels provider I/O and streaming. Combined with the runtime signal. */
  signal?: AbortSignal;
  model: string;
  prompt?: Prompt;
  /** @deprecated Use prompt for managed AGNT5 prompts. */
  promptRef?: string | PromptRef;
  /**
   * Prompt variables. Values may be any JSON-serialisable shape, including
   * nested objects — /docs/build/prompts documents `customer: { name }` and
   * the manifest renderer resolves dotted paths like `customer.name`.
   *
   * Previously typed `string | number | boolean | null`, which rejected the
   * documented usage even though nothing at runtime does: variables are put
   * on the request body verbatim and serialised as JSON. `prompt-executor`
   * and `prompt-manifest` already type the same concept as
   * `Record<string, unknown>`, so lm.ts was the outlier.
   */
  variables?: Record<string, unknown>;
  projectId?: string;
  environment?: string;
  environmentId?: string;
  promptVersion?: string;
  platformUrl?: string;
  apiKey?: string;
  systemPrompt?: string;
  messages?: Message[];
  tools?: ToolDefinition[];
  toolChoice?: ToolChoiceOption;
  userId?: string;
  config?: GenerationConfig;
  /** @internal Prevents runtime overrides from being applied twice after prompt resolution. */
  __runtimeOverridesApplied?: boolean;
}

export interface Prompt {
  id: string;
  projectId?: string;
  version?: string;
  environmentId?: string;
  environmentRef?: string;
  platformUrl?: string;
  apiKey?: string;
  /** Prompt variables — see GenerateRequest.variables. */
  variables?: Record<string, unknown>;
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  topP?: number;
}

/** @deprecated Use Prompt for managed AGNT5 prompts. */
export type PromptRef = Prompt;

export const SUPPORTED_MODEL_PROVIDERS = Object.freeze([
  'anthropic',
  'azure',
  'baseten',
  'bedrock',
  'deepseek',
  'fireworks',
  'gemini',
  'google',
  'groq',
  'hf',
  'huggingface',
  'lepton',
  'mistral',
  'moonshot',
  'ollama',
  'openai',
  'openai_chat',
  'openrouter',
  'together',
  'xai',
]);

const SUPPORTED_MODEL_PROVIDER_SET = new Set<string>(SUPPORTED_MODEL_PROVIDERS);
const GATEWAY_PROVIDERS = new Set(['openrouter']);

const PROVIDER_ALIASES: Record<string, string[]> = {
  google: ['google', 'gemini'],
  huggingface: ['huggingface', 'hf'],
  openai_chat: ['openai_chat'],
};

export interface ParsedModelIdentifier {
  provider: string;
  modelName: string;
}

function providerList(): string {
  return SUPPORTED_MODEL_PROVIDERS.join(', ');
}

export function parseModelIdentifier(
  model: string,
  options: { allowUnknownProvider?: boolean } = {},
): ParsedModelIdentifier {
  if (typeof model !== 'string' || model.trim() === '') {
    throw new ConfigurationError("Model must be a non-empty string in 'provider/model' format");
  }

  if (!model.includes('/')) {
    throw new ConfigurationError(
      `Model must include provider prefix (e.g., 'openai/${model}'). ` +
      `Supported providers: ${providerList()}`,
    );
  }

  const [rawProvider, ...modelParts] = model.split('/');
  const provider = rawProvider.trim().toLowerCase();
  const modelName = modelParts.join('/').trim();

  if (!provider || !modelName) {
    throw new ConfigurationError(
      "Model must be in 'provider/model' format with both provider and model name",
    );
  }

  if (!options.allowUnknownProvider && !SUPPORTED_MODEL_PROVIDER_SET.has(provider)) {
    throw new ConfigurationError(
      `Unsupported model provider '${provider}' in model '${model}'. ` +
      `Did you mean 'openai/${modelName}'? ` +
      `Supported providers: ${providerList()}`,
    );
  }

  return { provider, modelName };
}

export function validateModelForProvider(model: string, sdkProvider?: string): string {
  const normalizedSdkProvider = sdkProvider?.toLowerCase();
  const parsed = parseModelIdentifier(model, {
    allowUnknownProvider: normalizedSdkProvider
      ? GATEWAY_PROVIDERS.has(normalizedSdkProvider)
      : false,
  });

  if (normalizedSdkProvider && !GATEWAY_PROVIDERS.has(normalizedSdkProvider)) {
    const allowedPrefixes = PROVIDER_ALIASES[normalizedSdkProvider] ?? [normalizedSdkProvider];
    if (!allowedPrefixes.includes(parsed.provider)) {
      throw new ConfigurationError(
        `Provider '${normalizedSdkProvider}' does not match model prefix '${parsed.provider}'. ` +
        `Use '${allowedPrefixes[0]}/${parsed.modelName}' or choose the matching LM provider.`,
      );
    }
  }

  return `${parsed.provider}/${parsed.modelName}`;
}

function isContextCache(value: unknown): value is ContextCache {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ContextCache).name === 'string' &&
    (value as ContextCache).provider === 'google'
  );
}

export function normalizePromptCache(cache: CacheOption | undefined): PromptCache | undefined {
  if (cache === undefined || cache === false) {
    return undefined;
  }
  if (cache === true) {
    return { enabled: true };
  }
  if (typeof cache === 'string') {
    return { enabled: true, resource: cache };
  }
  if (isContextCache(cache)) {
    return { enabled: true, resource: cache.name };
  }
  return { ...cache, enabled: cache.enabled ?? true };
}

function normalizeGenerationConfigForNative(
  config: GenerationConfig | undefined,
  providerName: string,
): Record<string, unknown> | undefined {
  if (!config) {
    return undefined;
  }

  const {
    cache,
    cacheControl,
    cacheTtl,
    googleCachedContent,
    recoveryPolicy: _recoveryPolicy,
    ...nativeConfig
  } = config;

  let promptCache = normalizePromptCache(cache);
  if (
    cacheControl !== undefined ||
    cacheTtl !== undefined ||
    googleCachedContent !== undefined
  ) {
    promptCache = {
      enabled: cacheControl ?? promptCache?.enabled ?? true,
      ttl: cacheTtl ?? promptCache?.ttl,
      key: promptCache?.key,
      retention: promptCache?.retention,
      resource: googleCachedContent ?? promptCache?.resource,
    };
  }

  if (promptCache?.resource && providerName !== 'google' && providerName !== 'gemini') {
    throw new ConfigurationError('Explicit context caches can only be used with Google Gemini');
  }

  return {
    ...nativeConfig,
    ...(promptCache ? { cache: promptCache } : {}),
  };
}

// Provider configs
export interface OpenAIConfig {
  apiKey?: string;
  organizationId?: string;
  baseUrl?: string;
}

export interface AnthropicConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface AzureOpenAIConfig {
  apiKey?: string;
  endpoint: string;
  apiVersion?: string;
}

export interface BasetenConfig {
  apiKey?: string;
  baseUrl?: string;
  authScheme?: string;
}

export interface BedrockConfig {
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
}

export interface GroqConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface FireworksConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface OpenRouterConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface DeepSeekConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface GoogleConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface MistralConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface LeptonConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface OllamaConfig {
  baseUrl?: string;
  apiKey?: string;
}

export interface TogetherConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface XaiConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface MoonshotConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface HuggingFaceConfig {
  apiKey?: string;
  baseUrl?: string;
}

export interface OpenAiChatConfig {
  apiKey?: string;
  baseUrl?: string;
  organization?: string;
}

type DurableModelContext = Context & {
  allocateActivationKey?: (kind: string, name: string) => string;
  getActivationClient?: () => ActivationClient | undefined;
};

function modelRecoveryPolicy(value: RecoveryPolicy | undefined): ActivationRecoveryPolicy {
  switch (value ?? 'unknown_outcome') {
    case 'idempotent_retry': return ActivationRecoveryPolicy.IdempotentRetry;
    case 'durable_steps': return ActivationRecoveryPolicy.DurableSteps;
    case 'unknown_outcome': return ActivationRecoveryPolicy.UnknownOutcome;
    case 'compensate': return ActivationRecoveryPolicy.Compensate;
    case 'fail': return ActivationRecoveryPolicy.Fail;
    default:
      throw new ActivationError(
        ActivationErrorCode.InvalidArgument,
        `Unsupported model recovery policy: ${JSON.stringify(value)}`,
      );
  }
}

function withoutUndefined(value: unknown): unknown {
  // A file part's bytes stay bytes, not an object with a key per byte.
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(withoutUndefined);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, withoutUndefined(item)]),
    );
  }
  return value;
}

/** A content part as the native binding takes it (`JsContentPart`). */
interface NativeContentPart {
  type: 'text' | 'file';
  text?: string;
  /** String data: base64, a base64 data URL or an http(s) URL. */
  data?: string;
  /** Bytes, passed as-is so a large file isn't base64-encoded on the way. */
  bytes?: Uint8Array;
  mediaType?: string;
  filename?: string;
}

/**
 * A message's content for the native binding. String data is read here, as
 * the edge providers read it, so undecodable data fails with the value on
 * the error, before a durable activation begins; bytes cross as bytes and
 * only a URL crosses as a string. sdk-core runs the rest of the checks.
 * sdk-core keeps a message's text in `content` and its parts beside it, so
 * a list with no file goes as plain text, its text parts joined by
 * newlines, as sdk-core and the edge providers send it. Content that isn't
 * a list passes through as it always did.
 */
function nativeContent(content: Content): { content: Content; parts?: NativeContentPart[] } {
  if (!Array.isArray(content)) return { content };
  checkContentParts(content);
  if (!content.some(part => part.type === 'file')) return { content: contentText(content) };
  return {
    content: '',
    parts: content.map((part: ContentPart): NativeContentPart => {
      if (part.type === 'text') return { type: 'text', text: part.text };
      const read = readFilePart(part);
      return {
        type: 'file',
        mediaType: read.mediaType,
        ...(part.filename !== undefined ? { filename: part.filename } : {}),
        ...('url' in read.data ? { data: read.data.url } : { bytes: read.data.bytes }),
      };
    }),
  };
}

/**
 * Messages for the model. The native binding takes parts beside an empty
 * `content`; the edge providers take `content` as given.
 */
function messagesForNative(messages: Message[] | undefined, nativeParts: boolean): Array<Omit<Message, 'content'> & {
  content: Content;
  parts?: NativeContentPart[];
}> {
  return (messages ?? []).map(message => ({
    ...message,
    ...(nativeParts ? nativeContent(message.content) : {}),
    toolCalls: message.toolCalls?.map(call => ({
      ...call,
      providerData: call.providerData === undefined || typeof call.providerData === 'string'
        ? call.providerData
        : JSON.stringify(call.providerData),
    })),
  }));
}

/** Matches `LM_ERROR_PREFIX` in the native binding's `lm.rs`. */
const NATIVE_LM_ERROR_PREFIX = 'AGNT5_LM_ERROR:';

/**
 * Turns a typed error from sdk-core's model call into its error class. The
 * native binding sends it as JSON after a prefix, so its fields survive the
 * boundary; anything else is returned unchanged.
 */
function nativeLmError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const marker = error.message.indexOf(NATIVE_LM_ERROR_PREFIX);
  if (marker < 0) return error;
  let detail: Record<string, unknown>;
  try {
    detail = JSON.parse(error.message.slice(marker + NATIVE_LM_ERROR_PREFIX.length));
  } catch {
    return error;
  }
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  const options = { cause: error };
  switch (detail.code) {
    case 'invalid_data_content':
      return new InvalidDataContentError(text(detail.message) ?? 'Invalid data content', options);
    case 'unsupported_functionality': {
      const model = text(detail.model);
      const toolName = text(detail.toolName);
      return new UnsupportedFunctionalityError({
        functionality: text(detail.functionality) ?? '',
        provider: text(detail.provider) ?? '',
        ...(model !== undefined ? { model } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
      }, options);
    }
    case 'file_too_large':
      return new FileTooLargeError({
        limit: detail.limit === 'per-call' ? 'per-call' : 'per-file',
        limitBytes: Number(detail.limitBytes),
        sizeBytes: Number(detail.sizeBytes),
      }, options);
    default:
      return error;
  }
}

/**
 * Tool calls as traces and records show them. A provider's own state, such as
 * encrypted reasoning, says nothing to a reader and can push a record past its
 * size limit.
 */
export function callsWithoutProviderData<T extends { providerData?: unknown }>(calls: T[]): T[] {
  return calls.some(call => call.providerData !== undefined)
    ? calls.map(({ providerData: _state, ...call }) => call as T)
    : calls;
}

/** A message as traces and records show it: see `callsWithoutProviderData`. */
export function messageWithoutProviderData(message: Message): Message {
  if (!message.toolCalls) return message;
  const toolCalls = callsWithoutProviderData(message.toolCalls);
  return toolCalls === message.toolCalls ? message : { ...message, toolCalls };
}

/**
 * A message as the journal's plaintext record shows it. A file part keeps
 * its media type, filename and size but not its bytes, which would render
 * as one JSON key per byte and crowd out the rest of the record.
 */
function messageForRecord(original: Message): unknown {
  const message = messageWithoutProviderData(original);
  if (!Array.isArray(message.content)) return message;
  return {
    ...message,
    content: message.content.map(part => {
      if (!part || typeof part !== 'object' || part.type !== 'file') return part;
      const { data: _data, ...rest } = part;
      return withoutUndefined({ ...rest, sizeBytes: recordedFileSize(part) });
    }),
  };
}

/** A file's size in bytes, read from any data form; none for a URL. */
function recordedFileSize(part: FilePart): number | undefined {
  try {
    const read = readFilePart(part);
    return 'bytes' in read.data ? read.data.bytes.byteLength : undefined;
  } catch {
    // The digest has already refused bad data; the record only reports it.
    return undefined;
  }
}

function parseJsonIfPossible(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    // Provider state is opaque. New native bindings encode objects as JSON,
    // but older or third-party bindings may return a plain string.
    return value;
  }
}

const WHOLE_CODE_FENCE = /^```[a-zA-Z]*\s*\n([\s\S]*?)\n?```$/;

/**
 * Recover structured output from the response text when the binding dropped it.
 *
 * A json / json_schema request is a promise of a parsed object, but some
 * sdk-core providers leave `structuredOutput` unset (AGNT5-1416). The text is
 * parsed as JSON, unwrapping a single surrounding markdown code fence; text
 * that is not JSON leaves the field undefined rather than failing the call.
 */
function withStructuredOutputFallback(
  response: GenerateResponse,
  responseFormat: ResponseFormatOption | undefined,
): GenerateResponse {
  if (response.structuredOutput !== undefined && response.structuredOutput !== null) return response;
  const formatType = responseFormat?.formatType;
  if (formatType !== 'json' && formatType !== 'json_schema') return response;
  const text = response.text?.trim();
  if (!text) return response;
  const body = WHOLE_CODE_FENCE.exec(text)?.[1] ?? text;
  try {
    return { ...response, structuredOutput: JSON.parse(body) };
  } catch {
    return response;
  }
}

/**
 * Reads citations from a native response, a recorded final or a custom
 * model. napi-rs sends a missing title as `null`, and journal payloads spell
 * the passage `cited_text`, so both are folded into the public shape.
 * Exact repeats are dropped, matching sdk-core.
 */
export function normalizeCitations(value: unknown): Citation[] {
  if (!Array.isArray(value)) return [];
  const citations: Citation[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || typeof (item as any).url !== 'string') continue;
    const raw = item as { url: string; title?: unknown; citedText?: unknown; cited_text?: unknown };
    const citedText = raw.citedText ?? raw.cited_text;
    const citation: Citation = withoutUndefined({
      url: raw.url,
      title: typeof raw.title === 'string' ? raw.title : undefined,
      citedText: typeof citedText === 'string' ? citedText : undefined,
    }) as Citation;
    const key = JSON.stringify([citation.url, citation.title ?? null, citation.citedText ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    citations.push(citation);
  }
  return citations;
}

function normalizeNativeResponse(
  response: GenerateResponse,
  responseFormat?: ResponseFormatOption,
): GenerateResponse {
  const toolCalls = response.toolCalls?.map((call: ToolCall & { providerData?: unknown }) => ({
    ...call,
    providerData: parseJsonIfPossible(call.providerData),
  }));
  return withStructuredOutputFallback({
    ...response,
    toolCalls,
    structuredOutput: parseJsonIfPossible(response.structuredOutput),
    citations: normalizeCitations(response.citations),
  }, responseFormat);
}

/** Plaintext record input for a model activation (bounded by the request builder). */
function durableModelRecordInput(request: GenerateRequest, provider: string): unknown {
  const config = request.config as
    | { temperature?: number; maxTokens?: number; max_tokens?: number }
    | undefined;
  return withoutUndefined({
    model: request.model,
    provider,
    messages: (request.messages ?? []).map(messageForRecord),
    system_prompt: request.systemPrompt,
    tools_count: request.tools?.length ?? 0,
    temperature: config?.temperature,
    max_tokens: config?.maxTokens ?? config?.max_tokens ?? null,
  });
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A message as the model activation's input digest reads it. String
 * content is left exactly as it was, so text-only calls keep their digests.
 * A part list takes the canonical form every SDK digests: a text part as
 * `{type, text}`, a file as `{type, mediaType, sha256, size}` plus its
 * `filename` when set, never its bytes, and a URL as `{type, mediaType,
 * url}`. The same bytes give the same digest in any data form.
 */
async function messageForDigest(message: Message): Promise<unknown> {
  if (!Array.isArray(message.content)) return message;
  checkContentParts(message.content);
  const content = await Promise.all(message.content.map(async (part: ContentPart) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    const read = readFilePart(part);
    const mediaType = normalizeMediaType(read.mediaType);
    if ('url' in read.data) return { type: 'file', mediaType, url: read.data.url };
    return {
      type: 'file',
      mediaType,
      sha256: hex(await sha256(read.data.bytes)),
      size: read.data.bytes.byteLength,
      ...(part.filename !== undefined ? { filename: part.filename } : {}),
    };
  }));
  return { ...message, content };
}

async function durableModelInput(request: GenerateRequest): Promise<unknown> {
  return withoutUndefined({
    model: request.model,
    systemPrompt: request.systemPrompt,
    messages: await Promise.all((request.messages ?? []).map(messageForDigest)),
    tools: request.tools ?? [],
    toolChoice: request.toolChoice,
    userId: request.userId,
    config: request.config
      ? { ...request.config, recoveryPolicy: undefined }
      : undefined,
  });
}

/**
 * Whether a failed model call may be retried under its recovery policy. An
 * error that says it isn't retryable, such as a file the model can't take,
 * fails the same way on every attempt, whatever the policy allows.
 */
function modelFailureRetryable(policy: ActivationRecoveryPolicy, error: unknown): boolean {
  const policyRetries = policy === ActivationRecoveryPolicy.IdempotentRetry ||
    policy === ActivationRecoveryPolicy.DurableSteps;
  return policyRetries && (error as { retryable?: unknown } | null)?.retryable !== false;
}

function encodeDurableModelResponse(response: GenerateResponse): Uint8Array {
  const encoded = JSON.stringify(response);
  if (encoded === undefined) {
    throw new ActivationError(
      ActivationErrorCode.InvalidArgument,
      'durable model output is not JSON serializable',
    );
  }
  return new TextEncoder().encode(encoded);
}

function decodeDurableModelResponse(value: Uint8Array): GenerateResponse {
  const response = JSON.parse(new TextDecoder().decode(value)) as GenerateResponse;
  // A final recorded before citations existed has none; give it an empty list.
  return { ...response, citations: normalizeCitations(response.citations) };
}

async function modelTerminalEvidence(response: GenerateResponse): Promise<ActivationEvidence[]> {
  const payload = new TextEncoder().encode(JSON.stringify({
    schema: 'agnt5.model_provider_terminal.v1',
    classification: 'accepted_final',
    finish_reason: response.finishReason ?? null,
    response_id: response.id || null,
  }));
  return [{
    evidenceType: 'model_provider_terminal_v1',
    payload,
    sha256: await sha256(payload),
  }];
}

async function modelStreamInterruptionEvidence(options: {
  attempt: number;
  partialChunks: number;
  partialUtf8Bytes: number;
  partialSha256: string;
}): Promise<ActivationEvidence[]> {
  const payload = new TextEncoder().encode(JSON.stringify({
    schema: 'agnt5.model_stream_interruption.v1',
    attempt: options.attempt,
    partial_chunks: options.partialChunks,
    partial_utf8_bytes: options.partialUtf8Bytes,
    partial_sha256: options.partialSha256,
    classification: 'provider_interrupted',
  }));
  return [{
    evidenceType: 'model_stream_interruption_v1',
    payload,
    sha256: await sha256(payload),
  }];
}

/** The current span as the native LM span's parent, so LM calls join the run's trace. */
function nativeSpanParent(): {
  parentTraceId?: string;
  parentSpanId?: string;
  parentSampled?: boolean;
} {
  const span = getCurrentSpanInfo();
  return span
    ? { parentTraceId: span.traceId, parentSpanId: span.spanId, parentSampled: span.sampled ?? true }
    : {};
}

// ============================================================================
// LM Class (TypeScript wrapper)
// ============================================================================

export class LM {
  private model: any; // Native LanguageModel instance
  readonly providerName: string;
  /** Whether `model` is one of the TypeScript edge providers rather than the native binding. */
  private readonly edge: boolean;

  private constructor(model: any, providerName: string, edge = false) {
    this.model = model;
    this.providerName = providerName;
    this.edge = edge;
  }

  private static provider(providerName: EdgeProviderName, config: EdgeProviderConfig): LM {
    const bindings = tryLoadNativeBindings();
    if (!bindings) {
      return new LM(createEdgeLanguageModel(providerName, config), providerName, true);
    }
    const nativeFactoryName = providerName === 'openai_chat' ? 'openaiChat' : providerName;
    const nativeFactory = bindings.LanguageModel?.[nativeFactoryName];
    if (typeof nativeFactory !== 'function') {
      throw new ConfigurationError(`Native LM provider '${providerName}' is unavailable`);
    }
    return new LM(nativeFactory.call(bindings.LanguageModel, config), providerName);
  }

  /**
   * Create OpenAI provider
   *
   * @example
   * ```typescript
   * const lm = LM.openai({ apiKey: process.env.OPENAI_API_KEY });
   * const response = await lm.generate({
   *   model: 'openai/gpt-6-luna',
   *   messages: [{ role: 'user', content: 'Hello!' }]
   * });
   * ```
   */
  static openai(config?: OpenAIConfig): LM {
    return LM.provider('openai', config);
  }

  /**
   * Create Anthropic (Claude) provider
   *
   * @example
   * ```typescript
   * const lm = LM.anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
   * const response = await lm.generate({
   *   model: 'anthropic/claude-sonnet-5',
   *   messages: [{ role: 'user', content: 'Hello!' }]
   * });
   * ```
   */
  static anthropic(config?: AnthropicConfig): LM {
    return LM.provider('anthropic', config);
  }

  /**
   * Create Azure OpenAI provider
   *
   * @example
   * ```typescript
   * const lm = LM.azure({
   *   apiKey: process.env.AZURE_OPENAI_API_KEY,
   *   endpoint: 'https://your-resource.openai.azure.com',
   * });
   * ```
   */
  static azure(config: AzureOpenAIConfig): LM {
    return LM.provider('azure', config);
  }

  /** Create Baseten provider */
  static baseten(config?: BasetenConfig): LM {
    return LM.provider('baseten', config);
  }

  /**
   * Create AWS Bedrock provider
   *
   * @example
   * ```typescript
   * const lm = LM.bedrock({
   *   region: 'us-east-1',
   *   accessKeyId: process.env.AWS_ACCESS_KEY_ID,
   *   secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
   * });
   * ```
   */
  static bedrock(config: BedrockConfig): LM {
    return LM.provider('bedrock', config);
  }

  /**
   * Create Groq provider (fast inference)
   *
   * @example
   * ```typescript
   * const lm = LM.groq({ apiKey: process.env.GROQ_API_KEY });
   * const response = await lm.generate({
   *   model: 'groq/llama-3.3-70b-versatile',
   *   messages: [{ role: 'user', content: 'Hello!' }]
   * });
   * ```
   */
  static groq(config?: GroqConfig): LM {
    return LM.provider('groq', config);
  }

  /** Create Fireworks AI provider */
  static fireworks(config?: FireworksConfig): LM {
    return LM.provider('fireworks', config);
  }

  /**
   * Create OpenRouter provider (model aggregation)
   *
   * @example
   * ```typescript
   * const lm = LM.openrouter({ apiKey: process.env.OPENROUTER_API_KEY });
   * const response = await lm.generate({
   *   model: 'anthropic/claude-sonnet-5',
   *   messages: [{ role: 'user', content: 'Hello!' }]
   * });
   * ```
   */
  static openrouter(config?: OpenRouterConfig): LM {
    return LM.provider('openrouter', config);
  }

  /** Create DeepSeek provider */
  static deepseek(config?: DeepSeekConfig): LM {
    return LM.provider('deepseek', config);
  }

  /** Create Google (Gemini) provider */
  static google(config?: GoogleConfig): LM {
    return LM.provider('google', config);
  }

  /** Create Mistral provider */
  static mistral(config?: MistralConfig): LM {
    return LM.provider('mistral', config);
  }

  /** Create Lepton provider */
  static lepton(config?: LeptonConfig): LM {
    return LM.provider('lepton', config);
  }

  /** Create Ollama provider (local LLM) */
  static ollama(config?: OllamaConfig): LM {
    return LM.provider('ollama', config);
  }

  /** Create Together AI provider */
  static together(config?: TogetherConfig): LM {
    return LM.provider('together', config);
  }

  /** Create xAI (Grok) provider */
  static xai(config?: XaiConfig): LM {
    return LM.provider('xai', config);
  }

  /** Create Moonshot AI (Kimi) provider */
  static moonshot(config?: MoonshotConfig): LM {
    return LM.provider('moonshot', config);
  }

  /** Create HuggingFace provider */
  static huggingface(config?: HuggingFaceConfig): LM {
    return LM.provider('huggingface', config);
  }

  /** Create OpenAI Chat-compatible provider (for custom OpenAI-compatible APIs) */
  static openaiChat(config?: OpenAiChatConfig): LM {
    return LM.provider('openai_chat', config);
  }

  /**
   * Generate a completion
   *
   * @example
   * ```typescript
   * const response = await lm.generate({
   *   model: 'openai/gpt-6-luna',
   *   messages: [
   *     { role: 'system', content: 'You are a helpful assistant.' },
   *     { role: 'user', content: 'What is 2+2?' }
   *   ],
   *   config: {
   *     temperature: 0.7,
   *     maxOutputTokens: 100
   *   }
   * });
   * console.log(response.text);
   * ```
   */
  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    const cancellation = combineSignals(request.signal, getCurrentContext()?.executionContext?.signal);
    try {
      throwIfAborted(cancellation.signal);
      return await this.generateResolved({ ...request, signal: cancellation.signal });
    } finally { cancellation.dispose(); }
  }

  private async generateResolved(request: GenerateRequest): Promise<GenerateResponse> {
    request = applyRuntimeOverrides(request);
    if (request.prompt || request.promptRef) {
      return await runManagedPrompt(request);
    }
    const context = getCurrentContext()?.executionContext as DurableModelContext | undefined;
    if (context?.metadata?.durable_activation_v1 === 'true') {
      return await this.generateDurable(request, context);
    }
    return await this.generateNative(request);
  }

  private async generateNative(request: GenerateRequest): Promise<GenerateResponse> {
    const { __runtimeOverridesApplied: _runtimeOverridesApplied, ...nativeRequest } = request;
    const model = validateModelForProvider(request.model, this.providerName);
    const response = await this.withCancellation<GenerateResponse>(request.signal, cancellationId => this.model.generate({
      ...nativeRequest,
      ...nativeSpanParent(),
      prompt: undefined,
      messages: messagesForNative(request.messages, !this.edge),
      promptRef: undefined,
      config: normalizeGenerationConfigForNative(request.config, this.providerName),
      model,
      signal: cancellationId ? undefined : request.signal,
      cancellationId,
    })).catch(error => { throw nativeLmError(error); });
    return normalizeNativeResponse(response, request.config?.responseFormat);
  }

  private async withCancellation<T>(signal: AbortSignal | undefined, execute: (id?: string) => Promise<T>): Promise<T> {
    throwIfAborted(signal);
    if (!signal || typeof this.model.createCancellation !== 'function') return await abortable(() => execute(), signal);
    const id = randomUUID();
    this.model.createCancellation(id);
    const abort = () => this.model.cancelCancellation(id);
    signal.addEventListener('abort', abort, { once: true });
    try { return await abortable(() => execute(id), signal); }
    finally {
      signal.removeEventListener('abort', abort);
      this.model.releaseCancellation(id);
    }
  }

  private async generateDurable(
    request: GenerateRequest,
    context: DurableModelContext,
  ): Promise<GenerateResponse> {
    const client = context.getActivationClient?.();
    if (!client || !context.allocateActivationKey) {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'runtime negotiated durable_activation_v1 but no activation client is available',
      );
    }
    const policy = modelRecoveryPolicy(request.config?.recoveryPolicy);
    const model = validateModelForProvider(request.model, this.providerName);
    const activationRequest = await activationRequestFromContext(context, {
      kind: ActivationKind.Model,
      stableKey: context.allocateActivationKey('model', model),
      input: await durableModelInput({ ...request, model }),
      recoveryPolicy: policy,
      displayName: model,
      inputData: durableModelRecordInput({ ...request, model }, this.providerName),
    });
    let decision: ActivationDecision | undefined;
    const started = Date.now();
    const response = await client.run<GenerateResponse>(activationRequest, () => {
      if (!decision) {
        throw new ActivationError(
          ActivationErrorCode.UnknownOutcome,
          'model activation executed without admitted authority',
        );
      }
      return runWithActivation(decision, () => this.generateNative({ ...request, model }));
    }, {
      encodeOutput: encodeDurableModelResponse,
      decodeOutput: decodeDurableModelResponse,
      latencyMs: () => Date.now() - started,
      onAdmitted: admitted => { decision = admitted; },
      failureErrorCode: 'MODEL_FAILED',
      failureRetryable: error => modelFailureRetryable(policy, error),
      failureExternalOutcomeCertainty: 'UNKNOWN',
      completionUsage: result => ({
        tokensIn: result.usage?.promptTokens ?? 0,
        tokensOut: result.usage?.completionTokens ?? 0,
        cachedTokens: result.usage?.cachedTokens,
        ...(result.usage?.webSearchRequests ? { webSearchRequests: result.usage.webSearchRequests } : {}),
        provider: this.providerName,
        model,
      }),
      completionEvidence: modelTerminalEvidence,
    });
    // A replayed final recorded before the fallback existed can lack
    // structuredOutput; recover it the same way the first call would.
    return withStructuredOutputFallback(response.result, request.config?.responseFormat);
  }

  /** Create a Google Gemini explicit context cache. */
  async createCache(options: {
    model: string;
    contents: string | string[];
    systemPrompt?: string;
    ttlSeconds?: number;
  }): Promise<ContextCache> {
    if (this.providerName !== 'google') {
      throw new ConfigurationError('Explicit context caching is only supported for Google Gemini');
    }
    const contents = Array.isArray(options.contents) ? options.contents : [options.contents];
    if (contents.length === 0 || contents.some(item => typeof item !== 'string' || item.trim() === '')) {
      throw new ConfigurationError('Context cache contents must include non-empty text');
    }
    const model = validateModelForProvider(options.model, this.providerName);
    const name = await this.model.createCache(
      model,
      contents,
      options.systemPrompt,
      options.ttlSeconds,
    );
    return { name, model, provider: 'google' };
  }

  /** Delete a Google Gemini explicit context cache. */
  async deleteCache(cache: ContextCache | string): Promise<void> {
    if (this.providerName !== 'google') {
      throw new ConfigurationError('Explicit context cache deletion is only supported for Google Gemini');
    }
    const name = typeof cache === 'string' ? cache : cache.name;
    await this.model.deleteCache(name);
  }

  /**
   * Stream a completion
   *
   * @example
   * ```typescript
   * await lm.stream({
   *   model: 'openai/gpt-6-luna',
   *   messages: [{ role: 'user', content: 'Tell me a story' }]
   * }, (chunk) => {
   *   if (chunk.chunkType === 'delta' && chunk.content) {
   *     process.stdout.write(chunk.content);
   *   } else if (chunk.chunkType === 'completed' && chunk.response) {
   *     console.log('\n\nTokens used:', chunk.response.usage);
   *   }
   * });
   * ```
   */
  async stream(
    request: GenerateRequest,
    callback: (chunk: StreamChunk) => void
  ): Promise<void> {
    const cancellation = combineSignals(request.signal, getCurrentContext()?.executionContext?.signal);
    try {
      throwIfAborted(cancellation.signal);
      return await this.streamResolved({ ...request, signal: cancellation.signal }, chunk => {
        if (!cancellation.signal?.aborted) callback(chunk);
      });
    } finally { cancellation.dispose(); }
  }

  private async streamResolved(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    request = applyRuntimeOverrides(request);
    if (request.prompt || request.promptRef) {
      callback({ chunkType: 'completed', response: await runManagedPrompt(request) });
      return;
    }
    const context = getCurrentContext()?.executionContext as DurableModelContext | undefined;
    if (context?.metadata?.durable_activation_v1 === 'true') {
      const release = context.getActivationClient?.()?.track(context.runId);
      try {
        return await this.streamDurable(request, context, callback);
      } finally {
        release?.();
      }
    }
    return await this.streamNative(request, callback);
  }

  private async streamNative(
    request: GenerateRequest,
    callback: (chunk: StreamChunk) => void,
  ): Promise<void> {
    const { __runtimeOverridesApplied: _runtimeOverridesApplied, ...nativeRequest } = request;
    const model = validateModelForProvider(request.model, this.providerName);
    return await this.withCancellation(request.signal, cancellationId => this.model.stream({
      ...nativeRequest,
      ...nativeSpanParent(),
      prompt: undefined,
      messages: messagesForNative(request.messages, !this.edge),
      promptRef: undefined,
      config: normalizeGenerationConfigForNative(request.config, this.providerName),
      model,
      signal: cancellationId ? undefined : request.signal,
      cancellationId,
    }, (chunk: StreamChunk) => callback(chunk.chunkType === 'completed' && chunk.response
      ? { ...chunk, response: normalizeNativeResponse(chunk.response, request.config?.responseFormat) }
      : chunk)).catch((error: unknown) => { throw nativeLmError(error); }));
  }

  private async streamDurable(
    request: GenerateRequest,
    context: DurableModelContext,
    callback: (chunk: StreamChunk) => void,
  ): Promise<void> {
    const client = context.getActivationClient?.();
    if (!client || !context.allocateActivationKey) {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'runtime negotiated durable_activation_v1 but no activation client is available',
      );
    }
    const policy = modelRecoveryPolicy(request.config?.recoveryPolicy);
    const model = validateModelForProvider(request.model, this.providerName);
    const activationRequest = await activationRequestFromContext(context, {
      kind: ActivationKind.Model,
      stableKey: context.allocateActivationKey('model', model),
      input: await durableModelInput({ ...request, model }),
      recoveryPolicy: policy,
      displayName: model,
      inputData: durableModelRecordInput({ ...request, model }, this.providerName),
    });
    // The callback can change the workflow's state. The stream's own evidence is far under 1 KiB.
    const state = client.startState(activationRequest, MAX_STATE_CHANGES_BYTES - 1024);
    try {
      return await this.streamRecorded(request, model, policy, client, activationRequest, callback, state);
    } finally {
      state?.end();
    }
  }

  private async streamRecorded(
    request: GenerateRequest,
    model: string,
    policy: ActivationRecoveryPolicy,
    client: ActivationClient,
    activationRequest: BeginActivationRequest,
    callback: (chunk: StreamChunk) => void,
    state: StepStateRun | undefined,
  ): Promise<void> {
    state?.asking();
    const decision = await client.begin(activationRequest);
    const changes = recordedState(decision);
    if (decision.kind === 'REPLAY') {
      if (!decision.replayOutput) {
        throw new ActivationError(
          ActivationErrorCode.UnknownOutcome,
          'REPLAY receipt is missing its canonical output',
          decision.activationId,
          decision.attempt,
        );
      }
      const replayed = withStructuredOutputFallback(
        decodeDurableModelResponse(decision.replayOutput),
        request.config?.responseFormat,
      );
      if (replayed.text) {
        const again = () => callback({ chunkType: 'delta', content: replayed.text });
        // It gets the whole text at once. What it changes now would come after
        // what other steps changed since, so its recorded changes count instead.
        if (state && changes) state.repeat(again);
        else again();
      }
      await state?.apply(changes);
      callback({ chunkType: 'completed', response: replayed });
      return;
    }
    if (decision.kind !== 'EXECUTE') {
      await state?.apply(changes);
      const failed = recordedFailure(decision, 'MODEL_STREAM_INTERRUPTED');
      // A stream that ended without a response failed with an unknown outcome
      // the first time too.
      if (failed && !(failed.error instanceof ActivationError)) throw failed.error;
      throw activationDecisionError(decision);
    }

    const partialHash = createHash('sha256');
    let partialChunks = 0;
    let partialUtf8Bytes = 0;
    let terminal: StreamChunk | undefined;
    const started = Date.now();
    try {
      const run = () => runWithActivation(decision, () => this.streamNative(
        { ...request, model },
        chunk => {
          if (chunk.chunkType === 'delta') {
            const encoded = new TextEncoder().encode(chunk.content ?? '');
            if (encoded.byteLength > 0) {
              partialHash.update(encoded);
              partialChunks += 1;
              partialUtf8Bytes += encoded.byteLength;
            }
            if (state) state.within(() => callback(chunk));
            else callback(chunk);
            return;
          }
          if (chunk.chunkType === 'completed') {
            terminal = chunk;
          }
        },
      ));
      await (state ? state.execute(run) : run());
    } catch (error) {
      const evidence = await modelStreamInterruptionEvidence({
        attempt: decision.attempt,
        partialChunks,
        partialUtf8Bytes,
        partialSha256: partialHash.digest('hex'),
      });
      await client.fail(activationRequest, decision, {
        errorCode: 'MODEL_STREAM_INTERRUPTED',
        errorData: failureRecord(error),
        retryable: modelFailureRetryable(policy, error),
        externalOutcomeCertainty: 'UNKNOWN',
        evidence: [...evidence, ...await stateEvidence(state)],
        latencyMs: Date.now() - started,
      });
      throw error;
    }
    if (!terminal?.response) {
      const error = new ActivationError(
        ActivationErrorCode.UnknownOutcome,
        'model stream ended without a terminal provider response',
        decision.activationId,
        decision.attempt,
      );
      const evidence = await modelStreamInterruptionEvidence({
        attempt: decision.attempt,
        partialChunks,
        partialUtf8Bytes,
        partialSha256: partialHash.digest('hex'),
      });
      await client.fail(activationRequest, decision, {
        errorCode: 'MODEL_STREAM_INTERRUPTED',
        errorData: failureRecord(error),
        retryable: policy === ActivationRecoveryPolicy.IdempotentRetry ||
          policy === ActivationRecoveryPolicy.DurableSteps,
        externalOutcomeCertainty: 'UNKNOWN',
        evidence: [...evidence, ...await stateEvidence(state)],
        latencyMs: Date.now() - started,
      });
      throw error;
    }
    const response = terminal.response;
    await client.complete(
      activationRequest,
      decision,
      encodeDurableModelResponse(response),
      {
        tokensIn: response.usage?.promptTokens ?? 0,
        tokensOut: response.usage?.completionTokens ?? 0,
        cachedTokens: response.usage?.cachedTokens,
        ...(response.usage?.webSearchRequests ? { webSearchRequests: response.usage.webSearchRequests } : {}),
        latencyMs: Date.now() - started,
        provider: this.providerName,
        model,
      },
      [...await modelTerminalEvidence(response), ...await stateEvidence(state)],
    );
    callback(terminal);
  }
}

async function runManagedPrompt(request: GenerateRequest): Promise<GenerateResponse> {
  const prompt = normalizePrompt(request);
  const manifestRequest = resolvePromptFromManifest(request, prompt);
  if (manifestRequest) {
    return await runManifestPrompt(manifestRequest);
  }

  const projectId = prompt.projectId || request.projectId || process.env.AGNT5_PROJECT_ID || process.env.AGNT5_PROJECT_REF;
  if (!projectId) {
    throw new ConfigurationError('Managed prompts require project context. Set projectId on the call or AGNT5_PROJECT_ID in the environment.');
  }
  const platformUrl = (prompt.platformUrl || request.platformUrl || process.env.AGNT5_PLATFORM_URL || process.env.AGNT5_CONTROL_PLANE_URL || 'https://api.agnt5.com').replace(/\/$/, '');
  const body: Record<string, unknown> = {
    variables: request.variables ?? prompt.variables ?? {},
  };
  const version = request.promptVersion || prompt.version;
  if (version) body.version_id = version;
  if (prompt.model) body.model = prompt.model;
  if (request.config?.temperature !== undefined) body.temperature = request.config.temperature;
  if (request.config?.maxOutputTokens !== undefined) body.max_tokens = request.config.maxOutputTokens;

  const apiKey = prompt.apiKey || request.apiKey || process.env.AGNT5_API_KEY;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    headers['X-API-KEY'] = apiKey;
  }

  const response = await fetch(`${platformUrl}/api/v1/projects/${projectId}/prompts/${prompt.id}/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: request.signal,
  });
  if (!response.ok) {
    throw new ConfigurationError(`Managed prompt request failed: ${response.status} ${await response.text()}`);
  }
  const payload = await response.json() as any;
  const data = payload.data ?? payload;
  return {
    id: data.id ?? '',
    model: data.model ?? request.model,
    text: data.content ?? '',
    usage: data.total_tokens !== undefined ? {
      promptTokens: data.prompt_tokens ?? 0,
      completionTokens: data.completion_tokens ?? 0,
      totalTokens: data.total_tokens ?? 0,
      cachedTokens: data.cached_tokens ?? 0,
      cacheCreationTokens: data.cache_creation_tokens ?? 0,
    } : undefined,
    finishReason: data.finish_reason,
    raw: JSON.stringify(data),
    citations: [],
  };
}

async function runManifestPrompt(request: GenerateRequest): Promise<GenerateResponse> {
  const { provider } = parseModelIdentifier(request.model);
  return await createPromptManifestLM(provider).generate({
    ...request,
    promptRef: undefined,
  });
}

function createPromptManifestLM(provider: string): LM {
  switch (provider) {
    case 'openai':
      return LM.openai();
    case 'anthropic':
      return LM.anthropic();
    case 'baseten':
      return LM.baseten();
    case 'groq':
      return LM.groq();
    case 'fireworks':
      return LM.fireworks();
    case 'openrouter':
      return LM.openrouter();
    case 'deepseek':
      return LM.deepseek();
    case 'google':
    case 'gemini':
      return LM.google();
    case 'mistral':
      return LM.mistral();
    case 'lepton':
      return LM.lepton();
    case 'ollama':
      return LM.ollama();
    case 'together':
      return LM.together();
    case 'xai':
      return LM.xai();
    case 'moonshot':
      return LM.moonshot();
    case 'huggingface':
    case 'hf':
      return LM.huggingface();
    case 'openai_chat':
      return LM.openaiChat();
    default:
      throw new ConfigurationError(`Unsupported prompt manifest model provider: ${provider}`);
  }
}

function normalizePrompt(request: GenerateRequest): Prompt {
  const prompt = request.prompt ?? request.promptRef;
  if (!prompt) {
    throw new ConfigurationError('prompt is required for managed prompt execution');
  }
  if (typeof prompt === 'string') {
    return { id: prompt };
  }
  return prompt;
}

function hasRuntimeLLMValues(llm: LLMRuntimeOptions | undefined): llm is LLMRuntimeOptions {
  if (
    llm &&
    (llm.model !== undefined ||
      llm.temperature !== undefined ||
      llm.maxOutputTokens !== undefined ||
      llm.topP !== undefined)
  ) {
    return true;
  }
  return false;
}

function runtimeLLMOptions(promptId?: string): LLMRuntimeOptions | undefined {
  const runtime = getCurrentContext()?.runtime;
  const promptLLM = promptId ? runtime?.prompts?.[promptId] : undefined;
  if (hasRuntimeLLMValues(promptLLM)) {
    return promptLLM;
  }
  const llm = runtime?.llm;
  if (hasRuntimeLLMValues(llm)) {
    return llm;
  }
  return undefined;
}

function mergePromptRuntimeOverride(prompt: Prompt | string, llm: LLMRuntimeOptions): Prompt {
  const normalized = typeof prompt === 'string' ? { id: prompt } : prompt;
  return {
    ...normalized,
    model: llm.model ?? normalized.model,
    temperature: llm.temperature ?? normalized.temperature,
    maxOutputTokens: llm.maxOutputTokens ?? normalized.maxOutputTokens,
    topP: llm.topP ?? normalized.topP,
  };
}

function applyRuntimeOverrides(request: GenerateRequest): GenerateRequest {
  if (request.__runtimeOverridesApplied) return request;
  const prompt = request.prompt ?? request.promptRef;
  const promptId = typeof prompt === 'string' ? prompt : prompt?.id;
  const llm = runtimeLLMOptions(promptId);
  if (!llm) return { ...request, __runtimeOverridesApplied: true };

  const config: GenerationConfig = { ...(request.config ?? {}) };
  if (llm.temperature !== undefined) config.temperature = llm.temperature;
  if (llm.maxOutputTokens !== undefined) config.maxOutputTokens = llm.maxOutputTokens;
  if (llm.topP !== undefined) config.topP = llm.topP;

  return {
    ...request,
    __runtimeOverridesApplied: true,
    model: llm.model ?? request.model,
    prompt: request.prompt
      ? mergePromptRuntimeOverride(request.prompt, llm)
      : request.prompt,
    promptRef: !request.prompt && request.promptRef
      ? mergePromptRuntimeOverride(request.promptRef, llm)
      : request.promptRef,
    config,
  };
}

// ============================================================================
// Helper functions
// ============================================================================

/**
 * Create a system message
 */
export function systemMessage(content: string): Message {
  return { role: 'system', content };
}

/**
 * Create a user message
 */
export function userMessage(content: Content): Message {
  return { role: 'user', content };
}

/**
 * Create an assistant message
 */
export function assistantMessage(content: Content): Message {
  return { role: 'assistant', content };
}

/**
 * Create a tool definition from a JSON schema
 */
export function createTool(
  name: string,
  description: string,
  parameters: JSONSchema
): ToolDefinition {
  return {
    name,
    description,
    parameters: JSON.stringify(parameters),
    strict: true,
  };
}

/**
 * Parse tool call arguments
 */
export function parseToolArguments<T = any>(toolCall: ToolCall): T {
  return JSON.parse(toolCall.arguments);
}

/**
 * Create a JSON schema response format
 */
export function jsonSchemaFormat(
  name: string,
  schema: JSONSchema,
  strict: boolean = true
): ResponseFormatOption {
  return {
    formatType: 'json_schema',
    schemaName: name,
    schema: JSON.stringify(schema),
    strict,
  };
}
