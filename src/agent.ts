import { rejectsSamplingParams } from './providers/model-caps.js';
/**
 * Agent component for LLM-driven autonomous execution.
 *
 * Production ready with support for the new LM class and durable execution
 */

import type { Context, ToolSchema } from './types.js';
import { Tool, requireAgentCanPause } from './tool.js';
import { ContextImpl } from './context.js';
import {
  LM,
  callsWithoutProviderData,
  messageWithoutProviderData,
  normalizeCitations,
  normalizePromptCache,
  validateModelForProvider,
} from './lm.js';
import type { Sandbox } from './sandbox.js';
import { sandboxTools } from './sandbox-tools.js';
import { Skill, makeLoadSkillTool, renderCatalog, resolveSkills, type SkillInput } from './skills.js';
import { loadAgentsMd, renderGuidance, type AgentsMdSource } from './agents-md.js';
import type {
  BuiltInTool,
  CacheOption,
  Citation,
  Message as LMMessage,
  GenerateRequest as LMGenerateRequest,
  GenerateResponse as LMGenerateResponse,
  PromptCache,
  StreamChunk as LMCallbackChunk,
  ToolCall as LMToolCall,
} from './lm.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getCurrentContext } from './async-context.js';
import { currentCaller } from './run-clock.js';
import { withSpan } from './tracing.js';
import { isControlFlow } from './control-flow.js';
import { abortable, combineSignals, throwIfAborted } from './cancellation.js';
import {
  finishedToolCalls,
  firstStop,
  groupToolCalls,
  replaysByPosition,
  takeChildReservation,
  withChildReservation,
  type NestedAgent,
  type NestedAgentUse,
  type ToolCallRun,
} from './tool-calls.js';
import {
  ActivationError,
  ActivationErrorCode,
  MaxIterationsExceededError,
  HandoffDepthExceededError,
  ConfigurationError,
  ToolCannotPauseError,
} from './errors.js';
import {
  ChildJoinPolicy,
  activationId,
  childActivationRequestFromContext,
  currentActivation,
  runWithActivation,
} from './activation.js';
import type { ActivationDecision } from './activation.js';
import { runWithDisplayParent } from './display-parent-context.js';
import type { AgentEvent, LMStreamEvent } from './events.js';
import {
  agentStarted,
  agentCompleted,
  agentFailed,
  iterationStarted,
  iterationCompleted,
  toolCallStarted,
  toolCallCompleted,
  toolCallFailed,
  lmStarted,
  citationsForPayload,
  lmCompleted,
  lmFailed,
  lmStreamEvent,
  generateCid,
} from './events.js';

/**
 * Message role in conversation (for backwards compatibility)
 * @deprecated Use MessageRole from lm.js instead
 */
export enum MessageRole {
  System = 'system',
  User = 'user',
  Assistant = 'assistant'
}

/**
 * Conversation message (uses LM types internally)
 */
export type Message = LMMessage;

/**
 * Message factory functions
 */
export const Message = {
  // Coerce nullish content to '' — the native binding's JsMessage.content is a
  // required String, so an assistant message that carries only tool_calls (text
  // null) or a user message built from an undefined input field would otherwise
  // throw `Missing field \`content\` on JsGenerateRequest.messages`.
  system: (content: string): Message => ({ role: 'system', content: content ?? '' }),
  user: (content: string): Message => ({ role: 'user', content: content ?? '' }),
  assistant: (content: string, toolCalls?: ToolCall[]): Message => ({
    role: 'assistant',
    content: content ?? '',
    ...(toolCalls?.length ? { toolCalls } : {}),
  }),
  toolResult: (name: string, toolCallId: string, content: string): Message => ({
    role: 'user',
    content: content ?? '',
    name,
    toolCallId,
  }),
};

function resolvedHandoffHistory(history: Message[]): Message[] {
  // The final assistant turn requested the transfer and has no matching tool
  // result in the parent conversation. Do not replay that unresolved turn in
  // the delegated child's provider request (Anthropic rejects empty blocks).
  if (history.at(-1)?.role === 'assistant') {
    return history.slice(0, -1);
  }
  return [...history];
}

/**
 * Tool call from LLM (uses LM types internally)
 */
export type ToolCall = LMToolCall;

/**
 * Token usage statistics
 */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
  webSearchRequests?: number;
}

/**
 * Generation configuration (for backwards compatibility)
 * @deprecated Use GenerationConfig from lm.js instead
 */
export interface GenerationConfig {
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  cache?: CacheOption;
  /** @deprecated Use cache: true or cache: { ttl: '1h' }. */
  cacheControl?: boolean;
  /** @deprecated Use cache: { ttl: '1h' }. */
  cacheTtl?: string;
  builtInTools?: BuiltInTool[];
}

/**
 * LLM generation request (for backwards compatibility)
 * @deprecated Use GenerateRequest from lm.js instead
 */
export interface GenerateRequest {
  signal?: AbortSignal;
  model: string;
  messages: Message[];
  systemPrompt?: string;
  tools?: ToolSchema[];
  config?: GenerationConfig;
}

/**
 * LLM generation response (for backwards compatibility)
 * @deprecated Use GenerateResponse from lm.js instead
 */
export interface GenerateResponse {
  text: string;
  usage?: TokenUsage;
  finishReason?: string;
  toolCalls?: ToolCall[];
  citations?: Citation[];
}

export type LanguageModelStreamChunk =
  | { type: 'message_start'; index?: number }
  | { type: 'message_delta'; content: string; index?: number }
  | { type: 'message_stop'; index?: number }
  | { type: 'thinking_start'; index?: number }
  | { type: 'thinking_delta'; content: string; index?: number }
  | { type: 'thinking_stop'; index?: number }
  | { type: 'tool_call_start'; id: string; name: string; index?: number }
  | { type: 'tool_call_delta'; inputDelta: string; index?: number }
  | {
      type: 'tool_call_stop';
      id: string;
      name: string;
      input: Record<string, any>;
      index?: number;
    }
  | { type: 'completed'; response: GenerateResponse };

/**
 * Language model interface (for backwards compatibility)
 * @deprecated Use LM class from lm.js instead
 */
export interface LanguageModel {
  /**
   * Generate completion from LLM
   */
  generate(request: GenerateRequest): Promise<GenerateResponse>;

  /**
   * Stream completion from LLM
   */
  stream?(
    request: GenerateRequest,
  ): AsyncIterableIterator<string | LanguageModelStreamChunk>;

  /**
   * Opt in when stream() can return completed tool calls as well as text.
   * Models that omit this flag retain the existing generate() tool path.
   */
  supportsStreamingTools?: boolean;
}

type StreamedLanguageModelItem =
  | { kind: 'event'; event: LMStreamEvent }
  | { kind: 'response'; response: GenerateResponse };

/**
 * Agent execution result
 */
export interface AgentResult {
  output: string;
  toolCalls: Array<{
    name: string;
    arguments: string;
    iteration: number;
    id?: string;
    builtIn?: boolean;
  }>;
  context: Context;
  /**
   * Sources the model cited across every turn of the run, in the order they
   * first appeared, each listed once. Always set on results the agent builds;
   * optional so results returned from callbacks don't have to set it.
   */
  citations?: Citation[];
  /** Name of agent control was handed off to (null if no handoff) */
  handoffTo: string | null;
  /** Metadata from the handoff (empty if no handoff) */
  handoffMetadata: Record<string, any>;
}

export type MaybePromise<T> = T | Promise<T>;

export interface CallbackOverride<T = any> {
  readonly __agnt5CallbackOverride: true;
  readonly value: T;
}

export function callbackOverride<T>(value: T): CallbackOverride<T> {
  return { __agnt5CallbackOverride: true, value };
}

export interface AgentCallbackContext {
  agent: Agent;
  context: Context;
  userMessage: string;
  history?: Message[];
}

export interface ModelCallbackContext {
  agent: Agent;
  context: Context;
  iteration: number;
  messages: Message[];
  toolDefs: ToolSchema[];
}

export interface ToolCallbackContext {
  agent: Agent;
  context: Context;
  iteration: number;
  toolName: string;
  toolCallId: string;
  providerToolCallId?: string;
  toolCall: ToolCall;
  args: Record<string, any>;
  tool?: Tool;
}

export interface AgentCallbacks {
  beforeAgent?: (
    ctx: AgentCallbackContext,
  ) => MaybePromise<AgentResult | string | Record<string, any> | CallbackOverride | void>;
  afterAgent?: (
    ctx: AgentCallbackContext,
    result: AgentResult,
  ) => MaybePromise<AgentResult | string | Record<string, any> | CallbackOverride | void>;
  beforeModel?: (
    ctx: ModelCallbackContext,
    request: GenerateRequest | LMGenerateRequest,
  ) => MaybePromise<GenerateResponse | LMGenerateResponse | CallbackOverride | void>;
  afterModel?: (
    ctx: ModelCallbackContext,
    request: GenerateRequest | LMGenerateRequest,
    response: GenerateResponse,
  ) => MaybePromise<GenerateResponse | LMGenerateResponse | CallbackOverride | void>;
  beforeTool?: (
    ctx: ToolCallbackContext,
    call: ToolCall,
  ) => MaybePromise<any | CallbackOverride | void>;
  afterTool?: (
    ctx: ToolCallbackContext,
    call: ToolCall,
    result: any,
  ) => MaybePromise<any | CallbackOverride | void>;
}

/**
 * Handoff configuration for agent-to-agent delegation
 */
export class Handoff {
  readonly agent: Agent;
  readonly description: string;
  readonly toolName: string;
  readonly passFullHistory: boolean;
  readonly joinPolicy: ChildJoinPolicy;

  constructor(
    agent: Agent,
    description?: string,
    toolName?: string,
    passFullHistory: boolean = true,
    joinPolicy: ChildJoinPolicy = ChildJoinPolicy.Required,
  ) {
    this.agent = agent;
    this.description = description || agent.instructions || `Transfer to ${agent.name}`;
    this.toolName = toolName || `transfer_to_${agent.name}`;
    this.passFullHistory = passFullHistory;
    this.joinPolicy = joinPolicy;
  }
}

/**
 * Create a handoff configuration for agent delegation
 */
export function handoff(
  agent: Agent,
  description?: string,
  toolName?: string,
  passFullHistory: boolean = true,
  joinPolicy: ChildJoinPolicy = ChildJoinPolicy.Required,
): Handoff {
  return new Handoff(agent, description, toolName, passFullHistory, joinPolicy);
}

/**
 * Global registry for looking up agents by name.
 *
 * Provides discovery for multi-agent systems where agents need to find each
 * other, and for the worker to enumerate registered agents.
 *
 * @example
 * ```typescript
 * const researcher = new Agent({ name: 'researcher', ... });
 * // Agent is auto-registered in constructor
 *
 * // Look up later
 * const found = AgentRegistry.get('researcher');
 * ```
 */
export class AgentRegistry {
  private static agents = new Map<string, Agent>();

  static register(agent: Agent): void {
    if (this.agents.has(agent.name)) {
      console.warn(`Overwriting existing agent '${agent.name}'`);
    }
    this.agents.set(agent.name, agent);
  }

  static get(name: string): Agent | undefined {
    return this.agents.get(name);
  }

  static all(): Map<string, Agent> {
    return new Map(this.agents);
  }

  static listNames(): string[] {
    return Array.from(this.agents.keys());
  }

  static clear(): void {
    this.agents.clear();
  }
}

/**
 * Agent configuration options
 */
export interface AgentRunOptions {
  /** @internal The persistent worker already owns this agent span. */
  managedSpan?: boolean;
  signal?: AbortSignal;
  /** Maximum nested delegations, shared by every agent in this run. Default: 10. */
  maxHandoffDepth?: number;
  /** @internal Runtime-owned child lifecycle. */
  managedActivationId?: string;
  /** @internal Whether other tool calls run at the same time as this agent. */
  besideOthers?: boolean;
}
interface AgentRunScope {
  depth: number;
  maxDepth: number;
  signal?: AbortSignal;
  managedActivationId?: string;
  besideOthers?: boolean;
  messages?: Message[];
}
const agentRuns = new AsyncLocalStorage<AgentRunScope>();

/** Whether an error ends the run, not just the tool call that raised it. */
function stopsTheRun(error: unknown, signal?: AbortSignal): boolean {
  // HITL: WaitingForUserInputError must propagate to pause the workflow — do
  // NOT treat it as a tool failure or the LLM will retry the tool in the next
  // iteration.
  return !!signal?.aborted
    || ['WaitingForUserInputError', 'SuspensionRequestedError', 'DurableSleepSuspensionError', 'MaxIterationsExceededError', 'HandoffDepthExceededError', 'ActivationError'].includes((error as any)?.name)
    // The tool had to pause for a person and could not. Fail the run: handed
    // to the model as a tool error, the model carries on as if the person had
    // been asked.
    || error instanceof ToolCannotPauseError;
}

export interface AgentOptions {
  /** Agent name/identifier */
  name: string;
  /** Language model instance (LM class or legacy LanguageModel) */
  model: LM | LanguageModel;
  /** System instructions for the agent */
  instructions: string;
  /** List of tools available to the agent */
  tools?: (Tool | any)[];
  /** Sandbox workspace available to the agent and custom tools via ctx.sandbox */
  sandbox?: Sandbox;
  /** Handoff targets for agent-to-agent delegation */
  handoffs?: (Agent | Handoff)[];
  /** Provider-qualified model name (e.g., "openai/gpt-4o-mini") */
  modelName?: string;
  /** LLM temperature (0.0 to 1.0) */
  temperature?: number;
  /** Maximum reasoning iterations */
  maxIterations?: number;
  maxHandoffDepth?: number;
  /**
   * How many tool calls of one model reply run at once. Unset, there is no
   * limit. With 1 they run one at a time, in the order the model made them,
   * and a call starts only once the one before it is done. Use it for tools
   * that rely on an earlier call of the same reply, such as "click" then
   * "type", or a `beforeTool` that checks what earlier calls did, such as a
   * spending limit: `beforeTool` runs for all calls that run together before
   * any of them starts. It counts this agent's own calls: an agent it calls has
   * a limit of its own.
   */
  maxParallelTools?: number;
  /** Provider-hosted tools that run server-side. */
  builtInTools?: BuiltInTool[];
  /** Provider-neutral prompt cache policy. */
  cache?: CacheOption;
  /** @deprecated Use cache: true or cache: { ttl: '1h' }. */
  cacheControl?: boolean;
  /** @deprecated Use cache: { ttl: '1h' }. */
  cacheTtl?: string;
  /** Execution callbacks for agent/model/tool interception */
  callbacks?: AgentCallbacks;
  /**
   * On-demand skills available to this agent. Items may be skill names
   * (resolved against `skillsDir`) or `Skill` objects. Omit with a `skillsDir`
   * set to load every skill in the pool.
   */
  skills?: SkillInput[];
  /** Directory pool that skill names are resolved against. */
  skillsDir?: string;
  /**
   * Always-on project/area guidance (AGENTS.md). A file path, a directory
   * (uses its AGENTS.md), or an ordered list where later entries are more
   * specific. Injected into every prompt.
   */
  agentsMd?: AgentsMdSource;
}

const BUILT_IN_TOOL_PROVIDER_NAMES: Record<BuiltInTool, string[]> = {
  web_search: ['web_search', 'web_search_preview'],
  code_interpreter: ['code_interpreter'],
  file_search: ['file_search'],
  web_fetch: ['web_fetch'],
};

function builtInToolNames(tools: BuiltInTool[]): Set<string> {
  const names = new Set<string>();
  for (const tool of tools) {
    for (const name of BUILT_IN_TOOL_PROVIDER_NAMES[tool] ?? [tool]) {
      names.add(name);
    }
  }
  return names;
}

/**
 * Autonomous LLM-driven agent with tool orchestration
 *
 * @example
 * ```typescript
 * import { Agent, tool } from '@agnt5/sdk';
 *
 * const searchTool = tool('search_web', {
 *   description: 'Search the web for information',
 *   inputSchema: {
 *     type: 'object',
 *     properties: {
 *       query: { type: 'string', description: 'Search query' }
 *     },
 *     required: ['query']
 *   }
 * }, async (ctx, args) => {
 *   const { query } = args;
 *   // Search implementation
 *   return [{ title: 'Result', url: '...' }];
 * });
 *
 * const agent = new Agent({
 *   name: 'researcher',
 *   model: myLanguageModel,
 *   instructions: 'You are a research assistant.',
 *   tools: [searchTool]
 * });
 *
 * const result = await agent.run('What are the latest AI trends?');
 * console.log(result.output);
 * ```
 */
export class Agent {
  readonly name: string;
  readonly model: LM | LanguageModel;
  readonly instructions: string;
  readonly modelName: string;
  readonly temperature: number;
  /** Whether the caller explicitly set a temperature (vs the 0.7 default). */
  private readonly temperatureExplicit: boolean;
  readonly maxIterations: number;
  readonly maxHandoffDepth: number;
  readonly maxParallelTools?: number;
  readonly builtInTools: BuiltInTool[];
  readonly cache?: PromptCache;
  /** @deprecated Use cache. */
  readonly cacheControl: boolean;
  /** @deprecated Use cache.ttl. */
  readonly cacheTtl?: string;
  private tools: Map<string, Tool> = new Map();
  private handoffs: Handoff[] = [];
  private isNewLM: boolean;
  private callbacks: AgentCallbacks;
  private sandbox?: Sandbox;
  private skills: Map<string, Skill>;
  private skillsCatalog: string;
  private agentsMdGuidance: string;

  constructor(options: AgentOptions) {
    this.name = options.name;
    this.model = options.model;
    this.instructions = options.instructions;
    const requestedModelName = options.modelName || 'openai/gpt-4o-mini';
    const providerName = (options.model as any).providerName;
    this.modelName = requestedModelName.includes('/') || providerName
      ? validateModelForProvider(requestedModelName, providerName)
      : requestedModelName;
    // Track whether the caller set a temperature so reasoning models can drop
    // the default (0.7) while still honoring an explicit value.
    this.temperatureExplicit = options.temperature !== undefined;
    this.temperature = options.temperature ?? 0.7;
    this.maxIterations = options.maxIterations ?? 10;
    this.maxHandoffDepth = options.maxHandoffDepth ?? 10;
    if (!Number.isSafeInteger(this.maxIterations) || this.maxIterations < 1) throw new RangeError('maxIterations must be a positive integer');
    if (!Number.isSafeInteger(this.maxHandoffDepth) || this.maxHandoffDepth < 0) throw new RangeError('maxHandoffDepth must be a non-negative integer');
    this.maxParallelTools = options.maxParallelTools;
    if (this.maxParallelTools !== undefined && (!Number.isSafeInteger(this.maxParallelTools) || this.maxParallelTools < 1)) throw new RangeError('maxParallelTools must be a positive integer');
    this.builtInTools = options.builtInTools ?? [];
    let cache = normalizePromptCache(options.cache);
    if (options.cacheControl !== undefined || options.cacheTtl !== undefined) {
      cache = {
        ...(cache ?? { enabled: true }),
        ...(options.cacheControl !== undefined ? { enabled: options.cacheControl } : {}),
        ...(options.cacheTtl !== undefined ? { enabled: true, ttl: options.cacheTtl } : {}),
      };
    }
    this.cache = cache;
    if (
      this.cache?.resource &&
      !this.modelName.startsWith('google/') &&
      !this.modelName.startsWith('gemini/')
    ) {
      throw new Error('Explicit context caches can only be used with Google Gemini models');
    }
    this.cacheControl = cache?.enabled ?? false;
    this.cacheTtl = cache?.ttl;
    this.callbacks = options.callbacks || {};
    this.sandbox = options.sandbox;

    // Keep custom LanguageModel implementations on the legacy extension path.
    // Checking constructor properties misclassified every class instance that
    // happened to expose generate().
    this.isNewLM = options.model instanceof LM;

    // Build tool registry
    if (this.sandbox) {
      for (const t of sandboxTools({ sandbox: this.sandbox })) {
        this.addTool(t);
      }
    }

    // Resolve on-demand skills and register the loader tool. Empty when no
    // skills are configured, so skill-less agents are unchanged.
    this.skills = resolveSkills(options.skills, options.skillsDir);
    this.skillsCatalog = renderCatalog(this.skills);
    if (this.skills.size > 0) {
      this.addTool(makeLoadSkillTool(this.skills, this.sandbox));
    }

    // Always-on project/area guidance (AGENTS.md). Empty when unset, so
    // guidance-less agents are unchanged.
    this.agentsMdGuidance = renderGuidance(loadAgentsMd(options.agentsMd));

    if (options.tools) {
      for (const t of options.tools) {
        this.addTool(t);
      }
    }

    // Register handoff targets
    if (options.handoffs) {
      for (const item of options.handoffs) {
        this.addHandoff(item);
      }
    }

    // Auto-register in global registry
    AgentRegistry.register(this);
  }

  /**
   * Add a tool to this agent's tool set
   */
  private addTool(t: Tool | any): void {
    if (t instanceof Tool) {
      this.tools.set(t.name, t);
    } else if (t instanceof Agent) {
      // Agent-as-tool: wrap the agent in a Tool that invokes its run() method
      // so a coordinator can delegate to specialist agents by name. Mirrors
      // sdk-python's pattern of passing Agent instances directly in tools.
      const subAgent = t;
      const wrapped = new Tool(
        subAgent.name,
        `Delegate a task to the ${subAgent.name} agent. Pass the task as the 'message' argument.`,
        async (ctx: Context, args: Record<string, any>) => {
          const message = args.message || args.prompt || JSON.stringify(args);
          const result = await subAgent.runDelegatedChild(
            ctx,
            message,
            undefined,
            ChildJoinPolicy.Required,
          );
          return result.output;
        },
        {
          inputSchema: {
            type: 'object',
            properties: {
              message: {
                type: 'string',
                description: 'The task or question to delegate to this agent',
              },
            },
            required: ['message'],
          },
          recoveryPolicy: 'durable_steps',
          durable: false,
        },
      );
      wrapped.wrappedAgent = subAgent;
      this.tools.set(subAgent.name, wrapped);
    } else if ('name' in t && 'getSchema' in t) {
      this.tools.set(t.name, t);
    } else if ('_tool' in t) {
      const toolInstance = (t as any)._tool as Tool;
      this.tools.set(toolInstance.name, toolInstance);
    }
  }

  /**
   * Create an auto-generated transfer tool for a handoff target
   */
  private createHandoffTool(h: Handoff): Tool {
    const targetAgent = h.agent;
    const passHistory = h.passFullHistory;

    return new Tool(
      h.toolName,
      h.description,
      async (ctx: Context, args: Record<string, any>) => {
        const message = args.message || args.prompt || '';

        // Run target agent to completion
        const result = await targetAgent.runDelegatedChild(
          ctx,
          message,
          passHistory
            ? resolvedHandoffHistory(agentRuns.getStore()?.messages ?? [])
            : undefined,
          h.joinPolicy,
        );

        // Return with handoff marker. The target's citations ride along in
        // their journal form, since a durable tool records this marker as is.
        return {
          _handoff: true,
          to_agent: targetAgent.name,
          output: result.output,
          tool_calls: result.toolCalls,
          ...(result.citations?.length ? { citations: citationsForPayload(result.citations) } : {}),
        };
      },
      {
        inputSchema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Message to send to the target agent' },
          },
          required: ['message'],
        },
        recoveryPolicy: 'durable_steps',
        durable: false,
      },
    );
  }

  /** Add a delegation target after construction, including cyclic graphs. */
  addHandoff(target: Agent | Handoff): this {
    const handoff = target instanceof Handoff ? target : new Handoff(target);
    if (this.tools.has(handoff.toolName)) throw new ConfigurationError(`Tool '${handoff.toolName}' already exists`);
    this.handoffs.push(handoff);
    const tool = this.createHandoffTool(handoff);
    this.tools.set(tool.name, tool);
    return this;
  }

  /** @internal */
  nestedUse(seen: Set<object> = new Set()): NestedAgentUse {
    const use: NestedAgentUse = { canOverlap: true, sandboxes: new Set() };
    if (seen.has(this)) return use;
    seen.add(this);
    if (this.sandbox) use.sandboxes.add(this.sandbox);
    const nested: NestedAgent[] = this.handoffs.map(handoff => handoff.agent);
    for (const tool of this.tools.values()) {
      if (tool.wrappedAgent) nested.push(tool.wrappedAgent);
      // Answers are matched to pauses by position.
      if (tool.waitsForUser || tool.confirmation) use.canOverlap = false;
      // It works in the workspace of the agent calling this one.
      if (tool.runsInOrder && !this.sandbox) use.canOverlap = false;
      if (tool.sandbox) use.sandboxes.add(tool.sandbox);
    }
    for (const agent of nested) {
      const inner = agent.nestedUse(seen);
      use.canOverlap &&= inner.canOverlap;
      for (const sandbox of inner.sandboxes) use.sandboxes.add(sandbox);
    }
    return use;
  }

  /** The key of the record this agent gets as a child of `ctx`'s run. */
  private allocateChildKey(ctx: Context): string {
    const allocator = (ctx as Context & {
      allocateActivationKey?: (kind: string, name: string) => string;
    }).allocateActivationKey;
    if (!allocator) {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'durable delegated agents require a deterministic activation-key allocator',
      );
    }
    return allocator.call(ctx, 'child', this.name);
  }

  private async runDelegatedChild(
    ctx: Context,
    message: string,
    history: Message[] | undefined,
    joinPolicy: ChildJoinPolicy,
  ): Promise<{ output: string; toolCalls: AgentResult['toolCalls']; citations?: Citation[] }> {
    const metadata = ctx.metadata || {};
    const reserved = takeChildReservation(this);
    const besideOthers = reserved !== undefined;
    if (metadata.durable_activation_v1 !== 'true') {
      const result = await this.run(message, ctx, history, { besideOthers });
      return { output: result.output, toolCalls: result.toolCalls, citations: result.citations };
    }
    const client = (ctx as ContextImpl).getActivationClient?.();
    if (!client) {
      throw new ActivationError(
        ActivationErrorCode.DurabilityUnavailable,
        'runtime negotiated durable_activation_v1 but no activation client is available',
      );
    }
    const stableKey = reserved?.stableKey ?? this.allocateChildKey(ctx);
    const request = await childActivationRequestFromContext(ctx, {
      childName: this.name,
      stableKey,
      input: {
        agent: this.name,
        message,
        history: history ? JSON.parse(JSON.stringify(history)) : null,
      },
      joinPolicy,
      displayName: this.name,
    });
    let decision: ActivationDecision | undefined;
    const startMs = Date.now();
    const response = await client.run(request, async () => {
      if (!decision) {
        throw new ActivationError(
          ActivationErrorCode.UnknownOutcome,
          'child activation executed without admitted authority',
        );
      }
      const admitted = decision;
      return runWithActivation(admitted, async () => {
        const result = await this.run(message, ctx, history, {
          managedActivationId: admitted.activationId, besideOthers,
        });
        const child: { output: string; toolCalls: AgentResult['toolCalls']; citations?: Citation[] } = {
          output: result.output,
          toolCalls: result.toolCalls,
        };
        // Recorded only when there are some, so other child outputs are unchanged.
        if (result.citations?.length) child.citations = result.citations;
        return child;
      });
    }, {
      encodeOutput: value => new TextEncoder().encode(JSON.stringify(value)),
      // A child recorded before citations existed decodes without them.
      decodeOutput: value => JSON.parse(new TextDecoder().decode(value)) as {
        output: string;
        toolCalls: AgentResult['toolCalls'];
        citations?: Citation[];
      },
      latencyMs: () => Date.now() - startMs,
      onAdmitted: admitted => { decision = admitted; },
      failureErrorCode: 'CHILD_FAILED',
      failureRetryable: true,
      failureExternalOutcomeCertainty: 'UNKNOWN',
    });
    const expectedId = await activationId(
      request.projectId,
      request.runId,
      request.parentActivationId,
      request.kind,
      request.stableKey,
    );
    if (response.receipt.activationId !== expectedId) {
      throw new ActivationError(
        ActivationErrorCode.UnknownOutcome,
        'runtime returned a child receipt for different activation identity',
      );
    }
    return response.result;
  }

  /**
   * Convert ToolSchema to LM ToolDefinition
   */
  private convertToolSchema(schema: ToolSchema): any {
    return {
      name: schema.name,
      description: schema.description,
      parameters: JSON.stringify(schema.input_schema),
      strict: false,
    };
  }

  private isCallbackOverride(value: any): value is CallbackOverride {
    return Boolean(value && typeof value === 'object' && value.__agnt5CallbackOverride === true);
  }

  private callbackValue(value: any): { hasValue: boolean; value: any } {
    if (this.isCallbackOverride(value)) {
      return { hasValue: true, value: value.value };
    }
    if (value === undefined) {
      return { hasValue: false, value: undefined };
    }
    return { hasValue: true, value };
  }

  private agentResultFromCallback(value: any, ctx: Context): AgentResult {
    if (value && typeof value === 'object' && 'output' in value && 'toolCalls' in value && 'context' in value) {
      return value as AgentResult;
    }

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const outputValue = 'output' in value ? value.output : value;
      return {
        output: typeof outputValue === 'string' ? outputValue : JSON.stringify(outputValue),
        toolCalls: value.toolCalls || value.tool_calls || [],
        context: ctx,
        handoffTo: value.handoffTo || value.handoff_to || null,
        handoffMetadata: value.handoffTo || value.handoff_to ? value : {},
      };
    }

    return {
      output: typeof value === 'string' ? value : JSON.stringify(value),
      toolCalls: [],
      context: ctx,
      handoffTo: null,
      handoffMetadata: {},
    };
  }

  private normalizeGenerateResponse(response: GenerateResponse | LMGenerateResponse | any): GenerateResponse {
    if (!response || typeof response !== 'object') {
      throw new TypeError('model callbacks must return a generate response object');
    }

    return {
      text: response.text ?? '',
      usage: response.usage ? {
        promptTokens: response.usage.promptTokens ?? response.usage.prompt_tokens ?? 0,
        completionTokens: response.usage.completionTokens ?? response.usage.completion_tokens ?? 0,
        totalTokens: response.usage.totalTokens ?? response.usage.total_tokens ?? 0,
        cachedTokens: response.usage.cachedTokens ?? response.usage.cached_tokens ?? 0,
        cacheCreationTokens: response.usage.cacheCreationTokens ?? response.usage.cache_creation_tokens ?? 0,
        webSearchRequests: response.usage.webSearchRequests ?? response.usage.web_search_requests,
      } : undefined,
      finishReason: response.finishReason ?? response.finish_reason,
      toolCalls: response.toolCalls ?? response.tool_calls,
      citations: normalizeCitations(response.citations),
    };
  }

  /**
   * Assemble the system prompt: base instructions plus the on-demand skills
   * catalog. Single choke point so every request path carries the same context.
   * The catalog is empty for skill-less agents, leaving their prompt unchanged.
   */
  private composeSystemPrompt(): string {
    const blocks = [this.instructions];
    if (this.agentsMdGuidance) {
      blocks.push(this.agentsMdGuidance);
    }
    if (this.skillsCatalog) {
      blocks.push(this.skillsCatalog);
    }
    return blocks.join('\n\n');
  }

  /**
   * Models that reject an explicit `temperature` with a 400: OpenAI reasoning
   * models (gpt-5 and later, o-series) and Claude after Opus 4.6 / Sonnet 4.6.
   * Uses the shared predicate the providers use.
   */
  private rejectsSamplingParams(): boolean {
    return rejectsSamplingParams(this.modelName);
  }

  /**
   * Temperature to send with the model request, or `undefined` to omit it.
   * An explicit caller value always wins; otherwise the 0.7 default is dropped
   * for OpenAI reasoning models, which would otherwise reject the request.
   */
  private temperatureForRequest(): number | undefined {
    if (this.temperatureExplicit) return this.temperature;
    if (this.rejectsSamplingParams()) return undefined;
    return this.temperature;
  }

  private buildModelRequest(messages: Message[], toolDefs: ToolSchema[]): GenerateRequest | LMGenerateRequest {
    const temperature = this.temperatureForRequest();
    if (this.isNewLM) {
      return {
        model: this.modelName,
        signal: agentRuns.getStore()?.signal,
        systemPrompt: this.composeSystemPrompt(),
        messages: messages as LMMessage[],
        tools: toolDefs.length > 0 ? toolDefs.map(t => this.convertToolSchema(t)) : undefined,
        config: {
          ...(temperature !== undefined ? { temperature } : {}),
          ...(this.cache ? { cache: this.cache } : {}),
          ...(this.builtInTools.length > 0 ? { builtInTools: this.builtInTools } : {}),
        },
      } satisfies LMGenerateRequest;
    }

    return {
      model: this.modelName,
      signal: agentRuns.getStore()?.signal,
      systemPrompt: this.composeSystemPrompt(),
      messages,
      tools: toolDefs.length > 0 ? toolDefs : undefined,
      config: {
        ...(temperature !== undefined ? { temperature } : {}),
        ...(this.cache ? { cache: this.cache } : {}),
        ...(this.builtInTools.length > 0 ? { builtInTools: this.builtInTools } : {}),
      },
    } satisfies GenerateRequest;
  }

  private async dispatchModelRequest(request: GenerateRequest | LMGenerateRequest): Promise<GenerateResponse> {
    if (this.isNewLM) {
      const lm = this.model as LM;
      return this.normalizeGenerateResponse(await lm.generate(request as LMGenerateRequest));
    }

    const legacyModel = this.model as LanguageModel;
    return this.normalizeGenerateResponse(await abortable(() => legacyModel.generate(request as GenerateRequest), request.signal));
  }

  private canStreamModel(toolDefs: ToolSchema[]): boolean {
    if (
      this.callbacks.beforeModel ||
      this.callbacks.afterModel
    ) {
      return false;
    }
    if (this.isNewLM) return true;
    const model = this.model as LanguageModel;
    if (typeof model.stream !== 'function') return false;
    return toolDefs.length === 0 || model.supportsStreamingTools === true;
  }

  private async *streamWithNewLM(
    request: LMGenerateRequest,
    parentCorrelationId: string,
    onActivation?: (activationId: string) => void,
  ): AsyncIterableIterator<string | LanguageModelStreamChunk> {
    const chunks: LMCallbackChunk[] = [];
    let finished = false;
    let failure: unknown;
    let wake: (() => void) | undefined;

    const notify = () => {
      const resolve = wake;
      wake = undefined;
      resolve?.();
    };

    // Scope the actual async execution; constructing an async generator alone
    // would lose the context when its consumer later calls next().
    const streamPromise = runWithDisplayParent(parentCorrelationId, () =>
      (this.model as LM).stream(request, chunk => {
        // The provider callback runs inside the durable model activation scope;
        // the consuming generator does not, so capture the id here.
        const activation = currentActivation();
        if (activation) onActivation?.(activation.activationId);
        chunks.push(chunk);
        notify();
      }),
    ).then(
      () => {
        finished = true;
        notify();
      },
      error => {
        failure = error;
        finished = true;
        notify();
      },
    );

    let sawDelta = false;
    while (!finished || chunks.length > 0) {
      if (chunks.length === 0) {
        await new Promise<void>(resolve => {
          wake = resolve;
        });
        continue;
      }

      const chunk = chunks.shift()!;
      if (chunk.chunkType === 'delta') {
        if (chunk.content) {
          sawDelta = true;
          yield chunk.content;
        }
        continue;
      }

      if (chunk.response) {
        const response = this.normalizeGenerateResponse(chunk.response);
        // Managed prompts and providers without incremental delivery may only
        // produce the terminal callback. Preserve the streaming event contract
        // with one synthetic full-text delta in that case.
        if (!sawDelta && response.text) {
          sawDelta = true;
          yield response.text;
        }
        yield { type: 'completed', response };
      }
    }

    await streamPromise;
    if (failure) throw failure;
  }

  private async *streamWithModel(
    messages: Message[],
    toolDefs: ToolSchema[],
    context: Context,
    parentCorrelationId: string,
  ): AsyncGenerator<StreamedLanguageModelItem, void, undefined> {
    const request = this.buildModelRequest(messages, toolDefs);
    const slashIdx = this.modelName.indexOf('/');
    const provider = slashIdx > 0 ? this.modelName.slice(0, slashIdx) : '';
    const lmCid = generateCid();
    const startMs = Date.now();
    const requestConfig = request.config;
    // Under durable activations the runtime journals the `lm.*` boundary
    // from the model activation; only stream deltas flow from here, keyed by
    // the activation id so they parent to that record.
    const durable = context.metadata?.durable_activation_v1 === 'true';
    let activationCid: string | undefined;
    const streamCid = () => activationCid ?? lmCid;

    if (!durable) try {
      await context.emit(
        lmStarted(lmCid, parentCorrelationId, {
          model: this.modelName,
          provider,
          messages: (request.messages ?? []).map(messageWithoutProviderData),
          systemPrompt: request.systemPrompt,
          toolsCount: toolDefs.length,
          temperature: request.config?.temperature,
          maxTokens:
            requestConfig && 'maxTokens' in requestConfig
              ? requestConfig.maxTokens ?? null
              : null,
        }),
      );
    } catch {
      // Best effort: lifecycle emission must not block model generation.
    }

    let text = '';
    let response: GenerateResponse | undefined;
    let implicitMessageStarted = false;
    let implicitMessageStopped = false;

    try {
      const stream = this.isNewLM
        ? this.streamWithNewLM(
          request as LMGenerateRequest, parentCorrelationId,
          id => { activationCid = id; },
        )
        : (this.model as LanguageModel).stream!(request as GenerateRequest);
      for await (const chunk of stream) {
        if (typeof chunk === 'string') {
          if (!implicitMessageStarted) {
            implicitMessageStarted = true;
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.message.start',
                streamCid(),
                parentCorrelationId,
                { index: 0 },
              ),
            };
          }
          text += chunk;
          yield {
            kind: 'event',
            event: lmStreamEvent(
              'lm.message.delta',
              lmCid,
              parentCorrelationId,
              { index: 0, content: chunk },
            ),
          };
          continue;
        }

        if (chunk.type === 'completed') {
          response = this.normalizeGenerateResponse(chunk.response);
          continue;
        }
        const index = chunk.index ?? 0;
        switch (chunk.type) {
          case 'message_start':
            implicitMessageStarted = true;
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.message.start',
                streamCid(),
                parentCorrelationId,
                { index },
              ),
            };
            break;
          case 'message_delta':
            text += chunk.content;
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.message.delta',
                streamCid(),
                parentCorrelationId,
                { index, content: chunk.content },
              ),
            };
            break;
          case 'message_stop':
            implicitMessageStopped = true;
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.message.stop',
                streamCid(),
                parentCorrelationId,
                { index },
              ),
            };
            break;
          case 'thinking_start':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.thinking.start',
                streamCid(),
                parentCorrelationId,
                { index },
              ),
            };
            break;
          case 'thinking_delta':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.thinking.delta',
                streamCid(),
                parentCorrelationId,
                { index, content: chunk.content },
              ),
            };
            break;
          case 'thinking_stop':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.thinking.stop',
                streamCid(),
                parentCorrelationId,
                { index },
              ),
            };
            break;
          case 'tool_call_start':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.tool_call.start',
                streamCid(),
                parentCorrelationId,
                {
                  index,
                  id: chunk.id,
                  toolName: chunk.name,
                },
              ),
            };
            break;
          case 'tool_call_delta':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.tool_call.delta',
                streamCid(),
                parentCorrelationId,
                { index, inputDelta: chunk.inputDelta },
              ),
            };
            break;
          case 'tool_call_stop':
            yield {
              kind: 'event',
              event: lmStreamEvent(
                'lm.tool_call.stop',
                streamCid(),
                parentCorrelationId,
                {
                  index,
                  id: chunk.id,
                  toolName: chunk.name,
                  input: chunk.input,
                },
              ),
            };
            break;
        }
      }

      if (implicitMessageStarted && !implicitMessageStopped) {
        yield {
          kind: 'event',
          event: lmStreamEvent(
            'lm.message.stop',
            streamCid(),
            parentCorrelationId,
            { index: 0 },
          ),
        };
      }

      response ??= { text };
      if (!response.text && text) {
        response = { ...response, text };
      }

      if (!durable) try {
        const usage = response.usage;
        await context.emit(
          lmCompleted(lmCid, parentCorrelationId, {
            model: this.modelName,
            provider,
            output: response.text,
            toolCalls: response.toolCalls ? callsWithoutProviderData(response.toolCalls) : null,
            citations: response.citations,
            inputTokens: usage?.promptTokens ?? 0,
            outputTokens: usage?.completionTokens ?? 0,
            totalTokens: usage?.totalTokens ?? 0,
            webSearchRequests: usage?.webSearchRequests,
            durationMs: Date.now() - startMs,
          }),
        );
      } catch {
        // Best effort: lifecycle emission must not block the agent.
      }
      yield { kind: 'response', response };
    } catch (error) {
      if (!durable) try {
        await context.emit(
          lmFailed(lmCid, parentCorrelationId, {
            model: this.modelName,
            provider,
            errorCode: 'LM_STREAM_ERROR',
            errorMessage: (error as Error).message ?? String(error),
            durationMs: Date.now() - startMs,
          }),
        );
      } catch {
        // Best effort: preserve the model error.
      }
      throw error;
    }
  }

  /**
   * Generate using the model (handles both old and new LM types).
   *
   * Emits `lm.started` and `lm.completed`/`lm.failed` around the model
   * call, parented under the agent iteration (matches sdk-python's
   * lm/client.py emission so the platform journal records model name,
   * provider, and token counts).
   */
  private async generateWithModel(
    messages: Message[],
    toolDefs: ToolSchema[],
    callbackContext?: { context: Context; iteration: number; parentCorrelationId?: string },
  ): Promise<GenerateResponse> {
    const request = this.buildModelRequest(messages, toolDefs);

    if (!callbackContext) {
      return this.dispatchModelRequest(request);
    }

    const modelCtx: ModelCallbackContext = {
      agent: this,
      context: callbackContext.context,
      iteration: callbackContext.iteration,
      messages,
      toolDefs,
    };

    // LM event metadata. Model name format is `provider/model` (e.g.
    // `openai/gpt-5-mini`); split for the metadata fields. parentCid points
    // at the iteration cid passed in from stream() — Python parents lm.* on
    // iteration.
    const slashIdx = this.modelName.indexOf('/');
    const provider = slashIdx > 0 ? this.modelName.slice(0, slashIdx) : '';
    const model = this.modelName;
    const parentCid =
      callbackContext.parentCorrelationId ??
      (callbackContext.context as any).getCurrentCorrelationId?.();

    const lmCid = generateCid();
    const startMs = Date.now();
    const reqAny = request as any;
    const ctx = callbackContext.context;
    // Under durable activations the runtime journals the `lm.*` boundary
    // from the model activation, so no decorative lifecycle is emitted here.
    const emitLifecycle = Boolean(parentCid) &&
      ctx.metadata?.durable_activation_v1 !== 'true';

    if (emitLifecycle) {
      try {
        await ctx.emit(
          lmStarted(lmCid, parentCid, {
            model,
            provider,
            messages: (reqAny.messages ?? []).map(messageWithoutProviderData),
            systemPrompt: reqAny.systemPrompt ?? reqAny.system_prompt,
            toolsCount: toolDefs.length,
            temperature: reqAny.config?.temperature,
            maxTokens: reqAny.config?.maxTokens ?? reqAny.config?.max_tokens ?? null,
          }),
        );
      } catch {
        // Best-effort: emission failure must not block the model call.
      }
    }

    let response: GenerateResponse | undefined;
    try {
      if (this.callbacks.beforeModel) {
        const raw = await this.callbacks.beforeModel(modelCtx, request);
        const resolved = this.callbackValue(raw);
        if (resolved.hasValue) {
          response = this.normalizeGenerateResponse(resolved.value);
        }
      }

      if (!response) {
        response = await this.dispatchModelRequest(request);
      }

      if (this.callbacks.afterModel) {
        const raw = await this.callbacks.afterModel(modelCtx, request, response);
        const resolved = this.callbackValue(raw);
        if (resolved.hasValue) {
          response = this.normalizeGenerateResponse(resolved.value);
        }
      }
    } catch (err) {
      if (emitLifecycle) {
        try {
          await ctx.emit(
            lmFailed(lmCid, parentCid, {
              model,
              provider,
              errorCode: 'LM_ERROR',
              errorMessage: (err as Error).message ?? String(err),
              durationMs: Date.now() - startMs,
            }),
          );
        } catch {
          /* best-effort */
        }
      }
      throw err;
    }

    if (emitLifecycle) {
      const durationMs = Date.now() - startMs;
      const usage = response.usage;
      try {
        await ctx.emit(
          lmStreamEvent('lm.message.start', lmCid, parentCid, { index: 0 }),
        );
        if (response.text) {
          await ctx.emit(
            lmStreamEvent('lm.message.delta', lmCid, parentCid, {
              index: 0,
              content: response.text,
            }),
          );
        }
        await ctx.emit(
          lmStreamEvent('lm.message.stop', lmCid, parentCid, { index: 0 }),
        );
      } catch {
        // Best-effort compatibility events must not block model completion.
      }
      try {
        await ctx.emit(
          lmCompleted(lmCid, parentCid, {
            model,
            provider,
            output: response.text ?? '',
            toolCalls: response.toolCalls ? callsWithoutProviderData(response.toolCalls) : null,
            citations: response.citations,
            inputTokens: usage?.promptTokens ?? 0,
            outputTokens: usage?.completionTokens ?? 0,
            totalTokens: usage?.totalTokens ?? 0,
            webSearchRequests: usage?.webSearchRequests,
            durationMs,
          }),
        );
      } catch {
        /* best-effort */
      }
    }

    return response;
  }

  private async runBeforeAgentCallback(
    ctx: Context,
    userMessage: string,
    history?: Message[],
  ): Promise<AgentResult | undefined> {
    if (!this.callbacks.beforeAgent) return undefined;

    const raw = await this.callbacks.beforeAgent({
      agent: this,
      context: ctx,
      userMessage,
      history,
    });
    const resolved = this.callbackValue(raw);
    return resolved.hasValue ? this.agentResultFromCallback(resolved.value, ctx) : undefined;
  }

  private async runAfterAgentCallback(
    ctx: Context,
    userMessage: string,
    history: Message[] | undefined,
    result: AgentResult,
  ): Promise<AgentResult> {
    if (!this.callbacks.afterAgent) return result;

    const raw = await this.callbacks.afterAgent({
      agent: this,
      context: ctx,
      userMessage,
      history,
    }, result);
    const resolved = this.callbackValue(raw);
    return resolved.hasValue ? this.agentResultFromCallback(resolved.value, ctx) : result;
  }

  /**
   * Run `beforeTool` for one tool call. Calls that run together are all
   * prepared first, one at a time in the order the model made them:
   * `beforeTool` can make durable calls of its own, which a replay matches by
   * their order. Returns the callback's answer, or undefined to run the tool.
   */
  private async prepareToolCall(toolCtx: ToolCallbackContext): Promise<{ result: any } | undefined> {
    if (!this.callbacks.beforeTool) return undefined;
    const raw = await this.callbacks.beforeTool(toolCtx, toolCtx.toolCall);
    const resolved = this.callbackValue(raw);
    return resolved.hasValue ? { result: resolved.value } : undefined;
  }

  private async finishToolCall(toolCtx: ToolCallbackContext, result: any): Promise<any> {
    if (!this.callbacks.afterTool) return result;
    const raw = await this.callbacks.afterTool(toolCtx, toolCtx.toolCall, result);
    const resolved = this.callbackValue(raw);
    return resolved.hasValue ? resolved.value : result;
  }

  /**
   * Have `run`, if it runs an agent, take its record key now, whichever of the
   * calls beside it starts first. That is right after its `beforeTool`, which
   * can run the same agent, and before the next call's: the order in which the
   * keys are taken when the calls run one at a time.
   */
  private reserveChild(ctx: Context, run: ToolCallRun): void {
    const { start, child } = run;
    // A child the call can't start takes no key, as when it runs alone.
    if (!start || !child || child.args == null) return;
    const recorded = ctx.metadata?.durable_activation_v1 === 'true'
      && !!(ctx as ContextImpl).getActivationClient?.();
    const stableKey = recorded ? (child.agent as Agent).allocateChildKey(ctx) : undefined;
    run.start = () => withChildReservation(child.agent, stableKey, start);
  }

  /**
   * Stream agent execution, yielding events at each stage.
   *
   * @example
   * ```typescript
   * for await (const event of agent.stream('Analyze tech news')) {
   *   if (event.eventType === 'agent.completed') {
   *     console.log('Done:', event.outputLength);
   *   }
   * }
   * ```
   */
  async *stream(
    userMessage: string,
    context?: Context,
    history?: Message[],
    options: AgentRunOptions = {},
  ): AsyncGenerator<AgentEvent | AgentResult, void, undefined> {
    (context as ContextImpl | undefined)?.noteAgent?.(this.name);
    const parent = agentRuns.getStore();
    const maxDepth = parent?.maxDepth ?? options.maxHandoffDepth ?? this.maxHandoffDepth;
    if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) throw new RangeError('maxHandoffDepth must be a non-negative integer');
    const depth = parent ? parent.depth + 1 : 0;
    if (depth > maxDepth) throw new HandoffDepthExceededError(maxDepth);
    const cancellation = combineSignals(parent?.signal, context?.signal, options.signal);
    const scope: AgentRunScope = { depth, maxDepth, signal: cancellation.signal, managedActivationId: options.managedActivationId,
      besideOthers: options.besideOthers || parent?.besideOthers };
    const iterator = this.streamLoop(userMessage, context, history);
    const source: AsyncIterable<AgentEvent | AgentResult> = {
      [Symbol.asyncIterator]: () => ({
        next: () => agentRuns.run(scope, () => abortable(() => iterator.next(), scope.signal)),
        return: () => agentRuns.run(scope, () => iterator.return()),
      }),
    };
    try {
      throwIfAborted(scope.signal);
      const traced = options.managedSpan ? source : await withSpan(`agent.${this.name}`, () => source, {
        componentType: 'agent', followAsyncIterable: true,
        attributes: context ? { run_id: context.runId } : undefined,
      });
      yield* traced;
    } finally {
      // A cancelled next() can leave streamLoop suspended at its failure event.
      // Queue its return without making cancellation wait on user callbacks.
      void agentRuns.run(scope, () => iterator.return()).catch(error => console.error('Agent cleanup failed', error));
      cancellation.dispose();
    }
  }

  private async *streamLoop(
    userMessage: string,
    context?: Context,
    history?: Message[],
  ): AsyncGenerator<AgentEvent | AgentResult, void, undefined> {
    // When a durable CHILD activation manages this run, the runtime journals
    // the `agent.*` boundary itself: skip the decorative lifecycle and parent
    // iterations to the activation record.
    const managed = agentRuns.getStore()?.managedActivationId;
    const agentCorrelationId = managed ?? randomUUID();

    // Create context if not provided
    const baseContext = context || new ContextImpl(
      `agent-${this.name}-${Date.now()}`,
      `run-${Date.now()}`,
      0,
      this.name,
      // Inside another run, a tool's model calls are recorded in that run.
      { runsOnce: !getCurrentContext()?.executionContext && !currentCaller() },
    );
    // Closing the run early stops the tool calls still running.
    const closing = new AbortController();
    const cancellation = combineSignals(agentRuns.getStore()?.signal ?? baseContext.signal, closing.signal);
    const signal = cancellation.signal;
    const sandbox = this.sandbox;
    const ctx = new Proxy(baseContext, { get(target, key) {
      if (key === 'signal') return signal;
      if (key === 'sandbox' && sandbox) return sandbox;
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      // The base context waits on its own signal, which closing doesn't abort.
      if (key === 'sleep') {
        return (durationMs: number, name?: string, stop = signal) =>
          abortable(() => value.call(target, durationMs, name, stop), stop);
      }
      return value.bind(target);
    } });
    // The base context is shared with the calls running beside this agent.
    if (sandbox && !agentRuns.getStore()?.besideOthers) {
      (ctx as any).sandbox = sandbox;
    }

    // Stash conversation on context for handoff history passing
    const messages: Message[] = history ? [...history] : [];
    messages.push(Message.user(userMessage));
    const scope = agentRuns.getStore();
    if (scope) scope.messages = messages;

    const toolNames = Array.from(this.tools.keys());
    const allToolCalls: AgentResult['toolCalls'] = [];
    // Each model turn can cite sources, such as the pages a web search used;
    // the result lists all of them, not only the final turn's.
    let allCitations: Citation[] = [];

    // ── AgentStarted ──
    if (!managed) yield agentStarted(this.name, agentCorrelationId, {
      agentModel: this.modelName,
      toolNames,
      maxIterations: this.maxIterations,
    });

    let completedIterations = 0;

    try {
      // Before the first model call, so a tool that can never pause here
      // fails every run the same way, with nothing spent and nothing done.
      // Inside the try so the agent's sandbox is still closed.
      requireAgentCanPause(this.name, this.tools.values(), ctx);

      const beforeAgentResult = await this.runBeforeAgentCallback(ctx, userMessage, history);
      if (beforeAgentResult) {
        if (!managed) yield agentCompleted(this.name, agentCorrelationId, {
          iterations: 0,
          toolCallsCount: beforeAgentResult.toolCalls.length,
          handoffTo: beforeAgentResult.handoffTo,
          outputLength: beforeAgentResult.output.length,
          output: beforeAgentResult.output,
          toolCalls: beforeAgentResult.toolCalls,
        });
        yield beforeAgentResult;
        return;
      }

      for (let iteration = 0; iteration < this.maxIterations; iteration++) {
        throwIfAborted(agentRuns.getStore()?.signal);
        const iterCorrelationId = randomUUID();

        // ── IterationStarted ──
        yield iterationStarted(iterCorrelationId, agentCorrelationId, {
          iteration: iteration + 1,
          maxIterations: this.maxIterations,
        });
        ctx.logger?.info(
          `${this.name}: iteration ${iteration + 1}/${this.maxIterations}`,
        );

        // Build tool definitions and call LLM
        const toolDefs = Array.from(this.tools.values()).map(t => t.getSchema());
        let response: GenerateResponse | undefined;
        // This agent may ask once its model answers, so a question that
        // another branch asks meanwhile isn't asked alone.
        const modelAnswered = (ctx as ContextImpl).openCall?.();
        try {
          if (this.canStreamModel(toolDefs)) {
            for await (const item of this.streamWithModel(
              messages,
              toolDefs,
              ctx,
              iterCorrelationId,
            )) {
              if (item.kind === 'event') {
                yield item.event;
              } else {
                response = item.response;
              }
            }
          } else {
            response = await runWithDisplayParent(iterCorrelationId, () =>
              this.generateWithModel(messages, toolDefs, {
                context: ctx,
                iteration: iteration + 1,
                parentCorrelationId: iterCorrelationId,
              }),
            );
          }
        } finally {
          modelAnswered?.();
        }
        if (!response) {
          throw new Error(`Model '${this.modelName}' stream completed without a response`);
        }

        allCitations = normalizeCitations([...allCitations, ...(response.citations ?? [])]);

        const builtInNames = builtInToolNames(this.builtInTools);
        let localToolCalls = response.toolCalls ?? [];

        if (localToolCalls.length > 0 && builtInNames.size > 0) {
          const partitionedLocalCalls: ToolCall[] = [];
          for (const tc of localToolCalls) {
            if (!builtInNames.has(tc.name)) {
              partitionedLocalCalls.push(tc);
              continue;
            }

            const tcId = tc.id || randomUUID();
            allToolCalls.push({
              name: tc.name,
              arguments: tc.arguments,
              iteration: iteration + 1,
              id: tc.id,
              builtIn: true,
            });

            yield toolCallStarted(tcId, iterCorrelationId, {
              toolName: tc.name,
              toolCallId: tcId,
              inputData: { arguments: tc.arguments, built_in: true },
            });
            yield toolCallCompleted(tcId, iterCorrelationId, {
              toolName: tc.name,
              toolCallId: tcId,
              outputData: { server_side: true },
            });
          }
          localToolCalls = partitionedLocalCalls;
        }

        if (localToolCalls.length > 0) {
          // Preserve the provider's complete assistant tool-call turn. Gemini 3
          // requires opaque thought signatures from this turn on continuation.
          messages.push(Message.assistant(response.text, localToolCalls));

          // Execute tool calls
          const toolResults: Array<{
            tool: string;
            toolCallId: string;
            result: string | null;
            error: string | null;
          }> = [];

          // Callbacks record their work by order. With both kinds, calls that
          // run together would change it, for a run begun on a version before
          // or under another limit.
          const limit = this.callbacks.beforeTool && this.callbacks.afterTool && replaysByPosition(ctx)
            ? 1 : this.maxParallelTools;
          for (const group of groupToolCalls(localToolCalls, this.tools, ctx, limit)) {
            // A group's calls run together. Each is announced and prepared in
            // the order the model made them.
            const runs: ToolCallRun[] = [];
            const callbackContexts = new Map<ToolCallRun, ToolCallbackContext>();
            for (const { index, call: tc } of group) {
              const tool = this.tools.get(tc.name);
              const run: ToolCallRun = {
                index,
                call: tc,
                tool,
                correlationId: randomUUID(),
                // A durable tool activation is journaled by the runtime as the
                // `tool_call.*` record; only non-durable tools get SDK lifecycle.
                journaled: tool?.usesDurableActivation(ctx) ?? false,
              };
              runs.push(run);

              allToolCalls.push({
                name: tc.name,
                arguments: tc.arguments,
                iteration: iteration + 1,
                id: tc.id,
              });

              // ── ToolCallStarted ──
              if (!run.journaled) yield toolCallStarted(run.correlationId, iterCorrelationId, {
                toolName: tc.name,
                toolCallId: run.correlationId,
                inputData: { arguments: tc.arguments },
              });
              ctx.logger?.info(`Calling tool ${tc.name}`, { arguments: tc.arguments });

              try {
                const args = JSON.parse(tc.arguments);
                if (!tool) continue;
                const toolCtx: ToolCallbackContext = {
                  agent: this,
                  context: ctx,
                  iteration: iteration + 1,
                  toolName: tc.name,
                  toolCallId: tc.id || run.correlationId,
                  providerToolCallId: tc.id || undefined,
                  toolCall: { ...tc, id: tc.id || run.correlationId },
                  args,
                  tool,
                };
                run.outcome = await abortable(
                  () => runWithDisplayParent(iterCorrelationId, () => this.prepareToolCall(toolCtx)),
                  ctx.signal,
                );
                if (run.outcome) continue;
                callbackContexts.set(run, toolCtx);
                if (tool.wrappedAgent) run.child = { agent: tool.wrappedAgent, args: toolCtx.args };
                run.start = () => tool.invoke(
                  ctx,
                  toolCtx.args,
                  toolCtx.providerToolCallId,
                  { toolCallId: toolCtx.toolCallId, iteration: toolCtx.iteration, agent: { name: this.name, input: userMessage } },
                );
                if (group.length > 1) this.reserveChild(ctx, run);
              } catch (error) {
                // None of the group has started, and none may: a pause that
                // was sent has given up the lease their records need.
                if (stopsTheRun(error, signal)) throw error;
                run.outcome = { error };
              }
            }
            // A callback that pauses the run waits for the calls beside it.
            // They count from here: a record begins a while later.
            const client = runs.length > 1 ? (ctx as ContextImpl).getActivationClient?.() : undefined;
            for (const run of runs) {
              const { start } = run;
              if (!start) continue;
              const release = client?.track(ctx.runId);
              run.start = async () => {
                try {
                  return await abortable(() => runWithDisplayParent(iterCorrelationId, start), ctx.signal);
                } finally {
                  release?.();
                }
              };
            }

            // Calls that stop the run, by index. The others finish first:
            // their work is under way, and only a finished call is recorded.
            const stops = new Map<number, unknown>();
            let settled = 0;
            try {
              // `afterTool` runs outside the call's record, so whatever it
              // records is matched by order, as for `beforeTool`.
              for await (const run of finishedToolCalls(runs, !!this.callbacks.afterTool, limit)) {
                settled++;
                const { call: tc, tool } = run;
                const toolName = tc.name;
                const tcId = run.correlationId;
                try {
                  if (run.outcome && 'error' in run.outcome) throw run.outcome.error;
                  if (!tool) {
                    yield toolCallFailed(tcId, iterCorrelationId, {
                      toolName,
                      toolCallId: tcId,
                      error: `Tool '${toolName}' not found`,
                    });
                    toolResults[run.index] = {
                      tool: toolName,
                      toolCallId: tc.id || tcId,
                      result: null,
                      error: `Tool '${toolName}' not found`,
                    };
                    continue;
                  }

                  let result = run.outcome?.result;
                  const toolCtx = callbackContexts.get(run);
                  if (toolCtx && this.callbacks.afterTool) {
                    // The run's next attempt goes on in the callback that
                    // stopped this one. What a later callback recorded now
                    // would then stand in that callback's place.
                    if (stops.size > 0) continue;
                    result = await abortable(
                      () => runWithDisplayParent(iterCorrelationId, () => this.finishToolCall(toolCtx, result)),
                      ctx.signal,
                    );
                  }

                  // ── Handoff detection ──
                  if (result && typeof result === 'object' && (result as any)._handoff) {
                    if (stops.size > 0) break;
                    if (!run.journaled) yield toolCallCompleted(run.correlationId, iterCorrelationId, {
                      toolName,
                      toolCallId: run.correlationId,
                      outputData: { result: (result as any).output ?? null, handoff: true },
                    });

                    completedIterations = iteration + 1;
                    let handoffResult: AgentResult = {
                      output: (result as any).output,
                      toolCalls: [...allToolCalls, ...((result as any).tool_calls || [])],
                      context: ctx,
                      citations: normalizeCitations([...allCitations, ...((result as any).citations || [])]),
                      handoffTo: (result as any).to_agent,
                      handoffMetadata: result as Record<string, any>,
                    };
                    handoffResult = await this.runAfterAgentCallback(ctx, userMessage, history, handoffResult);

                    // The delegated child and transfer tool are settled, so the
                    // router iteration must terminate before the router agent.
                    yield iterationCompleted(iterCorrelationId, agentCorrelationId, {
                      iteration: iteration + 1,
                      hasToolCalls: true,
                      toolCallsCount: localToolCalls.length,
                    });

                    // ── AgentCompleted (with handoff) ──
                    if (!managed) yield agentCompleted(this.name, agentCorrelationId, {
                      iterations: completedIterations,
                      toolCallsCount: allToolCalls.length,
                      handoffTo: handoffResult.handoffTo,
                      outputLength: handoffResult.output.length,
                      output: handoffResult.output,
                      toolCalls: handoffResult.toolCalls,
                    });

                    yield handoffResult;
                    return;
                  }

                  const resultText = JSON.stringify(result);
                  if (!run.journaled) yield toolCallCompleted(tcId, iterCorrelationId, {
                    toolName,
                    toolCallId: tcId,
                    outputData: { result: resultText },
                  });
                  ctx.logger?.info(`Tool ${toolName} completed`);
                  toolResults[run.index] = {
                    tool: toolName,
                    toolCallId: tc.id || tcId,
                    result: resultText,
                    error: null,
                  };
                } catch (error) {
                  if (stopsTheRun(error, signal)) {
                    stops.set(run.index, error);
                    continue;
                  }
                  if (!run.journaled) yield toolCallFailed(tcId, iterCorrelationId, {
                    toolName,
                    toolCallId: tcId,
                    error: String(error),
                  });
                  toolResults[run.index] = {
                    tool: toolName,
                    toolCallId: tc.id || tcId,
                    result: null,
                    error: String(error),
                  };
                }
              }
            } finally {
              if (settled < runs.length) {
                closing.abort(new DOMException('The agent run was closed', 'AbortError'));
              }
            }
            if (stops.size > 0) throw firstStop(stops);
          }

          // Keep each result correlated to the provider tool-call ID. The native
          // and edge adapters translate this neutral shape to functionResponse,
          // tool_result, or the provider's equivalent wire format.
          for (const toolResult of toolResults) {
            messages.push(Message.toolResult(
              toolResult.tool,
              toolResult.toolCallId,
              toolResult.error
                ? JSON.stringify({ error: toolResult.error })
                : toolResult.result ?? 'null',
            ));
          }

          // ── IterationCompleted (with tools) ──
          yield iterationCompleted(iterCorrelationId, agentCorrelationId, {
            iteration: iteration + 1,
            hasToolCalls: true,
            toolCallsCount: localToolCalls.length,
          });

          completedIterations = iteration + 1;
        } else {
          messages.push(Message.assistant(response.text));
          // No tool calls — agent is done
          completedIterations = iteration + 1;

          // ── IterationCompleted (final) ──
          yield iterationCompleted(iterCorrelationId, agentCorrelationId, {
            iteration: iteration + 1,
            hasToolCalls: false,
            toolCallsCount: 0,
          });

          let agentResult: AgentResult = {
            output: response.text,
            toolCalls: allToolCalls,
            context: ctx,
            citations: allCitations,
            handoffTo: null,
            handoffMetadata: {},
          };
          agentResult = await this.runAfterAgentCallback(ctx, userMessage, history, agentResult);
          // ── AgentCompleted ──
          if (!managed) yield agentCompleted(this.name, agentCorrelationId, {
            iterations: completedIterations,
            toolCallsCount: agentResult.toolCalls.length,
            handoffTo: agentResult.handoffTo,
            outputLength: agentResult.output.length,
            output: agentResult.output,
            toolCalls: agentResult.toolCalls,
          });
          yield agentResult;
          return;
        }
      }

      throw new MaxIterationsExceededError(this.name, this.maxIterations);
    } catch (error) {
      // A pause or suspension unwinds the agent to resume it later; it isn't
      // a failure, so the run's timeline shouldn't show one.
      if (!managed && !isControlFlow(error)) yield agentFailed(this.name, agentCorrelationId, {
        iterations: completedIterations,
        error: String(error),
      });
      throw error;
    } finally {
      cancellation.dispose();
      if (this.sandbox) {
        await this.sandbox.close();
      }
    }
  }

  /**
   * Run agent to completion (non-streaming).
   * Consumes stream() internally and returns the final AgentResult.
   *
   * @example
   * ```typescript
   * const result = await agent.run('Analyze recent tech news');
   * console.log(result.output);
   * ```
   */
  async run(
    userMessage: string,
    context?: Context,
    history?: Message[],
    options: AgentRunOptions = {},
  ): Promise<AgentResult> {
    let result: AgentResult | undefined;

    for await (const event of this.stream(userMessage, context, history, options)) {
      // The last yielded value that has 'output' is the AgentResult
      if ('output' in event && 'toolCalls' in event && 'context' in event) {
        result = event as AgentResult;
        continue;
      }
      // Forward lifecycle events (agent.started/completed/failed, iteration.*,
      // tool_call.started/completed/failed, output.*) to the platform via the
      // provided context emitter. Without this, agent.run() called from inside
      // a function or workflow handler silently swallows every tool-level
      // event and downstream projections/tests can't see them.
      if (context) {
        try {
          await context.emit(event as any);
        } catch {
          // Best effort — emission failures should not break the agent
        }
      }
    }

    if (!result) {
      throw new Error(`Agent '${this.name}' completed without producing a result`);
    }

    return result;
  }

  /**
   * Continue multi-turn conversation
   *
   * @example
   * ```typescript
   * let messages: Message[] = [];
   * let response: string;
   *
   * [response, messages] = await agent.chat('Hello', messages);
   * [response, messages] = await agent.chat('Tell me more', messages);
   * ```
   */
  async chat(
    userMessage: string,
    messages: Message[],
    context?: Context
  ): Promise<[string, Message[]]> {
    const ctx = context || new ContextImpl(
      `agent-chat-${this.name}-${Date.now()}`,
      `run-${Date.now()}`,
      0,
      this.name
    );

    // Add user message
    const conversation = [...messages, Message.user(userMessage)];

    // Call LLM (no tools for simple chat, using helper)
    const response = await this.generateWithModel(conversation, []);

    // Add assistant response
    conversation.push(Message.assistant(response.text));

    return [response.text, conversation];
  }
}
