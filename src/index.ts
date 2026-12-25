/**
 * AGNT5 TypeScript SDK
 *
 * Durable AI workflows and agents for TypeScript.
 *
 * @packageDocumentation
 */

// Core exports
export { fn, FunctionBuilder, FunctionRegistry } from './function.js';
export { step } from './step.js';
export type { DeclaredStep, DeclaredStepOptions, StepContext } from './step.js';
export { Worker, getRuntime, checkPlatformConnectivity } from './worker.js';
export type { PlatformWorkerOptions } from './worker.js';
export { ContextImpl } from './context.js';
export { PlatformContext } from './platform-context.js';

// Client exports
export { Client, RunResponse, WorkflowProxy, SessionProxy } from './client.js';
export type { ClientOptions, InvocationOptions, RunOptions, RunStatus, RunErrorDetail, OutputRef, SubmitResponse, ReceivedEvent, EventRecord, EventsResponse, SignalReceipt, RunEvent, FollowEventsOptions } from './client.js';
export { PrincipalAccounts, PrincipalProxy } from './principal.js';
export type { ConnectedAccountInfo, ConnectLink } from './principal.js';

// Batch exports
export { BatchResult, BatchStatusResult } from './batch.js';
export type { BatchConfig, BatchItemInput, BatchItemResult, BatchItemError, BatchStats, BatchStatus, CancelBatchResult } from './batch.js';

// Error exports
export {
  AGNT5Error,
  ConfigurationError,
  ToolCannotPauseError,
  ExecutionError,
  RetryError,
  SagaCompensationError,
  MaxIterationsExceededError,
  HandoffDepthExceededError,
  StateError,
  StateLoadError,
  CheckpointError,
  ActivationError,
  ActivationErrorCode,
  RunError,
  WaitingForUserInputError,
  SuspensionRequestedError,
  ConnectionError,
  TimeoutError,
  ValidationError,
  AuthorizationError,
  ConnectedAccountNotFoundError,
  ConnectLinkError,
  CredentialBrokerError,
  InvalidDataContentError,
  UnsupportedFunctionalityError,
  FileTooLargeError,
  isAGNT5Error,
  isWaitingForUserInput,
  isSuspensionRequested,
  getErrorMessage,
  createErrorFromResponse,
} from './errors.js';
export type {
  ActivationErrorCode as ActivationErrorCodeType,
  AGNT5ErrorOptions,
  FileSizeLimit,
  HITLInputType,
  HITLOption,
} from './errors.js';
export {
  ActivationClient,
  ActivationKind,
  NativeActivationTransport,
  ActivationRecoveryPolicy,
  ChildJoinPolicy,
  ACTIVATION_WRITES_V1,
  DURABLE_ACTIVATION_V1,
  Float64,
  UInt64,
  activationDefinitionDigest,
  activationId,
  childActivationRequestFromContext,
  currentActivation,
  canonicalActivationValue,
  decodeSha256,
  stableStepKey,
  stepActivationRequest,
} from './activation.js';
export type {
  ActivationCompletionReceipt,
  ActivationDecision,
  ActivationDecisionKind,
  ActivationEvidence,
  ActivationFailureReceipt,
  ActivationExecution,
  ActivationClientOptions,
  ActivationRunOptions,
  ActivationTransport,
  ActivationUsage,
  ActivationWrite,
  ActivationWriteOutcome,
  ActivationWriteResult,
  BeginActivationRequest,
  ChildActivationLinkage,
  StepActivationRequestOptions,
} from './activation.js';

// Retry utilities exports
export {
  parseRetryPolicy,
  parseBackoffPolicy,
  calculateBackoffDelay,
  executeWithRetry,
  createRetryWrapper,
  executeWithRetryAndTimeout,
  DEFAULT_RETRY_POLICY,
  DEFAULT_BACKOFF_POLICY,
} from './retry-utils.js';
export type { RetryPredicate, ExecuteWithRetryOptions } from './retry-utils.js';

// Schema utilities exports
export {
  detectFormatType,
  isZodSchema,
  isTypeBoxSchema,
  isJsonSchema,
  zodToJsonSchema,
  typeBoxToJsonSchema,
  typeToSchema,
  createObjectSchema,
  createArraySchema,
  createEnumSchema,
  createUnionSchema,
  makeOptional,
  mergeSchemas,
  validateSchema,
  extractFunctionDescription,
  toJsonSchemaDocument,
} from './schema-utils.js';
export type { SchemaFormat, SchemaConversionOptions } from './schema-utils.js';

// Tool exports
export { Tool, ToolRegistry, tool, AskUserTool, RequestApprovalTool } from './tool.js';
export type { ToolInvokeOptions } from './tool.js';
export type { ToolFunction } from './tool.js';
export { MCPServer, MCPServerError, Prompt, Resource } from './mcp-server.js';
export type { MCPServerOptions } from './mcp-server.js';
export {
  MCPServerRegistry,
  MCPView,
  MCP_MAX_VIEW_BYTES,
  MCP_MAX_VIEWS_BYTES,
  MCP_RUN_VIEW,
  MCP_SCHEMA_VERSION,
  validServerName,
  viewRegistrationBytes,
} from './mcp-publish.js';
export type {
  MCPToolMode,
  MCPToolView,
  MCPToolVisibility,
  MCPToolAnnotations,
  MCPToolOptions,
  MCPToolDefinition,
  MCPServerDefinition,
  MCPViewDefinition,
  MCPViewSource,
  PublishedTool,
} from './mcp-publish.js';


// Workflow exports
export { event, webhook, workflow, WorkflowRegistry } from './workflow.js';
export { serve } from './workerless.js';
export { serveCloudflare } from './workerless-cloudflare.js';
export type {
  WorkerlessHandler as ServerlessHandler,
  WorkerlessBudget as ServerlessBudget,
  WorkerlessCheckpoint as ServerlessCheckpoint,
  WorkerlessInvokePayload as ServerlessInvokePayload,
  WorkerlessManifest as ServerlessManifest,
  WorkerlessManifestComponent as ServerlessManifestComponent,
  WorkerlessOutputRef as ServerlessOutputRef,
  WorkerlessOutputUpload as ServerlessOutputUpload,
  WorkerlessPayloadRef as ServerlessPayloadRef,
  WorkerlessServeOptions as ServerlessServeOptions,
  WorkerlessSigningSecretResolver as ServerlessSigningSecretResolver,
  WorkerlessHandler,
  WorkerlessBudget,
  WorkerlessCheckpoint,
  WorkerlessInvokePayload,
  WorkerlessManifest,
  WorkerlessManifestComponent,
  WorkerlessOutputRef,
  WorkerlessOutputUpload,
  WorkerlessPayloadRef,
  WorkerlessServeOptions,
  WorkerlessSigningSecretResolver,
} from './workerless.js';
export type {
  CloudflareWorkerlessHandler as CloudflareServerlessHandler,
  WorkerlessCloudflareExecutionContext as ServerlessCloudflareExecutionContext,
  WorkerlessCloudflareServeOptions as ServerlessCloudflareServeOptions,
  WorkerlessCloudflareSigningSecretResolver as ServerlessCloudflareSigningSecretResolver,
  CloudflareWorkerlessHandler,
  WorkerlessCloudflareExecutionContext,
  WorkerlessCloudflareServeOptions,
  WorkerlessCloudflareSigningSecretResolver,
} from './workerless-cloudflare.js';
export type {
  EventTriggerOptions,
  TriggerSpec,
  WebhookTriggerOptions,
  WorkflowConfig,
  WorkflowOptions,
} from './workflow.js';
export type { StepOptions } from './types.js';
export type {
  WorkerlessBackoffType,
  WorkerlessBatchPolicy,
  WorkerlessConcurrencyPolicy,
  WorkerlessDebouncePolicy,
  WorkerlessFlowControlPolicy,
  WorkerlessFlowControlPriority,
  WorkerlessFlowControlScope,
  WorkerlessIdempotencyPolicy,
  WorkerlessPriorityPolicy,
  WorkerlessRetryPolicy,
  WorkerlessSingletonPolicy,
  WorkerlessWindowPolicy,
} from './flow-control.js';
export {
  parallel,
  gather,
  executeChildWorkflow,
  parallelWorkflows,
  gatherWorkflows,
  fanOut,
  batchExecute,
  race,
  withTimeout,
  saga,
  retryWorkflow,
  sleep,
} from './workflow-utils.js';

// Chat SDK exports
export { ChatBot } from './chat.js';
export type { SlackConfig, DiscordConfig, TeamsConfig, TelegramConfig, PlatformConfig, ChatEvent, ChatMessage, ChatUser, ChatEventHandler } from './chat.js';

// Agent exports
export { Agent, AgentRegistry, MessageRole, Message, Handoff, handoff, callbackOverride } from './agent.js';
export { Skill, discoverSkills } from './skills.js';
export type { SkillInput } from './skills.js';
export { discoverAgentsMd, loadAgentsMd } from './agents-md.js';
export type { AgentsMdSource } from './agents-md.js';
export type {
  AgentCallbackContext,
  AgentCallbacks,
  Message as IMessage,
  ToolCall,
  ToolCallbackContext,
  TokenUsage,
  ModelCallbackContext,
  GenerationConfig,
  GenerateRequest,
  GenerateResponse,
  LanguageModelStreamChunk,
  MaybePromise,
  CallbackOverride,
  LanguageModel,
  AgentResult,
  AgentOptions,
  AgentRunOptions,
} from './agent.js';

// Event exports
export type {
  AgentEvent,
  BaseEvent,
  AgentStarted,
  AgentCompleted,
  AgentFailed,
  AgentIterationStarted,
  AgentIterationCompleted,
  ToolCallStarted,
  ToolCallCompleted,
  ToolCallFailed,
  LMStreamEvent,
  LMStreamEventType,
  SkillLoaded,
  // Lifecycle events
  RunStarted,
  RunCompleted,
  RunFailed,
  FunctionStarted,
  FunctionCompleted,
  FunctionFailed,
  WorkflowStarted,
  WorkflowCompleted,
  WorkflowFailed,
  WorkflowStepStarted,
  WorkflowStepCompleted,
  WorkflowStepFailed,
  LMStarted,
  LMCompleted,
  LMFailed,
  ToolStarted,
  ToolCompleted,
  ToolFailed,
  OutputStart,
  OutputDelta,
  OutputStop,
  LifecycleEvent,
  PlatformEvent,
} from './events.js';
export {
  agentStarted,
  agentCompleted,
  agentFailed,
  iterationStarted,
  iterationCompleted,
  toolCallStarted,
  toolCallCompleted,
  toolCallFailed,
  lmStreamEvent,
  skillLoaded,
  // Lifecycle factories
  generateCid,
  runStarted,
  runCompleted,
  runFailed,
  functionStarted,
  functionCompleted,
  functionFailed,
  workflowStarted,
  workflowCompleted,
  workflowFailed,
  workflowStepStarted,
  workflowStepCompleted,
  workflowStepFailed,
  lmStarted,
  lmCompleted,
  lmFailed,
  toolStarted,
  toolCompleted,
  toolFailed,
  // Classification
  isCheckpointEvent,
  isSseOnlyEvent,
  toEventPayload,
} from './events.js';

// EventEmitter export
export { EventEmitter } from './event-emitter.js';

// Language Model exports
export { LM, systemMessage, userMessage, assistantMessage, createTool, parseToolArguments, jsonSchemaFormat } from './lm.js';
export type { TextPart, FilePart, ContentPart, Content } from './content.js';
export type {
  Message as LMMessage,
  MessageRole as LMMessageRole,
  ToolDefinition as LMToolDefinition,
  ToolCall as LMToolCall,
  TokenUsage as LMTokenUsage,
  GenerateResponse as LMGenerateResponse,
  Citation,
  StreamChunk,
  ReasoningEffort,
  Modality,
  BuiltInTool,
  GenerationConfig as LMGenerationConfig,
  ResponseFormatOption,
  ToolChoiceOption,
  GenerateRequest as LMGenerateRequest,
  Prompt as LMPrompt,
  PromptRef as LMPromptRef,
  OpenAIConfig,
  AnthropicConfig,
  AzureOpenAIConfig,
  BedrockConfig,
  GroqConfig,
  OpenRouterConfig,
  DeepSeekConfig,
  GoogleConfig,
  MistralConfig,
  OllamaConfig,
  XaiConfig,
  HuggingFaceConfig,
  OpenAiChatConfig,
} from './lm.js';

// Context propagation exports
export { runWithContext, getCurrentContext, requireContext } from './async-context.js';
export type { PropagatedContext } from './async-context.js';
export {
  emptyRuntimeContext,
  runtimeContextFromMetadata,
} from './runtime-context.js';
export type {
  LLMRuntimeOptions,
  RuntimeContext,
} from './runtime-context.js';
export { callerFromMetadata } from './caller.js';
export type { Caller } from './caller.js';
export type { ProgressOptions } from './progress.js';

// State management exports
export {
  StateManager,
  SessionContext,
  UserContext,
  ScopedState,
  MemoryStateAdapter,
} from './state.js';
export type { StateAdapter } from './state.js';

// MCP exports
export { MCPClient, MCPError } from './mcp.js';
export type {
  McpTool,
  McpToolWithServer,
  ToolContent,
  CallToolResult,
  StdioConfig,
  SseConfig,
  TransportType,
  ServerConfig,
  ServerCapabilities,
  ServerInfo,
} from './mcp.js';

// Tracing exports
export { Span, withSpan, spanContext, span, getCurrentSpanInfo } from './tracing.js';
export type { SpanInfo } from './tracing.js';

// Scorer exports
export {
  ScorerResult,
  ScorerRegistry,
  scorer,
  isScorer,
  getScorerConfig,
  runScorer,
  exactMatch,
  contains,
  structuredAssertions,
  jsonValid,
  jsonSchema,
  numericRange,
  regexMatch,
  levenshtein,
  llmJudge,
  correctness,
  faithfulness,
  goalSuccess,
  agentJudge,
  getRequestConfig,
  getTraceEvents,
  getTotalTokens,
  getToolCalls,
  getToolCallNames,
  extractToolCallsFromEvents,
  toolCallNames,
  toolTrajectoryExact,
  toolTrajectoryInOrder,
  toolTrajectoryAnyOrder,
  toolTrajectoryMatches,
} from './scorer.js';
export type {
  ScorerRequest,
  ScorerResultSummary,
  ScorerContext,
  ScorerHandler,
  ScorerConfig,
  TraceEvent,
  ToolCall as ScorerToolCall,
} from './scorer.js';

// Evaluation exports
export {
  EvalContext,
  EvalResponse,
  BatchEvalItemResult,
  BatchEvalResult,
  LLMJudge,
  EvaluatorPreset,
  EVALUATOR_PRESET_VERSION,
  EVALUATOR_OUTPUT_SCHEMA,
  EVALUATOR_SYSTEM_PROMPT,
  Correctness,
  Faithfulness,
  Helpfulness,
  Coherence,
  Conciseness,
  ResponseRelevance,
  InstructionFollowing,
  GoalSuccess,
  Refusal,
  Harmfulness,
  Stereotyping,
  TraceAssertion,
  traceScorer,
  normalizeBatchEvalItems,
  normalizeScorerSpecs,
} from './eval.js';
export type {
  AssertionResult,
  TraceScorerResult,
  BatchEvalItem,
  BatchEvalStats,
  LLMJudgeConfig,
  EvaluatorPresetConfig,
  CorrectnessConfig,
  FaithfulnessConfig,
} from './eval.js';

// Memory exports
export {
  MemoryScope,
  ConversationMemory,
  SemanticMemory,
  InMemorySemanticAdapter,
  GraphMemory,
} from './memory.js';
export type {
  MemoryScopeType,
  MemoryMessage,
  MemoryMetadata,
  MemoryResult,
  SemanticMemoryAdapter,
  GraphNode,
  GraphRelationship,
  GraphTraversalResult,
} from './memory.js';

// Logging exports
export { ContextLogger, getLogger, setLogLevel, getLogLevel } from './logging.js';
export type { LogLevel } from './logging.js';

// Platform adapter exports
export {
  StubJobQueueAdapter,
  StubPlatformStateAdapter,
  StubPlatformSpanAdapter,
  NapiPlatformSpanAdapter,
  startJobQueuePolling,
} from './platform-adapters.js';
export type {
  JobAssignment,
  JobCompletionResult,
  JobQueueAdapter,
  SpanAttributes,
  PlatformSpanAdapter,
  PlatformSpanHandle,
  JobQueueConfig,
} from './platform-adapters.js';

// Sandbox exports
export { InMemorySandbox, Sandbox } from './sandbox.js';
export { sandboxTools } from './sandbox-tools.js';
export {
  DaytonaSandbox,
  DaytonaSandboxProvider,
  E2BSandbox,
  E2BSandboxProvider,
  loadProvidersFromEnv,
  NorthflankSandbox,
  NorthflankSandboxProvider,
  SandboxProviderError,
  TogetherSandbox,
  TogetherSandboxProvider,
  VercelSandbox,
  VercelSandboxProvider,
} from './sandbox-providers.js';
export type {
  CreateSandboxOptions,
  DaytonaProviderOptions,
  E2BProviderOptions,
  NorthflankProviderOptions,
  RunCommandOptions,
  RunCommandResult,
  SandboxInfo,
  SandboxProvider,
  TogetherProviderOptions,
  VercelProviderOptions,
} from './sandbox-providers.js';
export type {
  SandboxOptions,
  ExecuteCodeResult,
  WriteFileResult,
  ReadFileResult,
  FileInfo,
  ListFilesResult,
  HealthResult as SandboxHealthResult,
  SandboxCapabilities,
} from './sandbox.js';

// Type exports
export type {
  Context,
  Logger,
  FunctionHandler,
  FunctionOptions,
  RetryPolicy,
  BackoffPolicy,
  WorkerOptions,
  JSONSchema,
  ToolHandler,
  ToolSchema,
  ToolOptions,
  RecoveryPolicy,
  WorkflowHandler
} from './types.js';

/**
 * SDK version
 */
export { VERSION } from './version.js';

/**
 * Get binding type being used
 * @returns 'napi' for native bindings, 'wasm' for WebAssembly
 */
export function getBindingType(): 'napi' | 'wasm' | 'unknown' {
  const runtime = getRuntime();
  if (runtime === 'edge') return 'wasm';
  if (runtime === 'node' || runtime === 'bun' || runtime === 'deno') return 'napi';
  return 'unknown';
}

// Re-export getRuntime for convenience
import { getRuntime } from './worker.js';
