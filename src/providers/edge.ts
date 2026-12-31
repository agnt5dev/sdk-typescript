import { contentText, type Content, type ContentPart } from '../content.js';
import { claudeAcceptsEffort, claudeDefaultMaxTokens, claudeRejectsSamplingParams } from './model-caps.js';
import {
  claudeContentWithThinking,
  isReasoningRefusal,
  keepClaudeThinking,
  keepOpenAIReasoning,
  openAIItemsWithReasoning,
  warnReasoningRefused,
  withoutKeptReasoning,
} from './kept-reasoning.js';
import {
  checkMedia,
  dataUrl,
  defaultFilename,
  type CheckedFiles,
  type MediaProvider,
  type WireFile,
} from './media.js';
import { isOpenAIReasoningModel } from './openai-models.js';
import { toStrictJsonSchema } from './strict-schema.js';
import type {
  AnthropicConfig,
  AzureOpenAIConfig,
  BasetenConfig,
  BedrockConfig,
  Citation,
  DeepSeekConfig,
  FireworksConfig,
  GenerateRequest,
  GenerateResponse,
  GoogleConfig,
  GroqConfig,
  HuggingFaceConfig,
  LeptonConfig,
  MistralConfig,
  MoonshotConfig,
  OllamaConfig,
  OpenAIConfig,
  OpenAiChatConfig,
  OpenRouterConfig,
  PromptCache,
  StreamChunk,
  TogetherConfig,
  ToolCall,
  XaiConfig,
} from '../lm.js';

export type EdgeProviderName =
  | 'openai'
  | 'anthropic'
  | 'azure'
  | 'baseten'
  | 'bedrock'
  | 'groq'
  | 'fireworks'
  | 'openrouter'
  | 'deepseek'
  | 'google'
  | 'mistral'
  | 'lepton'
  | 'ollama'
  | 'together'
  | 'xai'
  | 'moonshot'
  | 'huggingface'
  | 'openai_chat';

export type EdgeProviderConfig =
  | OpenAIConfig
  | AnthropicConfig
  | AzureOpenAIConfig
  | BasetenConfig
  | BedrockConfig
  | GroqConfig
  | FireworksConfig
  | OpenRouterConfig
  | DeepSeekConfig
  | GoogleConfig
  | MistralConfig
  | LeptonConfig
  | OllamaConfig
  | TogetherConfig
  | XaiConfig
  | MoonshotConfig
  | HuggingFaceConfig
  | OpenAiChatConfig
  | undefined;

export interface EdgeLanguageModel {
  generate(request: GenerateRequest): Promise<GenerateResponse>;
  stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void>;
  createCache?(
    model: string,
    contents: string[],
    systemPrompt?: string,
    ttlSeconds?: number,
  ): Promise<string>;
  deleteCache?(name: string): Promise<void>;
}

type LooseConfig = Record<string, unknown>;
type JsonObject = Record<string, any>;

const CHAT_PROVIDER_DEFAULTS: Record<Exclude<
  EdgeProviderName,
  'openai' | 'anthropic' | 'azure' | 'bedrock' | 'google'
>, { baseUrl: string; apiKeyEnv?: string; preserveModel?: boolean; authScheme?: string }> = {
  baseten: {
    baseUrl: 'https://inference.baseten.co/v1',
    apiKeyEnv: 'BASETEN_API_KEY',
    authScheme: 'Api-Key',
  },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_API_KEY' },
  fireworks: { baseUrl: 'https://api.fireworks.ai/inference/v1', apiKeyEnv: 'FIREWORKS_API_KEY' },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    preserveModel: true,
  },
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
  mistral: { baseUrl: 'https://api.mistral.ai/v1', apiKeyEnv: 'MISTRAL_API_KEY' },
  lepton: { baseUrl: '', apiKeyEnv: 'LEPTON_API_KEY' },
  ollama: { baseUrl: 'http://localhost:11434/v1', apiKeyEnv: 'OLLAMA_API_KEY' },
  together: { baseUrl: 'https://api.together.ai/v1', apiKeyEnv: 'TOGETHER_API_KEY' },
  xai: { baseUrl: 'https://api.x.ai/v1', apiKeyEnv: 'XAI_API_KEY' },
  moonshot: { baseUrl: 'https://api.moonshot.ai/v1', apiKeyEnv: 'MOONSHOT_API_KEY' },
  huggingface: {
    baseUrl: 'https://router.huggingface.co/v1',
    apiKeyEnv: 'HUGGINGFACE_API_KEY',
    preserveModel: true,
  },
  openai_chat: { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' },
};

export function createEdgeLanguageModel(
  provider: EdgeProviderName,
  config: EdgeProviderConfig,
): EdgeLanguageModel {
  const loose = (config ?? {}) as LooseConfig;
  switch (provider) {
    case 'openai':
      return new OpenAIResponsesEdgeProvider(loose);
    case 'anthropic':
      return new AnthropicEdgeProvider(loose);
    case 'azure':
      return new AzureEdgeProvider(loose);
    case 'bedrock':
      return new BedrockEdgeProvider(loose);
    case 'google':
      return new GoogleEdgeProvider(loose);
    default:
      return new ChatCompletionsEdgeProvider(provider, loose, CHAT_PROVIDER_DEFAULTS[provider]);
  }
}

function env(name: string): string | undefined {
  const processEnv = (globalThis as any).process?.env as Record<string, string | undefined> | undefined;
  return processEnv?.[name];
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function required(value: string | undefined, description: string): string {
  if (!value) throw new Error(`${description} is required for edge-runtime LM requests`);
  return value;
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function modelWithoutProvider(model: string, provider: string): string {
  const prefix = `${provider}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

function parseParameters(value: string | undefined): JsonObject {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    throw new Error(`Invalid tool parameters JSON: ${(error as Error).message}`);
  }
}

function cacheConfig(request: GenerateRequest): PromptCache | undefined {
  const config = request.config as (GenerateRequest['config'] & { cache?: PromptCache }) | undefined;
  const cache = config?.cache;
  return cache && typeof cache === 'object' ? cache : undefined;
}

/**
 * A schema to send, rewritten into the form OpenAI's strict mode accepts when
 * it is strict and the endpoint enforces that form, as sdk-core does on the
 * native path.
 */
function requestSchema(schema: string | undefined, strict: boolean | undefined, rewriteStrict: boolean): JsonObject {
  const parsed = parseParameters(schema);
  return rewriteStrict && strict === true ? toStrictJsonSchema(parsed) : parsed;
}

function responseFormatForChat(request: GenerateRequest, rewriteStrict: boolean): JsonObject | undefined {
  const format = request.config?.responseFormat;
  if (!format || format.formatType === 'text') return undefined;
  if (format.formatType === 'json') return { type: 'json_object' };
  const strict = format.strict ?? true;
  return {
    type: 'json_schema',
    json_schema: {
      name: required(format.schemaName, 'responseFormat.schemaName'),
      schema: requestSchema(format.schema, strict, rewriteStrict),
      strict,
    },
  };
}

function chatPayload(
  request: GenerateRequest,
  model: string,
  stream: boolean,
  files: CheckedFiles = new Map(),
  /** OpenAI and Azure OpenAI enforce the strict-schema subset; compatible backends take schemas as given. */
  rewriteStrict = false,
): JsonObject {
  const messages = [
    ...(request.systemPrompt ? [{ role: 'system', content: request.systemPrompt }] : []),
    ...chatMessages(request.messages ?? [], files),
  ];
  const reasoningModel = isOpenAIReasoningModel(model);
  const tools = request.tools?.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      parameters: requestSchema(tool.parameters, tool.strict, rewriteStrict),
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    },
  }));
  const toolChoice = request.toolChoice && (
    request.toolChoice.choiceType === 'tool'
      ? { type: 'function', function: { name: required(request.toolChoice.toolName, 'toolChoice.toolName') } }
      : request.toolChoice.choiceType
  );
  return compact({
    model,
    messages,
    stream: stream || undefined,
    temperature: reasoningModel ? undefined : request.config?.temperature,
    top_p: reasoningModel ? undefined : request.config?.topP,
    max_tokens: reasoningModel ? undefined : nonZero(request.config?.maxOutputTokens),
    max_completion_tokens: reasoningModel ? nonZero(request.config?.maxOutputTokens) : undefined,
    user: request.userId,
    response_format: responseFormatForChat(request, rewriteStrict),
    tools: tools?.length ? tools : undefined,
    tool_choice: toolChoice,
  });
}

/** Chat Completions content parts, as sdk-core's `chat_parts` writes them. */
function chatPart(part: { text: string } | { file: WireFile }): JsonObject {
  if ('text' in part) return { type: 'text', text: part.text };
  const { file } = part;
  if (file.kind === 'image') return { type: 'image_url', image_url: { url: dataUrl(file) } };
  if (file.kind === 'audio') {
    return {
      type: 'input_audio',
      input_audio: { data: file.base64, format: file.mediaType === 'audio/wav' ? 'wav' : 'mp3' },
    };
  }
  return { type: 'file', file: { filename: defaultFilename(file), file_data: dataUrl(file) } };
}

function chatMessages(
  messages: NonNullable<GenerateRequest['messages']>,
  files: CheckedFiles,
): JsonObject[] {
  return messages.map(message => {
    if (message.toolCallId) {
      return compact({
        role: 'tool',
        content: plainContent(message.content),
        tool_call_id: message.toolCallId,
        name: message.name,
      });
    }
    if (message.toolCalls?.length) {
      return compact({
        role: message.role,
        content: plainContent(message.content),
        tool_calls: message.toolCalls.map(call => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments },
        })),
      });
    }
    return compact({
      role: message.role,
      content: mapParts(message.content, files, chatPart) ?? plainContent(message.content),
      tool_calls: message.toolCalls?.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      })),
    });
  });
}

function nonZero(value: number | undefined): number | undefined {
  return value && value > 0 ? value : undefined;
}

function compact(value: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

/**
 * A message's content as plain text: a part list's text parts joined by
 * newlines, as sdk-core folds a message that holds no file. Anything that
 * isn't a list passes through as it always did.
 */
function plainContent(content: Content): string {
  return Array.isArray(content) ? contentText(content) : content;
}

/**
 * Maps a message's parts with `map` when they hold a file, or returns
 * undefined, so string messages keep the exact request they sent before and
 * text-only parts go as plain text, as sdk-core sends them. Every file part
 * was read by `checkMedia`, which already refused anything the provider
 * can't take.
 */
function mapParts(
  content: Content,
  files: CheckedFiles,
  map: (part: { text: string } | { file: WireFile }) => JsonObject,
): JsonObject[] | undefined {
  if (!Array.isArray(content) || !content.some(part => part?.type === 'file')) return undefined;
  return content.map((part: ContentPart) => {
    if (part.type === 'text') return map({ text: part.text });
    const file = files.get(part);
    if (!file) throw new Error('file part was not checked before its request was built');
    return map({ file });
  });
}

async function apiError(response: Response, provider: string): Promise<Error> {
  const body = await response.text().catch(() => '');
  let message = body;
  try {
    const parsed = JSON.parse(body);
    message = parsed?.error?.message ?? parsed?.message ?? body;
  } catch {}
  return Object.assign(
    new Error(`${provider} API request failed (${response.status}): ${message || response.statusText}`),
    { status: response.status },
  );
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: JsonObject,
  provider: string,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await apiError(response, provider);
  return response;
}

interface SseEvent {
  event?: string;
  data: string;
}

async function* readSse(response: Response): AsyncGenerator<SseEvent> {
  if (!response.body) throw new Error('LM streaming response did not include a body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const takeEvents = function* (flush = false): Generator<SseEvent> {
    while (true) {
      const match = /\r?\n\r?\n/.exec(buffer);
      if (!match) break;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const parsed = parseSseBlock(block);
      if (parsed) yield parsed;
    }
    if (flush && buffer.trim()) {
      const parsed = parseSseBlock(buffer);
      buffer = '';
      if (parsed) yield parsed;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    yield* takeEvents();
  }
  buffer += decoder.decode();
  yield* takeEvents(true);
}

function parseSseBlock(block: string): SseEvent | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  return data.length ? { event, data: data.join('\n') } : undefined;
}

function usageFromChat(usage: JsonObject | undefined): GenerateResponse['usage'] {
  if (!usage) return undefined;
  return compact({
    promptTokens: usage.prompt_tokens,
    completionTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens,
  });
}

function responseFromChat(value: JsonObject): GenerateResponse {
  const choice = value.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const toolCalls = message.tool_calls?.map((tool: JsonObject, index: number) => ({
    id: tool.id ?? `call_${index}`,
    name: tool.function?.name ?? '',
    arguments: tool.function?.arguments ?? '',
  }));
  return compact({
    id: value.id ?? '',
    model: value.model ?? '',
    created: value.created,
    text: message.content ?? '',
    usage: usageFromChat(value.usage),
    finishReason: choice.finish_reason,
    toolCalls: toolCalls?.length ? toolCalls : undefined,
    raw: JSON.stringify(value),
  }) as GenerateResponse;
}

async function streamChatResponse(
  response: Response,
  callback: (chunk: StreamChunk) => void,
): Promise<void> {
  const state = {
    id: '',
    model: '',
    created: undefined as number | undefined,
    text: '',
    finishReason: undefined as string | undefined,
    usage: undefined as JsonObject | undefined,
    toolCalls: [] as Array<{ id?: string; name?: string; arguments: string }>,
  };

  for await (const event of readSse(response)) {
    if (event.data === '[DONE]') break;
    const chunk = JSON.parse(event.data) as JsonObject;
    state.id = chunk.id ?? state.id;
    state.model = chunk.model ?? state.model;
    state.created = chunk.created ?? state.created;
    state.usage = chunk.usage ?? state.usage;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    state.finishReason = choice.finish_reason ?? state.finishReason;
    const content = choice.delta?.content;
    if (typeof content === 'string' && content) {
      state.text += content;
      callback({ chunkType: 'delta', content });
    }
    for (const delta of choice.delta?.tool_calls ?? []) {
      const index = delta.index ?? 0;
      while (state.toolCalls.length <= index) state.toolCalls.push({ arguments: '' });
      const partial = state.toolCalls[index];
      partial.id = delta.id ?? partial.id;
      partial.name = delta.function?.name ?? partial.name;
      partial.arguments += delta.function?.arguments ?? '';
    }
  }

  const toolCalls = state.toolCalls
    .filter(call => call.name)
    .map((call, index) => ({
      id: call.id ?? `call_${index}`,
      name: call.name!,
      arguments: call.arguments,
    }));
  callback({
    chunkType: 'completed',
    response: compact({
      id: state.id,
      model: state.model,
      created: state.created,
      text: state.text,
      usage: usageFromChat(state.usage),
      finishReason: state.finishReason,
      toolCalls: toolCalls.length ? toolCalls : undefined,
    }) as GenerateResponse,
  });
}

/** Backends behind an OpenAI-compatible base URL, by host, as sdk-core and Go name them. */
const CHAT_PROVIDER_HOSTS: Array<[string, string]> = [
  ['api.openai.com', 'openai'],
  ['azure.com', 'azure-openai'],
  ['openrouter.ai', 'openrouter'],
  ['groq.com', 'groq'],
  ['deepseek.com', 'deepseek'],
  ['mistral.ai', 'mistral'],
  ['together.xyz', 'together'],
  ['api.x.ai', 'xai'],
  ['moonshot.ai', 'moonshot'],
  ['fireworks.ai', 'fireworks'],
  ['baseten.co', 'baseten'],
  ['huggingface.co', 'huggingface'],
  ['lepton.ai', 'lepton'],
  ['localhost:11434', 'ollama'],
];

/**
 * The short id errors give a Chat Completions backend, matching sdk-core's
 * `provider_id`: the host (with its port, when it has one) or a parent
 * domain of it, else `openai-compatible`.
 */
export function chatProviderId(baseUrl: string): string {
  let host = '';
  try {
    const url = new URL(baseUrl);
    host = url.hostname.toLowerCase() + (url.port ? `:${url.port}` : '');
  } catch {
    return 'openai-compatible';
  }
  const match = CHAT_PROVIDER_HOSTS.find(([suffix]) => host === suffix || host.endsWith(`.${suffix}`));
  return match ? match[1] : 'openai-compatible';
}

class ChatCompletionsEdgeProvider implements EdgeLanguageModel {
  constructor(
    private readonly provider: Exclude<
      EdgeProviderName,
      'openai' | 'anthropic' | 'azure' | 'bedrock' | 'google'
    >,
    private readonly config: LooseConfig,
    private readonly defaults: {
      baseUrl: string;
      apiKeyEnv?: string;
      preserveModel?: boolean;
      authScheme?: string;
    },
  ) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    const files = checkMedia(request, this.mediaProvider(), chatProviderId(this.mediaBaseUrl()));
    const response = await postJson(
      this.url(),
      this.headers(),
      chatPayload(request, this.model(request.model), false, files, this.isOpenAIApi()),
      this.provider,
      request.signal,
    );
    return responseFromChat(await response.json() as JsonObject);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    const files = checkMedia(request, this.mediaProvider(), chatProviderId(this.mediaBaseUrl()));
    const response = await postJson(
      this.url(),
      this.headers(),
      chatPayload(request, this.model(request.model), true, files, this.isOpenAIApi()),
      this.provider,
      request.signal,
    );
    await streamChatResponse(response, callback);
  }

  /**
   * Only OpenAI's own API takes file parts here, as in sdk-core: compatible
   * backends differ too much to send them blind.
   */
  private mediaProvider(): MediaProvider {
    return chatProviderId(this.mediaBaseUrl()) === 'openai' ? 'openai_chat' : 'unsupported';
  }

  /** Whether this is OpenAI's own API, the only Chat Completions backend whose strict schemas sdk-core rewrites. */
  private isOpenAIApi(): boolean {
    try {
      return new URL(this.mediaBaseUrl()).hostname === 'api.openai.com';
    } catch {
      return false;
    }
  }

  /** The base URL without `url()`'s required-check, so a check never fails on it first. */
  private mediaBaseUrl(): string {
    return stringValue(this.config.baseUrl) ?? env(`${this.provider.toUpperCase()}_BASE_URL`) ?? this.defaults.baseUrl;
  }

  private url(): string {
    const baseUrl = stringValue(this.config.baseUrl) ?? env(`${this.provider.toUpperCase()}_BASE_URL`) ?? this.defaults.baseUrl;
    return `${withoutTrailingSlash(required(baseUrl, `${this.provider} baseUrl`))}/chat/completions`;
  }

  private headers(): Record<string, string> {
    const apiKey = stringValue(this.config.apiKey) ?? (this.defaults.apiKeyEnv ? env(this.defaults.apiKeyEnv) : undefined);
    if (!apiKey && this.provider === 'ollama') return {};
    const authScheme = stringValue(this.config.authScheme) ?? this.defaults.authScheme ?? 'Bearer';
    const headers: Record<string, string> = {
      Authorization: `${authScheme} ${required(apiKey, `${this.provider} apiKey`)}`,
    };
    const organization = stringValue(this.config.organization);
    if (organization) headers['OpenAI-Organization'] = organization;
    return headers;
  }

  private model(model: string): string {
    return this.defaults.preserveModel ? model : modelWithoutProvider(model, this.provider);
  }
}

class AzureEdgeProvider implements EdgeLanguageModel {
  constructor(private readonly config: LooseConfig) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    checkMedia(request, 'unsupported', 'azure-openai');
    const response = await postJson(this.url(request.model), this.headers(), chatPayload(
      request,
      modelWithoutProvider(request.model, 'azure'),
      false,
      new Map(),
      true,
    ), 'azure', request.signal);
    return responseFromChat(await response.json() as JsonObject);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    checkMedia(request, 'unsupported', 'azure-openai');
    const response = await postJson(
      this.url(request.model),
      this.headers(),
      chatPayload(request, modelWithoutProvider(request.model, 'azure'), true, new Map(), true),
      'azure',
      request.signal,
    );
    await streamChatResponse(response, callback);
  }

  private azureDeploymentBase(model: string): string {
    const endpoint = withoutTrailingSlash(required(
      stringValue(this.config.endpoint),
      'Azure OpenAI endpoint',
    ));
    const deployment = encodeURIComponent(modelWithoutProvider(model, 'azure'));
    return `${endpoint}/openai/deployments/${deployment}`;
  }

  private url(model: string): string {
    const version = stringValue(this.config.apiVersion) ?? '2024-02-01';
    return `${this.azureDeploymentBase(model)}/chat/completions?api-version=${encodeURIComponent(version)}`;
  }

  private headers(): Record<string, string> {
    return {
      'api-key': required(
        stringValue(this.config.apiKey) ?? env('AZURE_OPENAI_API_KEY'),
        'Azure OpenAI apiKey',
      ),
    };
  }
}

class OpenAIResponsesEdgeProvider implements EdgeLanguageModel {
  constructor(private readonly config: LooseConfig) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    const files = checkMedia(request, 'openai_responses', 'openai');
    const response = await this.send(request, false, files);
    return responseFromOpenAI(await response.json() as JsonObject);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    const files = checkMedia(request, 'openai_responses', 'openai');
    const response = await this.send(request, true, files);
    let terminal: JsonObject | undefined;
    let text = '';
    let id = '';
    let model = '';
    let created: number | undefined;
    const partialTools = new Map<string, { id: string; name: string; arguments: string }>();

    for await (const event of readSse(response)) {
      if (event.data === '[DONE]') break;
      const value = JSON.parse(event.data) as JsonObject;
      const type = event.event ?? value.type;
      if (type === 'response.created') {
        const createdResponse = value.response ?? value;
        id = createdResponse.id ?? id;
        model = createdResponse.model ?? model;
        created = createdResponse.created_at ?? created;
      } else if (type === 'response.output_text.delta' && typeof value.delta === 'string') {
        text += value.delta;
        callback({ chunkType: 'delta', content: value.delta });
      } else if (type === 'response.function_call_arguments.delta') {
        const key = String(value.item_id ?? value.output_index ?? partialTools.size);
        const partial = partialTools.get(key) ?? { id: key, name: '', arguments: '' };
        partial.arguments += value.delta ?? '';
        partialTools.set(key, partial);
      } else if (type === 'response.function_call_arguments.done') {
        const key = String(value.item_id ?? value.output_index ?? partialTools.size);
        const partial = partialTools.get(key) ?? { id: key, name: '', arguments: '' };
        partial.id = value.call_id ?? partial.id;
        partial.name = value.name ?? partial.name;
        partial.arguments = value.arguments ?? partial.arguments;
        partialTools.set(key, partial);
      } else if (type === 'response.completed') {
        terminal = value.response ?? value;
      } else if (type === 'response.failed' || type === 'response.incomplete' || type === 'error') {
        const failure = value.response ?? value;
        throw new Error(failure.error?.message ?? failure.message ?? `OpenAI stream ${type}`);
      }
    }

    const completed = terminal
      ? responseFromOpenAI(terminal)
      : compact({
          id,
          model,
          created,
          text,
          finishReason: 'completed',
          toolCalls: Array.from(partialTools.values()).filter(tool => tool.name),
        }) as GenerateResponse;
    if (!completed.text && text) completed.text = text;
    callback({ chunkType: 'completed', response: completed });
  }

  /**
   * Sends the request, and sends it once more without the reasoning of
   * earlier steps if OpenAI refuses that, as when an endpoint in front of it
   * doesn't take reasoning items.
   */
  private async send(request: GenerateRequest, stream: boolean, files: CheckedFiles): Promise<Response> {
    const post = (body: JsonObject) => postJson(this.url(), this.headers(), body, 'openai', request.signal);
    try {
      return await post(this.payload(request, stream, files));
    } catch (error) {
      if (!isReasoningRefusal(error, ['reasoning', 'encrypted', "'rs_", "'include'"])) throw error;
      const without = withoutKeptReasoning('openai', request);
      if (!without && !isReasoningRefusal(error, ['encrypted', "'include'"])) throw error;
      warnReasoningRefused('openai', error);
      const { include: _include, ...body } = this.payload(without ?? request, stream, files);
      return post(body);
    }
  }

  private url(): string {
    const baseUrl = stringValue(this.config.baseUrl) ?? env('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1';
    return `${withoutTrailingSlash(baseUrl)}/responses`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${required(
        stringValue(this.config.apiKey) ?? env('OPENAI_API_KEY'),
        'OpenAI apiKey',
      )}`,
    };
    const organization = stringValue(this.config.organizationId) ?? env('OPENAI_ORGANIZATION');
    if (organization) headers['OpenAI-Organization'] = organization;
    return headers;
  }

  private payload(request: GenerateRequest, stream: boolean, files: CheckedFiles): JsonObject {
    const model = modelWithoutProvider(request.model, 'openai');
    const reasoningModel = isOpenAIReasoningModel(model);
    const tools = [
      ...(request.tools?.map(tool => compact({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: requestSchema(tool.parameters, tool.strict, true),
        strict: tool.strict,
      })) ?? []),
      ...(request.config?.builtInTools ?? [])
        .map(tool => {
          if (tool === 'web_search') return { type: 'web_search_preview' };
          if (tool === 'code_interpreter') return { type: 'code_interpreter' };
          if (tool === 'file_search') return { type: 'file_search' };
          return undefined;
        })
        .filter(Boolean),
    ];
    const format = request.config?.responseFormat;
    const textFormat = format && format.formatType !== 'text'
      ? {
          format: format.formatType === 'json'
            ? { type: 'json_object' }
            : {
                type: 'json_schema',
                name: required(format.schemaName, 'responseFormat.schemaName'),
                schema: requestSchema(format.schema, format.strict ?? true, true),
                strict: format.strict ?? true,
              },
        }
      : undefined;
    const toolChoice = request.toolChoice && (
      request.toolChoice.choiceType === 'tool'
        ? { type: 'function', name: required(request.toolChoice.toolName, 'toolChoice.toolName') }
        : request.toolChoice.choiceType
    );
    const cache = cacheConfig(request);
    const input = request.messages?.length
      ? openAIResponsesInput(request.messages, files)
      : request.systemPrompt ?? '';
    return compact({
      model,
      input,
      instructions: request.systemPrompt,
      store: Boolean(request.tools?.length),
      stream: stream || undefined,
      prompt_cache_key: cache?.key,
      prompt_cache_retention: cache?.retention,
      temperature: reasoningModel ? undefined : request.config?.temperature,
      top_p: reasoningModel ? undefined : request.config?.topP,
      max_output_tokens: nonZero(request.config?.maxOutputTokens),
      tools: tools.length ? tools : undefined,
      tool_choice: toolChoice,
      modalities: request.config?.modalities,
      reasoning: request.config?.reasoningEffort
        ? { effort: request.config.reasoningEffort }
        : undefined,
      text: textFormat,
      // Reasoning in a form that can be sent back whether or not OpenAI
      // stored the response.
      include: reasoningModel && request.tools?.length ? ['reasoning.encrypted_content'] : undefined,
    });
  }
}

/** Responses API input parts, as sdk-core's `input_parts` writes them. */
function openAIResponsesPart(part: { text: string } | { file: WireFile }): JsonObject {
  if ('text' in part) return { type: 'input_text', text: part.text };
  const { file } = part;
  if (file.kind === 'image') return { type: 'input_image', image_url: dataUrl(file) };
  // PDFs and any other document go as files; the API decides which types it reads.
  return { type: 'input_file', filename: defaultFilename(file), file_data: dataUrl(file) };
}

function openAIResponsesInput(
  messages: NonNullable<GenerateRequest['messages']>,
  files: CheckedFiles,
): JsonObject[] {
  const input: JsonObject[] = [];
  for (const message of messages) {
    if (message.toolCallId) {
      input.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: plainContent(message.content),
      });
      continue;
    }
    if (message.toolCalls?.length) {
      const text = plainContent(message.content);
      const items = openAIItemsWithReasoning(text, message.toolCalls);
      if (items) {
        input.push(...items);
        continue;
      }
      if (text) {
        input.push({ type: 'message', role: 'assistant', content: text });
      }
      input.push(...message.toolCalls.map(call => ({
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
      })));
      continue;
    }
    input.push({
      type: 'message',
      role: message.role,
      content: mapParts(message.content, files, openAIResponsesPart) ?? plainContent(message.content),
    });
  }
  return input;
}

function responseFromOpenAI(value: JsonObject): GenerateResponse {
  if (value.status && value.status !== 'completed') {
    throw new Error(value.error?.message ?? `OpenAI Responses API returned status '${value.status}'`);
  }
  const text = (value.output ?? [])
    .filter((item: JsonObject) => item.type === 'message')
    .flatMap((item: JsonObject) => item.content ?? [])
    .filter((content: JsonObject) => content.type === 'output_text' || content.type === 'text')
    .map((content: JsonObject) => content.text ?? '')
    .join('\n');
  const toolCalls: ToolCall[] = [];
  for (const item of value.output ?? []) {
    if (item.type === 'function_call') {
      toolCalls.push({ id: item.call_id ?? item.id ?? '', name: item.name ?? '', arguments: item.arguments ?? '' });
    } else if (item.type === 'web_search_call' || item.type === 'code_interpreter_call' || item.type === 'file_search_call') {
      const { id, type: _type, status: _status, ...argumentsValue } = item;
      toolCalls.push({
        id: id ?? '',
        name: item.type.replace(/_call$/, ''),
        arguments: JSON.stringify(argumentsValue),
      });
    }
  }
  const usage = value.usage;
  const webSearchRequests = new Set((value.output ?? [])
    .filter((item: JsonObject) => item.type === 'web_search_call' && (
      item.action?.type === 'search' || (item.action == null && item.status === 'completed')
    ))
    .map((item: JsonObject) => item.id)).size;
  const raw = JSON.stringify(value);
  return compact({
    id: value.id ?? '',
    model: value.model ?? '',
    created: value.created_at,
    text,
    usage: (usage || webSearchRequests > 0) ? compact({
      promptTokens: usage?.input_tokens,
      completionTokens: usage?.output_tokens,
      totalTokens: usage?.total_tokens,
      cachedTokens: usage?.input_tokens_details?.cached_tokens,
      webSearchRequests: webSearchRequests || undefined,
    }) : undefined,
    finishReason: value.status,
    toolCalls: toolCalls.length ? keepOpenAIReasoning(value.output ?? [], text, toolCalls, raw) : undefined,
    raw,
  }) as GenerateResponse;
}

/**
 * Adds a citation unless an identical one is already listed, as sdk-core
 * does: a model often cites the same passage more than once in one answer.
 */
function pushCitation(citations: Citation[], citation: Citation): void {
  const same = (other: Citation) => other.url === citation.url
    && other.title === citation.title
    && other.citedText === citation.citedText;
  if (!citations.some(same)) citations.push(citation);
}

/**
 * Reads one entry of an Anthropic text block's `citations`. Web search
 * citations carry a URL; document citations don't and are skipped.
 */
function addAnthropicCitation(citations: Citation[], entry: JsonObject | undefined): void {
  if (!entry || typeof entry.url !== 'string') return;
  pushCitation(citations, compact({
    url: entry.url,
    title: typeof entry.title === 'string' ? entry.title : undefined,
    citedText: typeof entry.cited_text === 'string' ? entry.cited_text : undefined,
  }) as Citation);
}

/**
 * Reads Google Search grounding sources from a Gemini candidate. Each `uri`
 * is a vertexaisearch.cloud.google.com redirect to the page, and `title` is
 * usually its domain. Gemini sends no quoted text for a chunk.
 */
function addGoogleCitations(citations: Citation[], candidate: JsonObject | undefined): void {
  for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
    const web = chunk?.web;
    if (!web || typeof web.uri !== 'string') continue;
    pushCitation(citations, compact({
      url: web.uri,
      title: typeof web.title === 'string' ? web.title : undefined,
    }) as Citation);
  }
}

class AnthropicEdgeProvider implements EdgeLanguageModel {
  constructor(private readonly config: LooseConfig) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    const files = checkMedia(request, 'anthropic', 'anthropic');
    const response = await this.send(request, false, files);
    return responseFromAnthropic(await response.json() as JsonObject);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    const files = checkMedia(request, 'anthropic', 'anthropic');
    const response = await this.send(request, true, files);
    const state = {
      id: '', model: modelWithoutProvider(request.model, 'anthropic'), text: '',
      finishReason: undefined as string | undefined,
      promptTokens: undefined as number | undefined,
      completionTokens: undefined as number | undefined,
      cachedTokens: undefined as number | undefined,
      cacheCreationTokens: undefined as number | undefined,
      webSearchRequests: undefined as number | undefined,
      tools: new Map<number, { id: string; name: string; arguments: string }>(),
      blocks: new Map<number, JsonObject>(),
      citations: [] as Citation[],
    };
    for await (const event of readSse(response)) {
      const value = JSON.parse(event.data) as JsonObject;
      const type = event.event ?? value.type;
      if (type === 'error') throw new Error(value.error?.message ?? 'Anthropic streaming request failed');
      if (type === 'content_block_start' && value.content_block) {
        state.blocks.set(value.index ?? 0, { ...value.content_block });
      } else if (type === 'content_block_delta') {
        const block = state.blocks.get(value.index ?? 0);
        for (const field of ['text', 'thinking', 'signature']) {
          if (block && typeof value.delta?.[field] === 'string') {
            block[field] = (block[field] ?? '') + value.delta[field];
          }
        }
      }
      if (type === 'message_start') {
        state.id = value.message?.id ?? state.id;
        state.model = value.message?.model ?? state.model;
        state.promptTokens = value.message?.usage?.input_tokens;
        state.cachedTokens = value.message?.usage?.cache_read_input_tokens;
        state.cacheCreationTokens = value.message?.usage?.cache_creation_input_tokens;
        state.webSearchRequests = value.message?.usage?.server_tool_use?.web_search_requests;
      } else if (type === 'content_block_start' && value.content_block?.type === 'tool_use') {
        state.tools.set(value.index ?? 0, {
          id: value.content_block.id ?? `call_${value.index ?? 0}`,
          name: value.content_block.name ?? '',
          arguments: value.content_block.input && Object.keys(value.content_block.input).length
            ? JSON.stringify(value.content_block.input)
            : '',
        });
      } else if (type === 'content_block_delta') {
        if (value.delta?.type === 'text_delta' && value.delta.text) {
          state.text += value.delta.text;
          callback({ chunkType: 'delta', content: value.delta.text });
        } else if (value.delta?.type === 'citations_delta') {
          // Each citation arrives as its own delta beside the text it supports.
          addAnthropicCitation(state.citations, value.delta.citation);
        } else if (value.delta?.type === 'input_json_delta') {
          const index = value.index ?? 0;
          const tool = state.tools.get(index) ?? { id: `call_${index}`, name: '', arguments: '' };
          tool.arguments += value.delta.partial_json ?? '';
          state.tools.set(index, tool);
        }
      } else if (type === 'message_delta') {
        state.finishReason = value.delta?.stop_reason ?? state.finishReason;
        state.completionTokens = value.usage?.output_tokens ?? state.completionTokens;
        state.webSearchRequests = value.usage?.server_tool_use?.web_search_requests ?? state.webSearchRequests;
      }
    }
    const usage = compact({
      promptTokens: state.promptTokens,
      completionTokens: state.completionTokens,
      totalTokens: state.promptTokens !== undefined && state.completionTokens !== undefined
        ? state.promptTokens + state.completionTokens
        : undefined,
      cachedTokens: state.cachedTokens,
      cacheCreationTokens: state.cacheCreationTokens,
      webSearchRequests: state.webSearchRequests,
    });
    callback({
      chunkType: 'completed',
      response: compact({
        id: state.id,
        model: state.model,
        text: state.text,
        usage: Object.keys(usage).length ? usage : undefined,
        finishReason: state.finishReason,
        toolCalls: state.tools.size
          ? keepClaudeThinking(Array.from(state.blocks.values()), state.text, Array.from(state.tools.values()))
          : undefined,
        citations: state.citations.length ? state.citations : undefined,
      }) as GenerateResponse,
    });
  }

  /**
   * Sends the request, and sends it once more without the thinking of
   * earlier steps if Claude refuses that. It does when the conversation
   * before a thinking block changed, as when old messages are trimmed.
   */
  private async send(request: GenerateRequest, stream: boolean, files: CheckedFiles): Promise<Response> {
    const post = (body: JsonObject) => postJson(this.url(), this.headers(), body, 'anthropic', request.signal);
    try {
      return await post(this.payload(request, stream, files));
    } catch (error) {
      const without = isReasoningRefusal(error, ['thinking'])
        ? withoutKeptReasoning('anthropic', request)
        : undefined;
      if (!without) throw error;
      warnReasoningRefused('anthropic', error);
      return post(this.payload(without, stream, files));
    }
  }

  private url(): string {
    const baseUrl = stringValue(this.config.baseUrl) ?? env('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com';
    return `${withoutTrailingSlash(baseUrl)}/v1/messages`;
  }

  private headers(): Record<string, string> {
    return {
      'x-api-key': required(stringValue(this.config.apiKey) ?? env('ANTHROPIC_API_KEY'), 'Anthropic apiKey'),
      'anthropic-version': '2023-06-01',
    };
  }

  private payload(request: GenerateRequest, stream: boolean, files: CheckedFiles): JsonObject {
    const cache = cacheConfig(request);
    const system = request.systemPrompt && cache?.enabled
      ? [{
          type: 'text',
          text: request.systemPrompt,
          cache_control: compact({ type: 'ephemeral', ttl: cache.ttl }),
        }]
      : request.systemPrompt;
    const tools = [
      ...(request.tools?.map(tool => compact({
        name: tool.name,
        description: tool.description,
        input_schema: parseParameters(tool.parameters),
      })) ?? []),
      ...(request.config?.builtInTools ?? []).flatMap(tool => {
        // Called directly, not through dynamic filtering: with filtering,
        // Claude searches from code execution and answers without citations.
        if (tool === 'web_search') {
          return [{ type: 'web_search_20260209', name: 'web_search', allowed_callers: ['direct'] }];
        }
        if (tool === 'web_fetch') return [{ type: 'web_fetch_20260209', name: 'web_fetch' }];
        return [];
      }),
    ];
    const toolChoice = request.toolChoice && (
      request.toolChoice.choiceType === 'tool'
        ? { type: 'tool', name: required(request.toolChoice.toolName, 'toolChoice.toolName') }
        : request.toolChoice.choiceType === 'none'
          ? undefined
          : { type: request.toolChoice.choiceType }
    );
    const rejectsSampling = claudeRejectsSamplingParams(request.model);
    return compact({
      model: modelWithoutProvider(request.model, 'anthropic'),
      system,
      messages: anthropicMessages(request.messages ?? [], files),
      max_tokens: request.config?.maxOutputTokens ?? claudeDefaultMaxTokens(request.model),
      // Claude after Opus 4.6 / Sonnet 4.6 rejects sampling parameters (AGNT5-1403).
      temperature: rejectsSampling ? undefined : request.config?.temperature,
      top_p: rejectsSampling ? undefined : request.config?.topP,
      tools: tools.length ? tools : undefined,
      tool_choice: toolChoice,
      output_config: claudeOutputConfig(request),
      stream: stream || undefined,
    });
  }
}

/**
 * The effort to ask Claude for, or undefined when the model takes no such
 * setting. Claude has no level under `low`, so the lower ones ask for that.
 */
function claudeOutputConfig(request: GenerateRequest): JsonObject | undefined {
  const effort = request.config?.reasoningEffort;
  if (!effort || !claudeAcceptsEffort(request.model)) return undefined;
  return { effort: effort === 'none' || effort === 'minimal' ? 'low' : effort };
}

/** Anthropic content blocks, as sdk-core's `ContentBlock::from_part` writes them. */
function anthropicBlock(part: { text: string } | { file: WireFile }): JsonObject {
  if ('text' in part) return { type: 'text', text: part.text };
  const { file } = part;
  const source = { type: 'base64', media_type: file.mediaType, data: file.base64 };
  // PDFs and other documents; Anthropic decides which types it reads.
  return { type: file.kind === 'image' ? 'image' : 'document', source };
}

function anthropicMessages(
  messages: NonNullable<GenerateRequest['messages']>,
  files: CheckedFiles,
): JsonObject[] {
  return messages.map(message => {
    if (message.toolCallId) {
      return {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: message.toolCallId,
          content: plainContent(message.content),
        }],
      };
    }
    if (message.toolCalls?.length) {
      const text = plainContent(message.content);
      const toolUse = (call: ToolCall): JsonObject => ({
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: parseJsonObject(call.arguments),
      });
      return {
        role: 'assistant',
        content: claudeContentWithThinking(text, message.toolCalls, toolUse) ?? [
          ...(text ? [{ type: 'text', text }] : []),
          ...message.toolCalls.map(toolUse),
        ],
      };
    }
    return {
      role: message.role,
      // sdk-core sends folded text parts as one text block, as it sends
      // every string; a string here keeps the plain string it always sent.
      content: mapParts(message.content, files, anthropicBlock)
        ?? (Array.isArray(message.content)
          ? [{ type: 'text', text: plainContent(message.content) }]
          : message.content),
    };
  });
}

function responseFromAnthropic(value: JsonObject): GenerateResponse {
  const text = (value.content ?? [])
    .filter((block: JsonObject) => block.type === 'text')
    .map((block: JsonObject) => block.text ?? '')
    .join('');
  const citations: Citation[] = [];
  for (const block of value.content ?? []) {
    if (block.type !== 'text') continue;
    for (const entry of block.citations ?? []) addAnthropicCitation(citations, entry);
  }
  const toolCalls = (value.content ?? [])
    .filter((block: JsonObject) => block.type === 'tool_use')
    .map((block: JsonObject, index: number) => ({
      id: block.id ?? `call_${index}`,
      name: block.name ?? '',
      arguments: JSON.stringify(block.input ?? {}),
    }));
  const usage = value.usage;
  const raw = JSON.stringify(value);
  return compact({
    id: value.id ?? '',
    model: value.model ?? '',
    text,
    usage: usage && compact({
      promptTokens: usage.input_tokens,
      completionTokens: usage.output_tokens,
      totalTokens: typeof usage.input_tokens === 'number' && typeof usage.output_tokens === 'number'
        ? usage.input_tokens + usage.output_tokens
        : undefined,
      cachedTokens: usage.cache_read_input_tokens,
      cacheCreationTokens: usage.cache_creation_input_tokens,
      webSearchRequests: usage.server_tool_use?.web_search_requests,
    }),
    finishReason: value.stop_reason,
    toolCalls: toolCalls.length ? keepClaudeThinking(value.content, text, toolCalls, raw) : undefined,
    citations: citations.length ? citations : undefined,
    raw,
  }) as GenerateResponse;
}

class GoogleEdgeProvider implements EdgeLanguageModel {
  constructor(private readonly config: LooseConfig) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    const files = checkMedia(request, 'google', 'google');
    const model = modelWithoutProvider(modelWithoutProvider(request.model, 'gemini'), 'google');
    const response = await postJson(this.modelUrl(model, 'generateContent'), {}, this.payload(request, files), 'google', request.signal);
    return responseFromGoogle(await response.json() as JsonObject, model);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    const files = checkMedia(request, 'google', 'google');
    const model = modelWithoutProvider(modelWithoutProvider(request.model, 'gemini'), 'google');
    const response = await postJson(this.modelUrl(model, 'streamGenerateContent', true), {}, this.payload(request, files), 'google', request.signal);
    let text = '';
    let finishReason: string | undefined;
    let usage: JsonObject | undefined;
    const toolCalls: ToolCall[] = [];
    const searchQueries = new Set<string>();
    // Grounding metadata can repeat across chunks.
    const citations: Citation[] = [];
    for await (const event of readSse(response)) {
      const value = JSON.parse(event.data) as JsonObject;
      const candidate = value.candidates?.[0];
      addGoogleCitations(citations, candidate);
      addGoogleSearchQueries(searchQueries, candidate);
      for (const part of candidate?.content?.parts ?? []) {
        if (typeof part.text === 'string' && part.text) {
          text += part.text;
          callback({ chunkType: 'delta', content: part.text });
        }
        if (part.functionCall) {
          toolCalls.push({
            id: part.functionCall.id ?? `call_${toolCalls.length}`,
            name: part.functionCall.name ?? '',
            arguments: JSON.stringify(part.functionCall.args ?? {}),
            providerData: part.thoughtSignature
              ? { google: { thought_signature: part.thoughtSignature } }
              : undefined,
          });
        }
      }
      finishReason = candidate?.finishReason ?? finishReason;
      usage = value.usageMetadata ?? usage;
    }
    callback({
      chunkType: 'completed',
      response: compact({
        id: '',
        model,
        text,
        usage: usageFromGoogle(usage, searchQueries.size, model),
        finishReason,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        citations: citations.length ? citations : undefined,
      }) as GenerateResponse,
    });
  }

  async createCache(
    model: string,
    contents: string[],
    systemPrompt?: string,
    ttlSeconds?: number,
  ): Promise<string> {
    const normalized = modelWithoutProvider(modelWithoutProvider(model, 'gemini'), 'google');
    const response = await postJson(`${this.baseUrl()}/cachedContents?key=${encodeURIComponent(this.apiKey())}`, {}, compact({
      model: `models/${normalized}`,
      contents: [{ role: 'user', parts: contents.map(text => ({ text })) }],
      systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
      ttl: ttlSeconds ? `${ttlSeconds}s` : undefined,
    }), 'google');
    const value = await response.json() as JsonObject;
    return required(value.name, 'Google cached content name');
  }

  async deleteCache(name: string): Promise<void> {
    const normalized = name.startsWith('cachedContents/') ? name : `cachedContents/${name}`;
    const response = await fetch(`${this.baseUrl()}/${normalized}?key=${encodeURIComponent(this.apiKey())}`, {
      method: 'DELETE',
    });
    if (!response.ok) throw await apiError(response, 'google');
  }

  private payload(request: GenerateRequest, files: CheckedFiles): JsonObject {
    const tools = request.tools?.map(tool => compact({
      name: tool.name,
      description: tool.description,
      parameters: parseParameters(tool.parameters),
    }));
    const toolChoice = request.toolChoice;
    const mode = toolChoice?.choiceType === 'none'
      ? 'NONE'
      : toolChoice?.choiceType === 'tool'
        ? 'ANY'
        : 'AUTO';
    const responseFormat = request.config?.responseFormat;
    const generationConfig = compact({
      temperature: request.config?.temperature,
      topP: request.config?.topP,
      maxOutputTokens: nonZero(request.config?.maxOutputTokens),
      responseMimeType: responseFormat?.formatType === 'json' || responseFormat?.formatType === 'json_schema'
        ? 'application/json'
        : undefined,
      responseJsonSchema: responseFormat?.formatType === 'json_schema'
        ? parseParameters(responseFormat.schema)
        : undefined,
      thinkingConfig: request.config?.reasoningEffort
        ? { thinkingLevel: request.config.reasoningEffort }
        : undefined,
    });
    const cache = cacheConfig(request);
    return compact({
      systemInstruction: request.systemPrompt ? { parts: [{ text: request.systemPrompt }] } : undefined,
      contents: googleContents(request.messages ?? [], files),
      tools: tools?.length || request.config?.builtInTools?.includes('web_search')
        ? [
            ...(tools?.length ? [{ functionDeclarations: tools }] : []),
            ...(request.config?.builtInTools?.includes('web_search') ? [{ google_search: {} }] : []),
          ]
        : undefined,
      toolConfig: toolChoice ? {
        functionCallingConfig: compact({
          mode,
          allowedFunctionNames: toolChoice.choiceType === 'tool' && toolChoice.toolName
            ? [toolChoice.toolName]
            : undefined,
        }),
      } : undefined,
      generationConfig: Object.keys(generationConfig).length ? generationConfig : undefined,
      cachedContent: cache?.resource,
    });
  }

  private modelUrl(model: string, operation: string, sse = false): string {
    const suffix = sse ? '&alt=sse' : '';
    return `${this.baseUrl()}/models/${encodeURIComponent(model)}:${operation}?key=${encodeURIComponent(this.apiKey())}${suffix}`;
  }

  private baseUrl(): string {
    return withoutTrailingSlash(
      stringValue(this.config.baseUrl) ?? env('GOOGLE_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta',
    );
  }

  private apiKey(): string {
    return required(
      stringValue(this.config.apiKey) ?? env('GOOGLE_API_KEY') ?? env('GEMINI_API_KEY'),
      'Google apiKey',
    );
  }
}

function responseFromGoogle(value: JsonObject, model: string): GenerateResponse {
  const candidate = value.candidates?.[0] ?? {};
  const parts = candidate.content?.parts ?? [];
  const text = parts.filter((part: JsonObject) => typeof part.text === 'string').map((part: JsonObject) => part.text).join('');
  const toolCalls = parts
    .filter((part: JsonObject) => part.functionCall)
    .map((part: JsonObject, index: number) => ({
      id: part.functionCall.id ?? `call_${index}`,
      name: part.functionCall.name ?? '',
      arguments: JSON.stringify(part.functionCall.args ?? {}),
      providerData: part.thoughtSignature
        ? { google: { thought_signature: part.thoughtSignature } }
        : undefined,
    }));
  const citations: Citation[] = [];
  addGoogleCitations(citations, candidate);
  const searchQueries = new Set<string>();
  addGoogleSearchQueries(searchQueries, candidate);
  return compact({
    id: value.responseId ?? '',
    model: value.modelVersion ?? model,
    text,
    usage: usageFromGoogle(value.usageMetadata, searchQueries.size, value.modelVersion ?? model),
    finishReason: candidate.finishReason,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    citations: citations.length ? citations : undefined,
    raw: JSON.stringify(value),
  }) as GenerateResponse;
}

/**
 * Gemini parts, as sdk-core's `GeminiPart::from_content_part` writes them.
 * Gemini's `fileData` takes only Google-hosted URIs, so files go inline.
 */
function googlePart(part: { text: string } | { file: WireFile }): JsonObject {
  if ('text' in part) return { text: part.text };
  return { inlineData: { mimeType: part.file.mediaType, data: part.file.base64 } };
}

function googleContents(
  messages: NonNullable<GenerateRequest['messages']>,
  files: CheckedFiles,
): JsonObject[] {
  const toolCallNames = new Map<string, string>();
  return messages.map(message => {
    if (message.toolCallId) {
      return {
        role: 'user',
        parts: [{
          functionResponse: {
            name: message.name ?? toolCallNames.get(message.toolCallId) ?? message.toolCallId,
            response: googleFunctionResponse(plainContent(message.content)),
            id: message.toolCallId,
          },
        }],
      };
    }

    if (message.toolCalls?.length) {
      const text = plainContent(message.content);
      const parts: JsonObject[] = text ? [{ text }] : [];
      for (const call of message.toolCalls) {
        toolCallNames.set(call.id, call.name);
        const providerData = typeof call.providerData === 'string'
          ? parseJsonObject(call.providerData)
          : call.providerData as JsonObject | undefined;
        const signature = providerData?.google?.thought_signature;
        parts.push(compact({
          functionCall: {
            id: call.id,
            name: call.name,
            args: parseJsonObject(call.arguments),
          },
          thoughtSignature: signature,
        }));
      }
      return { role: 'model', parts };
    }

    return {
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: mapParts(message.content, files, googlePart) ?? [{ text: plainContent(message.content) }],
    };
  });
}

function googleFunctionResponse(content: string): JsonObject {
  try {
    const value = JSON.parse(content);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value
      : { result: value };
  } catch {
    return { result: content };
  }
}

function parseJsonObject(value: string): JsonObject {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function addGoogleSearchQueries(queries: Set<string>, candidate: JsonObject | undefined): void {
  for (const query of candidate?.groundingMetadata?.webSearchQueries ?? []) {
    if (typeof query === 'string' && query.trim()) queries.add(query);
  }
}

function usageFromGoogle(usage: JsonObject | undefined, queryCount: number, model: string): GenerateResponse['usage'] {
  const webSearchRequests = model.split('/').pop()?.startsWith('gemini-2') ? Math.min(queryCount, 1) : queryCount;
  if (!usage && !webSearchRequests) return undefined;
  return compact({
    promptTokens: usage?.promptTokenCount,
    completionTokens: usage?.candidatesTokenCount,
    totalTokens: usage?.totalTokenCount,
    cachedTokens: usage?.cachedContentTokenCount,
    webSearchRequests: webSearchRequests || undefined,
  });
}

class BedrockEdgeProvider implements EdgeLanguageModel {
  constructor(private readonly config: LooseConfig) {}

  async generate(request: GenerateRequest): Promise<GenerateResponse> {
    checkMedia(request, 'unsupported', 'bedrock');
    const { region, model } = this.target(request.model);
    const body = compact({
      system: request.systemPrompt ? [{ text: request.systemPrompt }] : undefined,
      messages: bedrockMessages(request.messages ?? []),
      inferenceConfig: compact({
        maxTokens: nonZero(request.config?.maxOutputTokens),
        temperature: request.config?.temperature,
        topP: request.config?.topP,
      }),
      toolConfig: request.tools?.length ? compact({
        tools: request.tools.map(tool => ({
          toolSpec: compact({
            name: tool.name,
            description: tool.description,
            inputSchema: { json: parseParameters(tool.parameters) },
          }),
        })),
        toolChoice: bedrockToolChoice(request),
      }) : undefined,
    });
    const url = `${this.endpoint(region)}/model/${encodeURIComponent(model)}/converse`;
    const serialized = JSON.stringify(body);
    const headers = await this.signedHeaders(url, serialized, region);
    const response = await fetch(url, { method: 'POST', headers, body: serialized, signal: request.signal });
    if (!response.ok) throw await apiError(response, 'bedrock');
    return responseFromBedrock(await response.json() as JsonObject, model);
  }

  async stream(request: GenerateRequest, callback: (chunk: StreamChunk) => void): Promise<void> {
    // Bedrock's ConverseStream body uses AWS event-stream framing rather than
    // SSE. Preserve the SDK streaming contract on isolates by using Converse
    // and emitting its accepted final as one delta plus the terminal response.
    const response = await this.generate(request);
    if (response.text) callback({ chunkType: 'delta', content: response.text });
    callback({ chunkType: 'completed', response });
  }

  private endpoint(region: string): string {
    return `https://bedrock-runtime.${region}.amazonaws.com`;
  }

  private target(modelIdentifier: string): { region: string; model: string } {
    const rest = modelWithoutProvider(modelIdentifier, 'bedrock');
    const separator = rest.indexOf('/');
    if (separator > 0) {
      const candidateRegion = rest.slice(0, separator);
      if (/^[a-z]{2}(?:-[a-z0-9]+)+-\d$/.test(candidateRegion)) {
        return { region: candidateRegion, model: required(rest.slice(separator + 1), 'Bedrock model') };
      }
    }
    return {
      region: required(
        stringValue(this.config.region) ?? env('AWS_REGION') ?? env('AWS_DEFAULT_REGION'),
        'AWS region',
      ),
      model: required(rest, 'Bedrock model'),
    };
  }

  private async signedHeaders(
    urlString: string,
    body: string,
    region: string,
  ): Promise<Record<string, string>> {
    const accessKey = required(stringValue(this.config.accessKeyId) ?? env('AWS_ACCESS_KEY_ID'), 'AWS accessKeyId');
    const secretKey = required(stringValue(this.config.secretAccessKey) ?? env('AWS_SECRET_ACCESS_KEY'), 'AWS secretAccessKey');
    const sessionToken = stringValue(this.config.sessionToken) ?? env('AWS_SESSION_TOKEN');
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const service = 'bedrock';
    const url = new URL(urlString);
    const canonicalHeaders = [
      `content-type:application/json`,
      `host:${url.host}`,
      `x-amz-date:${amzDate}`,
      ...(sessionToken ? [`x-amz-security-token:${sessionToken}`] : []),
    ].join('\n') + '\n';
    const signedHeaders = ['content-type', 'host', 'x-amz-date', ...(sessionToken ? ['x-amz-security-token'] : [])].join(';');
    const canonicalRequest = [
      'POST',
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      await sha256Hex(body),
    ].join('\n');
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
    const dateKey = await hmac(new TextEncoder().encode(`AWS4${secretKey}`), dateStamp);
    const regionKey = await hmac(dateKey, region);
    const serviceKey = await hmac(regionKey, service);
    const signingKey = await hmac(serviceKey, 'aws4_request');
    const signature = toHex(await hmac(signingKey, stringToSign));
    return {
      'Content-Type': 'application/json',
      'X-Amz-Date': amzDate,
      ...(sessionToken ? { 'X-Amz-Security-Token': sessionToken } : {}),
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }
}

function bedrockMessages(messages: NonNullable<GenerateRequest['messages']>): JsonObject[] {
  return messages.map(message => {
    if (message.toolCallId) {
      return {
        role: 'user',
        content: [{
          toolResult: {
            toolUseId: message.toolCallId,
            content: [{ json: googleFunctionResponse(plainContent(message.content)) }],
          },
        }],
      };
    }
    if (message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: [
          ...(plainContent(message.content) ? [{ text: plainContent(message.content) }] : []),
          ...message.toolCalls.map(call => ({
            toolUse: {
              toolUseId: call.id,
              name: call.name,
              input: parseJsonObject(call.arguments),
            },
          })),
        ],
      };
    }
    return {
      role: message.role === 'assistant' ? 'assistant' : 'user',
      content: [{ text: plainContent(message.content) }],
    };
  });
}

function bedrockToolChoice(request: GenerateRequest): JsonObject | undefined {
  const choice = request.toolChoice;
  if (!choice) return undefined;
  if (choice.choiceType === 'none') return undefined;
  if (choice.choiceType === 'auto') return { auto: {} };
  return { tool: { name: required(choice.toolName, 'toolChoice.toolName') } };
}

function responseFromBedrock(value: JsonObject, model: string): GenerateResponse {
  const content = value.output?.message?.content ?? [];
  const text = content.filter((block: JsonObject) => typeof block.text === 'string').map((block: JsonObject) => block.text).join('');
  const toolCalls = content
    .filter((block: JsonObject) => block.toolUse)
    .map((block: JsonObject, index: number) => ({
      id: block.toolUse.toolUseId ?? `call_${index}`,
      name: block.toolUse.name ?? '',
      arguments: JSON.stringify(block.toolUse.input ?? {}),
    }));
  const usage = value.usage;
  return compact({
    id: value.$metadata?.requestId ?? '',
    model,
    text,
    usage: usage && compact({
      promptTokens: usage.inputTokens,
      completionTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    }),
    finishReason: value.stopReason,
    toolCalls: toolCalls.length ? toolCalls : undefined,
    raw: JSON.stringify(value),
  }) as GenerateResponse;
}

async function sha256Hex(value: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}

async function hmac(key: Uint8Array, value: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(value)));
}

function toHex(value: Uint8Array): string {
  return Array.from(value, byte => byte.toString(16).padStart(2, '0')).join('');
}
