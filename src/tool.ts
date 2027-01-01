/**
 * Tool component for Agent capabilities.
 *
 * Tools wrap functions with structured interfaces for agent invocation.
 */

import type {
  Context,
  ToolHandler,
  ToolOptions,
  ToolSchema,
  JSONSchema,
  RecoveryPolicy,
} from './types.js';
import type { ContextImpl } from './context.js';
import { ActivationError, ActivationErrorCode, ConfigurationError, ToolCannotPauseError } from './errors.js';
import { decodeCheckpointOutput, encodeCheckpointOutput } from './activation-output.js';
import { withSpan } from './tracing.js';
import {
  ActivationKind,
  ActivationRecoveryPolicy,
  activationRequestFromContext,
  canonicalActivationValue,
  currentActivation,
  runWithActivation,
} from './activation.js';
import type { ActivationDecision } from './activation.js';
import { normalizeStepInput } from './step-input.js';
import { inWorkflowStep } from './step-scope.js';
import type { NestedAgent } from './tool-calls.js';

type EvalToolFaultSpec = {
  tool?: string;
  name?: string;
  error_code?: string;
  errorCode?: string;
  message?: string;
  times?: number;
  after_calls?: number;
  afterCalls?: number;
};

const evalToolFaultCounts = new WeakMap<object, Map<string, number>>();
const activationToolCounts = new WeakMap<object, Map<string, number>>();

function recoveryPolicy(value: RecoveryPolicy | undefined): ActivationRecoveryPolicy {
  switch (value ?? 'unknown_outcome') {
    case 'idempotent_retry': return ActivationRecoveryPolicy.IdempotentRetry;
    case 'durable_steps': return ActivationRecoveryPolicy.DurableSteps;
    case 'unknown_outcome': return ActivationRecoveryPolicy.UnknownOutcome;
    case 'compensate': return ActivationRecoveryPolicy.Compensate;
    case 'fail': return ActivationRecoveryPolicy.Fail;
  }
}

/** Optional record context for a tool invocation driven by an agent loop. */
export interface ToolInvokeOptions {
  /** Provider or SDK tool-call id shown on the journal record. */
  toolCallId?: string;
  /** Agent iteration (1-based) that issued the call. */
  iteration?: number;
  /**
   * Open a `tool.<name>` span around the handler (default true). The worker
   * turns it off for a top-level tool dispatch, whose run span already is one.
   */
  span?: boolean;
}

/** Run a tool body inside a `tool.<name>` span. */
function traceTool<T>(name: string, ctx: Context, fn: () => T | Promise<T>): Promise<T> {
  return withSpan(`tool.${name}`, () => fn(), {
    componentType: 'tool',
    attributes: { run_id: ctx?.runId ?? '', 'tool.name': name },
  });
}

function sequentialToolKey(ctx: Context, toolName: string): string {
  const contextWithAllocator = ctx as Context & {
    allocateActivationKey?: (kind: string, name: string) => string;
  };
  if (contextWithAllocator.allocateActivationKey) {
    return contextWithAllocator.allocateActivationKey('tool', toolName);
  }
  let counts = activationToolCounts.get(ctx as object);
  if (!counts) {
    counts = new Map();
    activationToolCounts.set(ctx as object, counts);
  }
  const ordinal = counts.get(toolName) ?? 0;
  counts.set(toolName, ordinal + 1);
  return `tool:${toolName}:${ordinal}`;
}

/** How many confirmations each context has asked, to key each one's recorded proposal. */
const confirmationCounts = new WeakMap<object, number>();

/**
 * Tool class representing a callable tool for agents
 */
export class Tool<TInput = any, TOutput = any> {
  readonly name: string;
  readonly description: string;
  readonly handler: ToolHandler<TInput, TOutput>;
  readonly inputSchema: JSONSchema;
  readonly confirmation: boolean;
  readonly outputSchema?: JSONSchema;
  readonly recoveryPolicy: ActivationRecoveryPolicy;
  readonly durable: boolean;
  /**
   * Whether calling this tool pauses the run to ask a person, as the built-in
   * `AskUserTool` and `RequestApprovalTool` do.
   * @internal
   */
  waitsForUser = false;
  /**
   * An agent runs one reply's tool calls together. A tool that changes a
   * workspace its other calls read, such as a sandbox's files, keeps its place
   * instead: "write the file" then "run it" only works in that order.
   * @internal
   */
  runsInOrder = false;
  /** @internal The sandbox it works in, when it was made with one. */
  sandbox?: object;
  /** @internal The agent this tool runs, when it was made from one. */
  wrappedAgent?: NestedAgent;

  constructor(
    name: string,
    description: string,
    handler: ToolHandler<TInput, TOutput>,
    options: Partial<ToolOptions> = {}
  ) {
    this.name = name;
    this.description = description;
    this.handler = handler;
    this.confirmation = options.confirmation || false;
    this.recoveryPolicy = recoveryPolicy(options.recoveryPolicy);
    this.durable = options.durable ?? true;

    // Use provided schema or create default
    this.inputSchema = options.inputSchema || {
      type: 'object',
      properties: {},
      required: []
    };
  }

  /**
   * Whether an invocation on `ctx` takes the durable activation path. When it
   * does, the runtime journals the `tool_call.*` boundary from the activation
   * RPCs and callers must not emit their own lifecycle events.
   */
  usesDurableActivation(ctx: Context): boolean {
    return this.durable && (ctx.metadata || {}).durable_activation_v1 === 'true';
  }

  /**
   * Invoke the tool with given arguments
   */
  async invoke(
    ctx: Context,
    args: Record<string, any>,
    stableKey?: string,
    options?: ToolInvokeOptions,
  ): Promise<TOutput> {
    if (this.confirmation) {
      return this.runConfirmed(
        ctx,
        args,
        () => this.invokeApproved(ctx, args, stableKey, options),
        this.usesDurableActivation(ctx),
      ) as Promise<TOutput>;
    }
    return this.invokeApproved(ctx, args, stableKey, options);
  }

  private async invokeApproved(
    ctx: Context,
    args: Record<string, any>,
    stableKey?: string,
    options?: ToolInvokeOptions,
  ): Promise<TOutput> {
    if (this.usesDurableActivation(ctx)) {
      const client = (ctx as ContextImpl).getActivationClient?.();
      if (!client) {
        throw new ActivationError(
          ActivationErrorCode.DurabilityUnavailable,
          'runtime negotiated durable_activation_v1 but no activation client is available',
        );
      }
      // The arguments the activation hashes, and the ones the handler runs on.
      const toolArgs = normalizeStepInput(args) as Record<string, any>;
      const request = await activationRequestFromContext(ctx, {
        kind: ActivationKind.Tool,
        stableKey: stableKey ? `tool:${this.name}:${stableKey}` : sequentialToolKey(ctx, this.name),
        input: { name: this.name, arguments: toolArgs },
        recoveryPolicy: this.recoveryPolicy,
        displayName: this.name,
        inputData: {
          name: this.name,
          arguments: toolArgs,
          tool_call_id: options?.toolCallId ?? stableKey ?? null,
          iteration: options?.iteration ?? null,
        },
      });
      const startMs = Date.now();
      let decision: ActivationDecision | undefined;
      const retryable = this.recoveryPolicy === ActivationRecoveryPolicy.IdempotentRetry ||
        this.recoveryPolicy === ActivationRecoveryPolicy.DurableSteps;
      const response = await client.run<TOutput>(request, () => {
        if (!decision) {
          throw new ActivationError(
            ActivationErrorCode.UnknownOutcome,
            'tool activation executed without admitted authority',
          );
        }
        return runWithActivation(decision, () => this.invokeHandler(ctx, toolArgs, options?.span));
      }, {
        encodeOutput: encodeCheckpointOutput,
        decodeOutput: value => decodeCheckpointOutput<TOutput>(value),
        latencyMs: () => Date.now() - startMs,
        onAdmitted: admitted => { decision = admitted; },
        failureErrorCode: 'TOOL_FAILED',
        failureRetryable: retryable,
        failureExternalOutcomeCertainty: 'UNKNOWN',
      });
      return response.result;
    }
    return this.invokeHandler(ctx, args, options?.span);
  }

  /**
   * Ask a person to approve this call, and run `execute` only once approved.
   * The question is asked before any durable result is used, so on replay it
   * reads its recorded answer and the workflow's later pauses keep their own
   * answers.
   *
   * Returns `execute`'s result, or what the caller, usually an agent, gets
   * instead when the call must not run. `recordsResult` says whether
   * `execute` runs through a tool activation, which records the result itself.
   */
  /** @internal */
  async runConfirmed<T>(
    ctx: Context,
    args: Record<string, any>,
    execute: () => Promise<T>,
    recordsResult: boolean,
  ): Promise<T | string> {
    const waitForUser = (ctx as any)?.waitForUser;
    const step = (ctx as any)?.step;
    if (typeof waitForUser !== 'function' || typeof step !== 'function') {
      throw new ToolCannotPauseError(
        this.name,
        `Tool '${this.name}' requires confirmation, which pauses the run for a ` +
        'person\'s approval. Call it from a workflow, or remove confirmation: true.'
      );
    }
    // Inside a durable activation, such as a delegated agent, a pause would
    // leave that activation open and the resumed run would wait on it forever.
    // Inside a step, a later replay returns the step's cached result without
    // asking again, so the pause count falls behind and later pauses read
    // earlier answers. Refuse instead of running the tool without approval.
    if (currentActivation() || inWorkflowStep()) {
      throw new ToolCannotPauseError(
        this.name,
        `Tool '${this.name}' requires confirmation, but it was called inside a ` +
        'delegated agent or a step, which cannot pause for approval yet. Run the ' +
        'agent that uses this tool, or call the tool, from the workflow body ' +
        'between steps, and give the tool to the top-level agent.'
      );
    }
    let question = `Allow \`${this.name}\` to run?`;
    if (args && Object.keys(args).length > 0) {
      question += `\n\nArguments:\n${JSON.stringify(args, null, 2)}`;
    }
    // Answers are matched to pauses by position only. Without durable model
    // replay, an agent resumed after the pause asks the model again and may
    // propose another tool or other arguments, so record what the person is
    // asked to approve. The step is keyed by the confirmation's position, not
    // the tool, so on resume it returns the recorded proposal whichever tool
    // the model picks now.
    // The pause position is part of the proposal too, so if the resumed run
    // reaches this approval at another position, for example because the
    // model skipped an earlier question, the approval doesn't carry over.
    const pauseIndex = (ctx as any).nextPauseIndex?.() ?? null;
    const proposal = new TextDecoder().decode(
      canonicalActivationValue({ tool: this.name, arguments: normalizeStepInput(args), pause: pauseIndex }),
    );
    const ordinal = confirmationCounts.get(ctx) ?? 0;
    confirmationCounts.set(ctx, ordinal + 1);
    const key = String(ordinal);
    const approvedProposal = await step.call(ctx, 'confirm', () => proposal, { key });
    const decision = await waitForUser.call(ctx, question, {
      inputType: 'approval',
      options: [
        { id: 'approve', label: 'Approve' },
        { id: 'reject', label: 'Reject' },
      ],
    });
    // Older Studio versions answer approval pauses with "approved".
    if (typeof decision !== 'string' || !['approve', 'approved'].includes(decision.trim().toLowerCase())) {
      return `The user rejected the call to '${this.name}', so it did not run.`;
    }
    if (approvedProposal !== proposal) {
      return `The call to '${this.name}' differs from the one the user approved, so it did not run.`;
    }
    // A tool activation records the result itself. Otherwise checkpoint it,
    // so a replay for a later pause returns it instead of running the
    // approved effect again.
    // The result is wrapped in an object. Steps now keep an undefined result
    // themselves, but runs paused by earlier releases recorded this shape.
    if (recordsResult) return execute();
    const done = await step.call(ctx, 'confirmed', async () => ({ result: await execute() }), { key });
    return done.result;
  }

  private invokeHandler(
    ctx: Context,
    args: Record<string, any>,
    span = true,
  ): Promise<TOutput> {
    if (!span) return this.runHandler(ctx, args);
    return traceTool(this.name, ctx, () => this.runHandler(ctx, args));
  }

  private async runHandler(ctx: Context, args: Record<string, any>): Promise<TOutput> {
    ctx.logger.debug(`Invoking tool '${this.name}' with args: ${Object.keys(args).join(', ')}`);

    const injectedFault = consumeEvalToolFault(ctx, this.name);
    if (injectedFault) {
      throw new Error(injectedFault);
    }

    // Execute handler
    const result = await this.handler(ctx, args);

    ctx.logger.debug(`Tool '${this.name}' completed successfully`);
    return result;
  }

  /**
   * Get complete tool schema for agent consumption
   */
  getSchema(): ToolSchema {
    return {
      name: this.name,
      description: this.description,
      input_schema: this.inputSchema,
      requires_confirmation: this.confirmation
    };
  }
}

function consumeEvalToolFault(ctx: Context, toolName: string): string | undefined {
  const metadata = ctx.metadata;
  if (!metadata || metadata.agnt5_eval_role !== 'target') {
    return undefined;
  }
  const raw = metadata['agnt5.eval.tool_faults'] || metadata.agnt5_eval_tool_faults;
  if (!raw) {
    return undefined;
  }
  let specs: EvalToolFaultSpec[];
  try {
    const parsed = JSON.parse(raw);
    specs = Array.isArray(parsed) ? parsed : [];
  } catch {
    return undefined;
  }
  if (specs.length === 0) {
    return undefined;
  }

  let counts = evalToolFaultCounts.get(ctx as object);
  if (!counts) {
    counts = new Map();
    evalToolFaultCounts.set(ctx as object, counts);
  }
  const callCount = counts.get(toolName) || 0;
  counts.set(toolName, callCount + 1);

  const spec = specs.find(candidate => {
    const candidateTool = (candidate.tool || candidate.name || '').trim();
    if (candidateTool !== toolName) return false;
    const afterCalls = numberOrDefault(candidate.after_calls ?? candidate.afterCalls, 0);
    const times = numberOrDefault(candidate.times, 1);
    return callCount >= afterCalls && callCount < afterCalls + times;
  });
  if (!spec) {
    return undefined;
  }

  const code = (spec.error_code || spec.errorCode || 'AGNT5_EVAL_TOOL_FAULT').trim();
  const message = (spec.message || `simulated eval tool fault for ${toolName}`).trim();
  return `${code}: ${message}`;
}

function numberOrDefault(value: unknown, defaultValue: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return defaultValue;
}

/**
 * Global registry for tools
 */
export class ToolRegistry {
  private static tools: Map<string, Tool> = new Map();

  /**
   * Register a tool
   */
  static register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      console.warn(`Overwriting existing tool '${tool.name}'`);
    }
    this.tools.set(tool.name, tool);
  }

  /**
   * Get a tool by name
   */
  static get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /**
   * Get all registered tools
   */
  static all(): Map<string, Tool> {
    return new Map(this.tools);
  }

  /**
   * List all tool names
   */
  static listNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Clear all registered tools (for testing)
   */
  static clear(): void {
    this.tools.clear();
  }
}

/**
 * The callable wrapper returned by {@link tool}.
 *
 * Invoking it runs the tool. The underlying {@link Tool} instance is attached
 * as `_tool`, which is what APIs that take a `Tool` — `MCPServer`, `addTool` —
 * expect:
 *
 * ```typescript
 * const greet = tool('greet', { ... }, handler);
 * new MCPServer({ tools: { greet: greet._tool } });
 * ```
 */
export type ToolFunction<TInput = any, TOutput = any> = ToolHandler<
  TInput,
  TOutput
> & {
  readonly _tool: Tool;
};

/**
 * Decorator to mark a function as a tool
 *
 * @example
 * ```typescript
 * const searchWeb = tool('search_web', {
 *   description: 'Search the web for information',
 *   inputSchema: {
 *     type: 'object',
 *     properties: {
 *       query: { type: 'string', description: 'Search query' },
 *       maxResults: { type: 'integer', description: 'Max results' }
 *     },
 *     required: ['query']
 *   }
 * }, async (ctx, args) => {
 *   const { query, maxResults = 10 } = args;
 *   // Implementation
 *   return results;
 * });
 * ```
 */
export function tool<TInput = any, TOutput = any>(
  name: string,
  options: ToolOptions,
  handler: ToolHandler<TInput, TOutput>
): ToolFunction<TInput, TOutput> {
  // Extract description
  const description = options.description || name;

  // Create Tool instance
  const toolInstance = new Tool(name, description, handler, options);

  // Register tool
  ToolRegistry.register(toolInstance);

  // Return wrapper that can invoke tool
  const toolWrapper = async (ctx: Context, ...args: any[]): Promise<TOutput> => {
    // If called with object args, use tool.invoke
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      return toolInstance.invoke(ctx, args[0]);
    }

    // Otherwise, direct call (positional or no arguments), traced like invoke().
    // It still asks first when the tool needs confirmation.
    const run = () => traceTool(name, ctx, () => (toolInstance.handler as any)(ctx, ...args));
    if (toolInstance.confirmation) {
      // A positional call runs the handler directly, never through a tool
      // activation, so its result is always checkpointed.
      return toolInstance.runConfirmed(ctx, args.length > 0 ? { args } : {}, run, false) as Promise<TOutput>;
    }
    return run();
  };

  // Attach tool instance for inspection
  (toolWrapper as any)._tool = toolInstance;

  return toolWrapper as ToolFunction<TInput, TOutput>;
}

// ─── Built-in Human-in-the-Loop Tools ────────────────────────────────

/**
 * Fail an agent before it starts if a tool it holds could never pause here.
 *
 * Whether a run can pause depends on where the agent runs, not on which tool
 * the model picks. Checking only when the tool is called would let the same
 * mistake pass every run in which the model happens not to call it, and fail
 * the others part-way, after earlier tools have already had their effects.
 *
 * @internal
 */
export function requireAgentCanPause(agentName: string, tools: Iterable<Tool>, ctx: Context | undefined): void {
  for (const candidate of tools) {
    if (!candidate.confirmation && !candidate.waitsForUser) continue;
    // A built-in tool pauses in the workflow context it was made with; a
    // confirmation tool pauses in the context the agent was run with.
    const inWorkflow = candidate.waitsForUser ||
      (typeof (ctx as any)?.waitForUser === 'function' && typeof (ctx as any)?.step === 'function');
    if (!inWorkflow) {
      throw new ToolCannotPauseError(
        candidate.name,
        `Agent '${agentName}' has the tool '${candidate.name}', which pauses the ` +
        'run for a person, but the agent is running outside a workflow, where a ' +
        'run cannot pause. Run the agent from a workflow, or take the tool away ' +
        'from this agent.'
      );
    }
    if (currentActivation() || inWorkflowStep()) {
      throw new ToolCannotPauseError(
        candidate.name,
        `Agent '${agentName}' has the tool '${candidate.name}', which pauses the ` +
        'run for a person, but the agent is running inside a delegated agent or ' +
        'a step, which cannot pause yet. Run the agent from the workflow body ' +
        'between steps, or take the tool away from this agent.'
      );
    }
  }
}

/**
 * Refuse a built-in tool's pause where the run cannot pause. The wait itself
 * refuses too, but with an error an agent hands to the model like any other
 * tool error; this one names the tool and fails the run.
 */
function requirePauseBoundary(toolName: string, className: string): void {
  if (currentActivation() || inWorkflowStep()) {
    throw new ToolCannotPauseError(
      toolName,
      `${className} pauses the run for a person, but it was called inside a ` +
      'delegated agent or a step, which cannot pause yet. Run the agent that ' +
      'uses this tool from the workflow body between steps, and give the tool ' +
      'to the top-level agent.'
    );
  }
}

/**
 * Built-in tool that agents can use to request text input from users.
 *
 * Pauses workflow execution and waits for the user to provide a text response.
 *
 * @example
 * ```typescript
 * const agent = new Agent({
 *   name: 'research_agent',
 *   model: LM.openai(),
 *   instructions: 'You are a research assistant.',
 *   tools: [new AskUserTool(wfCtx)],
 * });
 * ```
 */
export class AskUserTool extends Tool<{ question: string }, string | null> {
  constructor(context: Pick<Context, 'waitForUser'>) {
    if (!context || typeof (context as any).waitForUser !== 'function') {
      throw new ConfigurationError(
        'AskUserTool requires a workflow context with waitForUser. ' +
        'This tool can only be used within workflows.'
      );
    }
    const wfContext = context;
    super(
      'ask_user',
      'Ask the user a question and wait for their text response',
      async (_ctx: Context, args: any) => {
        const question = typeof args === 'string' ? args : args.question;
        requirePauseBoundary('ask_user', 'AskUserTool');
        return wfContext.waitForUser(question, { inputType: 'text' });
      },
      {
        inputSchema: {
          type: 'object',
          properties: {
            question: { type: 'string', description: 'Question to ask the user' },
          },
          required: ['question'],
        },
        durable: false,
      },
    );
    this.waitsForUser = true;
  }
}

/**
 * Built-in tool that agents can use to request approval from users.
 *
 * Pauses workflow execution and presents approve/reject options to the user.
 *
 * @example
 * ```typescript
 * const agent = new Agent({
 *   name: 'deploy_agent',
 *   model: LM.openai(),
 *   instructions: 'You help deploy code changes safely.',
 *   tools: [new RequestApprovalTool(wfCtx)],
 * });
 * ```
 */
export class RequestApprovalTool extends Tool<{ action: string; details?: string }, string | null> {
  constructor(context: Pick<Context, 'waitForUser'>) {
    if (!context || typeof (context as any).waitForUser !== 'function') {
      throw new ConfigurationError(
        'RequestApprovalTool requires a workflow context with waitForUser. ' +
        'This tool can only be used within workflows.'
      );
    }
    const wfContext = context;
    super(
      'request_approval',
      'Request user approval for an action before proceeding',
      async (_ctx: Context, args: any) => {
        let question = `Action: ${args.action}`;
        if (args.details) {
          question += `\n\nDetails:\n${args.details}`;
        }
        question += '\n\nDo you approve?';
        requirePauseBoundary('request_approval', 'RequestApprovalTool');
        return wfContext.waitForUser(question, {
          inputType: 'approval',
          options: [
            { id: 'approve', label: 'Approve' },
            { id: 'reject', label: 'Reject' },
          ],
        });
      },
      {
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', description: 'The action requiring approval' },
            details: { type: 'string', description: 'Additional details about the action' },
          },
          required: ['action'],
        },
        durable: false,
      },
    );
    this.waitsForUser = true;
  }
}
