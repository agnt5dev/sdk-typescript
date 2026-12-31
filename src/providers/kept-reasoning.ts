import type { GenerateRequest, ToolCall } from '../lm.js';

/**
 * Keeps a model's reasoning between the steps of a tool loop, as sdk-core's
 * `lm::kept_reasoning` does for the native worker.
 *
 * Claude and OpenAI return the reasoning behind a tool call as opaque blocks
 * and expect them back, unchanged and in place, with the call's result. The
 * blocks travel in the first tool call's `providerData` as the reply's
 * ordered layout. Calls are named by id there, so their arguments aren't
 * stored twice.
 */

type JsonObject = Record<string, any>;
type KeepingProvider = 'anthropic' | 'openai';

/**
 * The runtime refuses a recorded model result over 256 KiB. Reasoning is kept
 * only while the reply stays clear of that, so it can't fail a run that
 * worked without it.
 */
const MAX_REPLY_BYTES = 224 * 1024;

function withLayout(
  provider: KeepingProvider,
  layout: JsonObject[],
  text: string,
  toolCalls: ToolCall[],
  raw: string | undefined,
): ToolCall[] {
  // `raw` is the provider's whole response, recorded beside the calls when the
  // reply has one, so the reasoning is in the record twice. The text counts
  // twice because a structured reply is recorded with its parsed object too.
  const reply = JSON.stringify([layout, text, text, toolCalls.map(call => call.arguments), raw ?? '']);
  const bytes = new TextEncoder().encode(reply).byteLength;
  if (bytes > MAX_REPLY_BYTES) {
    console.warn(
      `The ${provider} model's reasoning is too large to record (${bytes} bytes with its reply; `
      + `the limit is ${MAX_REPLY_BYTES}), so the next step goes without it`,
    );
    return toolCalls;
  }
  return toolCalls.map((call, index) => (
    index === 0 ? { ...call, providerData: { [provider]: { layout } } } : call
  ));
}

function readProviderData(value: unknown): JsonObject | undefined {
  if (typeof value !== 'string') return value as JsonObject | undefined;
  try {
    return JSON.parse(value);
  } catch {
    // Another provider's state, in a form of its own.
    return undefined;
  }
}

function keptLayout(provider: KeepingProvider, toolCalls: ToolCall[] | undefined): JsonObject[] | undefined {
  // The client passes provider state to every provider as a JSON string.
  const layout = readProviderData(toolCalls?.[0]?.providerData)?.[provider]?.layout;
  return Array.isArray(layout) ? layout : undefined;
}

/** The request without the reasoning `provider` kept; undefined when it has none. */
export function withoutKeptReasoning(
  provider: KeepingProvider,
  request: GenerateRequest,
): GenerateRequest | undefined {
  if (!request.messages?.some(message => keptLayout(provider, message.toolCalls))) return undefined;
  return {
    ...request,
    messages: request.messages.map(message => (
      keptLayout(provider, message.toolCalls)
        ? { ...message, toolCalls: message.toolCalls?.map(({ providerData: _kept, ...call }) => call) }
        : message
    )),
  };
}

/**
 * Whether a provider refused the reasoning a request sent back. Both report
 * it as a plain invalid request, with no code of its own, so the message is
 * all there is to go on. A wrong guess costs one more refused request.
 */
export function isReasoningRefusal(error: unknown, mentions: readonly string[]): boolean {
  if (!(error instanceof Error) || (error as { status?: unknown }).status !== 400) return false;
  const message = error.message.toLowerCase();
  return mentions.some(mention => message.includes(mention));
}

export function warnReasoningRefused(provider: KeepingProvider, error: unknown): void {
  console.warn(
    `${provider} refused the reasoning from earlier steps; sending the request without it: `
    + `${(error as Error).message}`,
  );
}

const isThinking = (block: JsonObject) => block.type === 'thinking' || block.type === 'redacted_thinking';

/**
 * Keeps a Claude reply's thinking with its tool calls. A reply that used a
 * tool Claude hosts keeps none: the loop doesn't send that tool's blocks
 * back, and Claude refuses thinking that is missing them.
 */
export function keepClaudeThinking(
  content: JsonObject[],
  text: string,
  toolCalls: ToolCall[],
  raw?: string,
): ToolCall[] {
  if (!toolCalls.length || !content.some(isThinking)) return toolCalls;
  const layout: JsonObject[] = [];
  for (const block of content) {
    if (isThinking(block)) layout.push(block);
    else if (block.type === 'text') layout.push({ type: 'text', text: block.text ?? '' });
    else if (block.type === 'tool_use') layout.push({ type: 'tool_use', id: block.id });
    else return toolCalls;
  }
  return withLayout('anthropic', layout, text, toolCalls, raw);
}

/**
 * A Claude reply's content with its thinking back in place, or undefined when
 * it kept none or was edited since: Claude signs thinking for the reply it wrote.
 */
export function claudeContentWithThinking(
  text: string,
  toolCalls: ToolCall[],
  toolUse: (call: ToolCall) => JsonObject,
): JsonObject[] | undefined {
  const layout = keptLayout('anthropic', toolCalls);
  if (!layout) return undefined;
  const content: JsonObject[] = [];
  let keptText = '';
  let used = 0;
  for (const block of layout) {
    if (block.type === 'text') {
      keptText += block.text;
      // Claude can write a blank text block but refuses one.
      if (block.text.trim()) content.push(block);
    } else if (block.type === 'tool_use') {
      const call = toolCalls[used++];
      if (call?.id !== block.id) return undefined;
      content.push(toolUse(call));
    } else {
      content.push(block);
    }
  }
  return keptText === text && used === toolCalls.length ? content : undefined;
}

/**
 * Keeps an OpenAI reply's reasoning with its tool calls. A reply that used a
 * tool OpenAI hosts keeps none, because the loop doesn't send that tool's
 * items back.
 */
export function keepOpenAIReasoning(
  output: JsonObject[],
  text: string,
  toolCalls: ToolCall[],
  raw?: string,
): ToolCall[] {
  if (!toolCalls.length || !output.some(item => item.type === 'reasoning')) return toolCalls;
  const layout: JsonObject[] = [];
  for (const item of output) {
    if (item.type === 'reasoning' || item.type === 'message') layout.push(item);
    else if (item.type === 'function_call') {
      layout.push({ type: 'function_call', id: item.id, call_id: item.call_id });
    } else return toolCalls;
  }
  return withLayout('openai', layout, text, toolCalls, raw);
}

/** An OpenAI reply's items with its reasoning back in place; undefined as above. */
export function openAIItemsWithReasoning(text: string, toolCalls: ToolCall[]): JsonObject[] | undefined {
  const layout = keptLayout('openai', toolCalls);
  if (!layout) return undefined;
  const items: JsonObject[] = [];
  const texts: string[] = [];
  let used = 0;
  for (const item of layout) {
    if (item.type === 'function_call') {
      const call = toolCalls[used++];
      if (call?.id !== item.call_id) return undefined;
      items.push({ ...item, name: call.name, arguments: call.arguments });
      continue;
    }
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (typeof part.text === 'string') texts.push(part.text);
      }
    }
    items.push(item);
  }
  // A complete response joins its texts with a newline, a stream doesn't.
  const unchanged = texts.join('\n') === text || texts.join('') === text;
  return unchanged && used === toolCalls.length ? items : undefined;
}
