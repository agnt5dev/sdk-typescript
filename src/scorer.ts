/**
 * Scorer framework for evaluating component outputs.
 *
 * Provides a @scorer decorator, registry, built-in scorers, and
 * a ScorerRequest/ScorerResult protocol matching the Python SDK.
 */

import { randomUUID } from 'crypto';
import Ajv from 'ajv';
import { loadNativeBindings } from '#native-loader';

// ─── Types ───────────────────────────────────────────────────────────

/** Scorer request containing output and optional expected value */
export interface ScorerRequest {
  /** Component output (required) */
  output: any;
  /** Expected output (optional) */
  expected?: any;
  /** Original input (optional) */
  input?: any;
  /** Trace events from execution (optional). A deployed scorer gets `trace_eval_context` instead. */
  trace?: TraceEvent[];
  /** Scorer-specific configuration (optional) */
  config?: Record<string, any>;
  /** Scores already produced for this item by earlier scorers */
  peer_scores?: Array<Record<string, any>>;
  /** Normalized trace-eval context artifact, when available */
  trace_eval_context?: any;
}

/** A trace event from component execution */
export interface TraceEvent {
  eventType: string;
  eventId: string;
  correlationId: string;
  parentCorrelationId?: string;
  timestampNs: number;
  data: Record<string, any>;
  name?: string;
}

/** Tool call extracted from journal events or normalized session payloads */
export interface ToolCall {
  name: string;
  arguments?: any;
  callId?: string;
  spanId?: string;
  timestampNs?: number;
  startedAt?: number;
  endedAt?: number;
  status?: string;
  metadata: Record<string, any>;
}

/** Result of a scorer evaluation */
export class ScorerResult {
  /** Score between 0.0 and 1.0 */
  readonly score: number;
  /** Whether the evaluation passed */
  readonly passed: boolean;
  /** Human-readable label */
  readonly label?: string;
  /** Explanation of the scoring decision */
  readonly explanation?: string;
  /** Additional metadata */
  readonly metadata?: Record<string, any>;

  constructor(opts: {
    score: number;
    passed?: boolean;
    label?: string;
    explanation?: string;
    metadata?: Record<string, any>;
  }) {
    this.score = Math.max(0, Math.min(1, opts.score));
    this.passed = opts.passed ?? this.score >= 0.5;
    this.label = opts.label;
    this.explanation = opts.explanation;
    this.metadata = opts.metadata;
  }

  /** Create a passing result */
  static pass(explanation?: string): ScorerResult {
    return new ScorerResult({ score: 1.0, passed: true, explanation });
  }

  /** Create a failing result */
  static fail(explanation?: string): ScorerResult {
    return new ScorerResult({ score: 0.0, passed: false, explanation });
  }
}

/** Summary of a scorer result (used in EvalResponse) */
export interface ScorerResultSummary {
  scorer: string;
  score: number;
  passed: boolean;
  explanation?: string;
  label?: string;
  metadata?: Record<string, any>;
}

/** Context provided to scorer functions */
export interface ScorerContext {
  runId: string;
  correlationId: string;
  parentCorrelationId?: string;
  attempt: number;
  log: (message: string, extra?: Record<string, any>) => void;
}

/** Scorer handler function signature */
export type ScorerHandler = (
  ctx: ScorerContext,
  request: ScorerRequest,
) => ScorerResult | Promise<ScorerResult>;

export type ScorerScope = 'item' | 'run' | 'trace' | 'span' | 'session' | 'fleet_run';

/** Configuration for a registered scorer */
export interface ScorerConfig {
  name: string;
  handler: ScorerHandler;
  description: string;
  scope: ScorerScope;
  isAsync: boolean;
  inputSchema?: Record<string, any>;
}

export const BUILTIN_DETERMINISTIC_SCORER_NAMES = [
  'structured_assertions',
  'exact_match',
  'contains',
  'regex_match',
  'json_valid',
  'json_schema',
  'numeric_range',
  'levenshtein',
  'tool_called',
  'tool_not_called',
  'tool_sequence',
  'tool_sequence_in_order',
  'tool_sequence_exact',
  'tool_sequence_any_order',
  'tool_trajectory',
  'tool_params_match',
  'max_tool_calls',
  'max_llm_calls',
  'max_tokens',
  'duration_under',
  'no_errors',
  'tool_failure_recovered',
  'step_efficiency',
  'plan_quality',
  'plan_adherence',
  'state_equals',
] as const;

export const BUILTIN_JUDGE_SCORER_NAMES = [
  'llm_judge',
  'correctness',
  'faithfulness',
  'goal_success',
  'agent_judge',
] as const;

const RESERVED_BUILTIN_SCORER_NAMES = new Set<string>([
  ...BUILTIN_DETERMINISTIC_SCORER_NAMES,
  ...BUILTIN_JUDGE_SCORER_NAMES,
]);

// ─── Scorer decorator ────────────────────────────────────────────────

const SCORER_MARKER = Symbol('scorer');

/**
 * Decorator to register a function as a scorer.
 *
 * @example
 * ```typescript
 * const checkFormat = scorer('format_check', 'Checks output format')(
 *   async (ctx, request) => {
 *     const valid = typeof request.output === 'string';
 *     return new ScorerResult({ score: valid ? 1 : 0, passed: valid });
 *   }
 * );
 * ```
 */
export function scorer(name?: string, description?: string, scope: ScorerScope = 'item') {
  return function <F extends ScorerHandler>(handler: F): F {
    const scorerName = name || handler.name || 'unnamed_scorer';
    const config: ScorerConfig = {
      name: scorerName,
      handler,
      description: description || '',
      scope,
      isAsync: handler.constructor.name === 'AsyncFunction',
    };

    (handler as any)[SCORER_MARKER] = config;
    ScorerRegistry.register(config);
    return handler;
  };
}

/** Check if a function is a scorer */
export function isScorer(fn: any): boolean {
  return fn && fn[SCORER_MARKER] !== undefined;
}

/** Get scorer config from a decorated function */
export function getScorerConfig(fn: any): ScorerConfig | undefined {
  return fn?.[SCORER_MARKER];
}

// ─── Registry ────────────────────────────────────────────────────────

/**
 * Global registry for user-defined custom scorer components.
 */
export class ScorerRegistry {
  private static _scorers = new Map<string, ScorerConfig>();
  private static _builtinScorers = new Map<string, ScorerConfig>();

  static register(config: ScorerConfig): void {
    if (RESERVED_BUILTIN_SCORER_NAMES.has(config.name)) {
      throw new Error(
        `Scorer name collision: '${config.name}' is an AGNT5 built-in scorer. ` +
          'Built-in scorers are not user components; use a different custom scorer name.',
      );
    }
    if (this._scorers.has(config.name)) {
      throw new Error(`Scorer name collision: '${config.name}' is already registered.`);
    }
    this._scorers.set(config.name, config);
  }

  /** @internal Register an AGNT5-owned built-in scorer. */
  static registerBuiltin(config: ScorerConfig): void {
    if (!RESERVED_BUILTIN_SCORER_NAMES.has(config.name)) {
      throw new Error(`Internal scorer '${config.name}' is not a reserved built-in scorer.`);
    }
    this._builtinScorers.set(config.name, config);
  }

  static get(name: string): ScorerConfig | undefined {
    return this._builtinScorers.get(name) ?? this._scorers.get(name);
  }

  static all(): Map<string, ScorerConfig> {
    return new Map([...this._builtinScorers, ...this._scorers]);
  }

  static listNames(): string[] {
    return Array.from(this.all().keys());
  }

  static clear(): void {
    this._scorers.clear();
  }
}

// ─── Built-in scorers ────────────────────────────────────────────────

/** Exact match: output === expected */
export function exactMatch(request: ScorerRequest): ScorerResult {
  const output = String(request.output ?? '');
  const expected = String(request.expected ?? '');
  const match = output === expected;
  return new ScorerResult({
    score: match ? 1.0 : 0.0,
    passed: match,
    explanation: match ? 'Exact match' : `Expected "${expected}", got "${output}"`,
  });
}

/**
 * Contains: output includes a configured pattern.
 *
 * Reads `request.config.pattern` (canonical, matches Rust + Python).
 * Falls back to `request.expected` for backward compatibility with
 * older TS callers; that path will be removed once external usage
 * migrates. `config.case_sensitive` defaults to true.
 */
export function contains(request: ScorerRequest): ScorerResult {
  const output = String(request.output ?? '');
  const pattern = String(
    request.config?.pattern ?? request.expected ?? '',
  );
  const caseSensitive = request.config?.case_sensitive !== false;
  const haystack = caseSensitive ? output : output.toLowerCase();
  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  const found = haystack.includes(needle);
  return new ScorerResult({
    score: found ? 1.0 : 0.0,
    passed: found,
    explanation: found ? `Output contains "${pattern}"` : `Output does not contain "${pattern}"`,
  });
}

/**
 * JSON valid: output is valid JSON.
 *
 * Matches the Rust impl (`sdk-core::eval::deterministic::json_valid`):
 * a structured JSON value (object / array / number / bool / null) is
 * already valid by definition. Only string outputs are parsed.
 */
export function jsonValid(request: ScorerRequest): ScorerResult {
  if (typeof request.output === 'string') {
    try {
      JSON.parse(request.output);
      return new ScorerResult({ score: 1.0, passed: true, explanation: 'Valid JSON' });
    } catch {
      return new ScorerResult({ score: 0.0, passed: false, explanation: 'Invalid JSON' });
    }
  }
  // Anything that isn't a string is already a structured JSON Value —
  // including objects, arrays, numbers, booleans, and null.
  return new ScorerResult({ score: 1.0, passed: true, explanation: 'Valid JSON' });
}

/**
 * Regex match: output matches a regex pattern.
 *
 * Reads `request.config.pattern` (canonical). Falls back to
 * `request.expected` for backward compatibility.
 */
export function regexMatch(request: ScorerRequest): ScorerResult {
  const output = String(request.output ?? '');
  const pattern = String(
    request.config?.pattern ?? request.expected ?? '',
  );
  try {
    const re = new RegExp(pattern);
    const match = re.test(output);
    return new ScorerResult({
      score: match ? 1.0 : 0.0,
      passed: match,
      explanation: match ? `Matches /${pattern}/` : `Does not match /${pattern}/`,
    });
  } catch {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      explanation: `Invalid regex pattern: ${pattern}`,
    });
  }
}

/**
 * JSON schema: validate output against a JSON Schema.
 *
 * Schema is read from `request.config.schema`. String outputs are
 * parsed as JSON before validation. The result mirrors the Rust fast
 * path: `valid` / `invalid` / `parse_error` / `config_error` labels,
 * with full error list under `metadata.errors`.
 */
export function jsonSchema(request: ScorerRequest): ScorerResult {
  const schema = request.config?.schema;
  if (schema === undefined) {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'config_error',
      explanation: 'json_schema requires `config.schema`',
    });
  }

  // Parse string outputs as JSON; structured outputs pass through.
  let value: unknown;
  if (typeof request.output === 'string') {
    try {
      value = JSON.parse(request.output);
    } catch (e) {
      return new ScorerResult({
        score: 0.0,
        passed: false,
        label: 'parse_error',
        explanation: `output is not valid JSON: ${(e as Error).message}`,
      });
    }
  } else {
    value = request.output;
  }

  // ajv is imported statically at the top of the file — the dynamic
  // require() form was incompatible with the package's "type": "module"
  // declaration and threw ReferenceError under Node's ESM loader.
  // Bundle cost (~120KB minified) is the same either way; per-call we
  // re-compile because Ajv is stateful per schema and schema isn't
  // necessarily JSON-identical across calls.
  let validator;
  try {
    const ajv = new Ajv({ allErrors: true, strict: false });
    validator = ajv.compile(schema as object);
  } catch (e) {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'config_error',
      explanation: `invalid schema: ${(e as Error).message}`,
    });
  }

  const valid = validator(value);
  if (valid) {
    return new ScorerResult({
      score: 1.0,
      passed: true,
      label: 'valid',
    });
  }
  const errors = (validator.errors ?? []).map(
    (e: { instancePath: string; message?: string }) =>
      `${e.instancePath || '/'}: ${e.message ?? 'invalid'}`,
  );
  return new ScorerResult({
    score: 0.0,
    passed: false,
    label: 'invalid',
    explanation: errors[0] ?? 'schema validation failed',
    metadata: { errors },
  });
}

/**
 * Numeric range: check `output` is numeric and falls in `[min, max]`.
 *
 * Config reads `min`, `max`, and `inclusive` (default true). At least
 * one bound must be set; missing both returns `config_error`. Numeric
 * strings ("42", "3.14") are accepted; non-numeric outputs return
 * `parse_error`.
 */
export function numericRange(request: ScorerRequest): ScorerResult {
  const cfg = request.config ?? {};
  const min = typeof cfg.min === 'number' ? cfg.min : undefined;
  const max = typeof cfg.max === 'number' ? cfg.max : undefined;
  const inclusive = cfg.inclusive === false ? false : true;

  if (min === undefined && max === undefined) {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'config_error',
      explanation: 'numeric_range requires at least one of `min` or `max`',
    });
  }

  let value: number;
  if (typeof request.output === 'number') {
    value = request.output;
  } else if (typeof request.output === 'string') {
    const parsed = Number(request.output.trim());
    if (Number.isNaN(parsed)) {
      return new ScorerResult({
        score: 0.0,
        passed: false,
        label: 'parse_error',
        explanation: `output is not numeric: ${request.output}`,
      });
    }
    value = parsed;
  } else {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'parse_error',
      explanation: `output is not numeric: ${JSON.stringify(request.output)}`,
    });
  }

  const aboveMin = min === undefined ? true : inclusive ? value >= min : value > min;
  const belowMax = max === undefined ? true : inclusive ? value <= max : value < max;
  const inRange = aboveMin && belowMax;

  return new ScorerResult({
    score: inRange ? 1.0 : 0.0,
    passed: inRange,
    label: inRange ? 'in_range' : 'out_of_range',
    explanation: `value=${value}, min=${min ?? 'none'}, max=${max ?? 'none'}, inclusive=${inclusive}`,
  });
}

/** Levenshtein distance: normalized similarity score */
export function levenshtein(request: ScorerRequest): ScorerResult {
  const output = String(request.output ?? '');
  const expected = String(request.expected ?? '');

  if (output === expected) {
    return new ScorerResult({ score: 1.0, passed: true, explanation: 'Exact match' });
  }

  const maxLen = Math.max(output.length, expected.length);
  if (maxLen === 0) {
    return new ScorerResult({ score: 1.0, passed: true, explanation: 'Both empty' });
  }

  // Compute edit distance
  const m = output.length;
  const n = expected.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = output[i - 1] === expected[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
    }
  }

  const distance = dp[m][n];
  const score = 1 - distance / maxLen;
  return new ScorerResult({
    score,
    passed: score >= 0.5,
    explanation: `Edit distance: ${distance}, similarity: ${(score * 100).toFixed(1)}%`,
  });
}

// ─── LLM-as-judge ────────────────────────────────────────────────────

/**
 * Default system prompt for `llm_judge`. Mirrors the Rust + Python
 * implementations so a judge scored in any language produces the same
 * baseline output. Override via `config.system_prompt`.
 */
const LLM_JUDGE_DEFAULT_SYSTEM_PROMPT = `You are an expert evaluator. Your task is to evaluate the given output based on the provided criteria.

Respond with a JSON object containing:
- "score": a number between 0.0 and 1.0
- "passed": boolean (true if score >= 0.7)
- "explanation": brief explanation of your evaluation

Respond ONLY with the JSON object, no other text.`;

/**
 * System prompt for the `correctness` judge. The judge quotes the output's
 * answer before it labels it: without that step, small judge models marked
 * long, right answers partial or fail for their length. Keep it identical to
 * the Python SDK's.
 */
export const CORRECTNESS_JUDGE_SYSTEM_PROMPT = `You are an expert evaluator. Your task is to check whether the output gives the same answer as the expected output, following the provided criteria; when no expected output is given, check whether the output correctly answers the input. The expected output is a short reference answer; a longer output that gives the same answer is fully correct, however much it adds around that answer.

Respond with a JSON object containing:
- "answer": the answer the output gives, quoted in a few words
- "label": exactly one of "pass", "partial", or "fail"
- "score": a number between 0.0 and 1.0
- "passed": boolean (true if score >= 0.7)
- "explanation": brief explanation of your evaluation

Respond ONLY with the JSON object, no other text.`;

/**
 * The correctness rubric, shared by the built-in `correctness` judge and the
 * `Correctness` preset. It judges agreement with the reference answer, not
 * similarity to it: an answer that explains itself must not be marked
 * partial. Keep it identical to the Python SDK's rubric.
 */
export const CORRECTNESS_JUDGE_CRITERIA =
  'Evaluate whether the output\'s answer agrees with the expected output. The expected output is a reference answer: it says what the right answer is, not what the output must look like, so the output does not need to match its length, wording, or format. An output that gives the right answer and also explains it, shows working, or restates the question is fully correct and is a pass, not partial; for example, "3 + 4 = 7, because 3 and 4 make 7." is a pass against "7". Award partial only when the expected output has several required parts and the output leaves one out. Award fail when the answer is wrong, contradicts the expected output, or is missing. If there is no expected output, judge whether the output correctly answers the input.';

/** Labels the correctness judge picks from, and the scores they map to. */
const CORRECTNESS_JUDGE_CHOICE_SCORES: Record<string, number> = { fail: 0, partial: 0.5, pass: 1 };

const FAITHFULNESS_JUDGE_CRITERIA =
  'Evaluate whether the output is faithful to the provided context. Penalize claims that are unsupported, contradicted by context, or omit critical context needed for the answer.';

const GOAL_SUCCESS_JUDGE_CRITERIA =
  'Evaluate whether the overall session achieved the user\'s goal. Use available trace-eval context, journal events, session state, input, output, and expected result when provided. Penalize incomplete task completion, missing required actions, tool failures that affected the outcome, and unsupported success claims.';

const AGENT_JUDGE_DEFAULT_CRITERIA =
  'Investigate the provided evidence before scoring. Check factual correctness, grounding in the trace and tool evidence, appropriate tool usage, and whether the final output is supported by the observed execution. Penalize unsupported claims, missing evidence, tool misuse, and reasoning that conflicts with the trace.';

const AGENT_JUDGE_SYSTEM_PROMPT =
  'You are an AGNT5 agent-as-a-judge evaluator. Inspect the structured evidence, trace-eval context, tool-call trajectory, peer scores, and task input before returning a verdict. Do not assume facts that are not present in the provided evidence. If evidence is missing or inconclusive, lower the score and explain the gap. Return only the requested JSON verdict.';

/**
 * Added when the judge scores directly. A judge with `choice_scores` is asked
 * for a label instead. Keep it identical in the Python, TypeScript and Go SDKs.
 */
const AGENT_JUDGE_SCORE_PROMPT = `

Respond with a JSON object containing:
- "score": a number between 0.0 and 1.0, where 1.0 is fully acceptable and 0.0 is a failure
- "passed": boolean (true if score >= 0.7)
- "explanation": brief explanation of your verdict, citing the evidence that decided it

Respond ONLY with the JSON object, no other text.`;

/**
 * LLM-as-judge scorer: ask an LM to score the output against criteria.
 *
 * Async. Reads `config`:
 *   - `criteria`: string (required) — evaluation rubric.
 *   - `provider`: 'openai' | 'anthropic' | 'google' | 'mistral' | … —
 *     selects the LM provider (default 'openai'). Credentials are read
 *     from the provider's env vars; pass an `LM` via
 *     `ctx.llmJudgeLm` to override.
 *   - `model`: model name (e.g. 'gpt-4o-mini'), required.
 *   - `system_prompt`: optional override for the judge system prompt.
 *   - `temperature`: number, default 0.0.
 *   - `include_input`: bool, default false — include `request.input` in
 *     the prompt.
 *   - `context_data` / `context`: what `{{context}}` holds in a
 *     `prompt_template`. Default: the run's trace, without tool arguments
 *     or results.
 *
 * Mirrors `sdk-core::eval::llm_judge` and `agnt5.eval.llm_judge` —
 * same default temperature, same default prompt, same JSON-response
 * parsing rules, same parse_error label on bad output.
 */
export async function llmJudge(
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  return runLlmJudge(request, ctx);
}

async function runLlmJudge(
  request: ScorerRequest,
  ctx?: ScorerContext,
  rejectOutOfRangeScore = false,
): Promise<ScorerResult> {
  const cfg = request.config ?? {};
  const configFailure = (message: string): ScorerResult => {
    if (cfg.choice_scores != null) throw new Error(`Judge configuration error: ${message}`);
    return new ScorerResult({ score: 0, passed: false, label: 'config_error', explanation: message });
  };
  const criteria = typeof cfg.criteria === 'string' ? cfg.criteria : '';
  const promptTemplate = typeof cfg.prompt_template === 'string' ? cfg.prompt_template : '';
  if (!criteria && !promptTemplate) {
    return configFailure('llm_judge requires `config.criteria` or `config.prompt_template`');
  }
  const providerExplicit = typeof cfg.provider === 'string';
  const providerName = providerExplicit ? (cfg.provider as string) : 'openai';
  const modelName = typeof cfg.model === 'string' ? cfg.model : '';
  if (!modelName) {
    return configFailure('llm_judge requires `config.model`');
  }
  let systemPrompt =
    typeof cfg.system_prompt === 'string' ? cfg.system_prompt : LLM_JUDGE_DEFAULT_SYSTEM_PROMPT;
  const temperature = typeof cfg.temperature === 'number' ? cfg.temperature : 0.0;
  const includeInput = cfg.include_input === true;
  const contextData = llmJudgeContext(request, cfg, promptTemplate);
  const choiceScoresResult = parseChoiceScores(cfg.choice_scores);
  if (choiceScoresResult.error) {
    return configFailure(choiceScoresResult.error);
  }
  const choiceScores = choiceScoresResult.scores;
  if (choiceScores) {
    systemPrompt = typeof cfg.system_prompt === 'string' ? cfg.system_prompt
      : 'You are an expert evaluator. Evaluate the output using the provided criteria.';
    systemPrompt += `\n\nRespond ONLY with a JSON object containing "label" and "explanation". Choose exactly one label from: ${JSON.stringify(Object.keys(choiceScores).sort())}. The platform maps the selected label to its configured score.`;
  }

  // Build the user prompt the same way Rust/Python do — keeps judge
  // verdicts comparable across languages.
  let userContent: string;
  if (promptTemplate) {
    const rendered = renderPromptTemplate(promptTemplate, {
      input: request.input,
      output: request.output,
      expected: request.expected,
      context: contextData,
      metadata: cfg.metadata,
      tags: cfg.tags,
    });
    if (rendered.error) {
      return configFailure(rendered.error);
    }
    userContent = `${rendered.text!.trimEnd()}\n\n`;
    if (!templateReferencesSelector(promptTemplate, 'output')) {
      userContent += `## Output to Evaluate\n${formatJudgeValue(request.output)}\n\n`;
    }
  } else {
    userContent = `## Evaluation Criteria\n${criteria}\n\n`;
    if (includeInput && request.input !== undefined && request.input !== null) {
      userContent += `## Input\n${formatJudgeValue(request.input)}\n\n`;
    }
    if (contextData !== undefined && contextData !== null) {
      userContent += `## Context\n${formatJudgeValue(contextData)}\n\n`;
    }
    userContent += `## Output to Evaluate\n${formatJudgeValue(request.output)}\n\n`;
    if (request.expected !== undefined && request.expected !== null) {
      userContent += `## Expected Output (Reference)\n${formatJudgeValue(request.expected)}\n\n`;
    }
  }
  if (choiceScores) {
    userContent += `Choose exactly one label from: ${Object.keys(choiceScores).sort().join(', ')}. Return that label in the JSON \`label\` field. The platform will map labels to scores.\n\n`;
  }
  if (cfg.use_cot === true) {
    userContent += 'Reason through the rubric before deciding, but do not include hidden chain-of-thought. Put only a concise rationale in the JSON `explanation` field.\n\n';
  }
  if (cfg.output_schema && typeof cfg.output_schema === 'object' && !Array.isArray(cfg.output_schema)) {
    userContent += `Return a JSON object matching this requested output shape:\n${formatJudgeValue(cfg.output_schema)}\nFor experiment scoring, the JSON should include \`score\` (0.0 to 1.0), \`label\`, and \`explanation\` fields.\n\n`;
  }
  userContent += 'Please evaluate the output and respond with a JSON object.';

  // Tests / advanced usage can inject an LM via the context. Default
  // path constructs one per call from env credentials.
  let lm = (ctx as { llmJudgeLm?: { generate: (req: any) => Promise<any> } } | undefined)?.llmJudgeLm;
  if (!lm) {
    try {
      lm = await makeLmForProvider(providerName);
    } catch (e) {
      return configFailure(`llm_judge: unsupported provider '${providerName}': ${(e as Error).message}`);
    }
  }

  let response: { text: string };
  try {
    response = await lm.generate({
      model: judgeModelIdentifier(providerName, modelName, providerExplicit),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      config: { temperature },
    });
  } catch (e) {
    if (choiceScores) throw e;
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'error',
      explanation: `LLM call failed: ${(e as Error).message}`,
    });
  }
  return parseLlmJudgeResponse(response.text ?? '', choiceScores, rejectOutOfRangeScore);
}

/**
 * What a judge reads of a run. The rest of `trace_eval_context` is IDs, storage
 * references and the redaction policy.
 */
const JUDGE_TRACE_FIELDS = ['task', 'session', 'plan', 'execution_steps', 'features'];

function isEmptyValue(value: any): boolean {
  if (value === undefined || value === null || value === '') return true;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

/** Drop storage references and empty fields, which most of a trace step is. */
function withoutEmptyFields(value: any): any {
  if (Array.isArray(value)) return value.map(withoutEmptyFields);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.endsWith('_ref'))
      .map(([key, item]) => [key, withoutEmptyFields(item)])
      .filter(([, item]) => !isEmptyValue(item)),
  );
}

/**
 * A run's trace, as a prompt template reads it. `{{context}}` is `steps`.
 * `{{context.field}}` picks from the whole `trace`, cut at `maxChars`.
 */
class TraceContext {
  constructor(
    readonly steps: any,
    readonly trace: Record<string, any>,
    readonly maxChars: number,
  ) {}
}

/**
 * What `{{context}}` holds in an `llm_judge` prompt template.
 *
 * A configured context wins. Otherwise it is the run's trace, for a template
 * that names it: which steps ran, in what order, and their errors.
 * `{{context.field}}` picks from the whole trace. Both are cut at
 * `max_evidence_chars`.
 */
function llmJudgeContext(
  request: ScorerRequest,
  config: Record<string, any>,
  promptTemplate: string,
): any {
  const configured = [config.context_data, config.context].find(value => !isEmptyValue(value));
  if (configured !== undefined) return configured;
  const trace = request.trace_eval_context;
  if (
    !templateReferencesSelector(promptTemplate, 'context')
    || trace === null || typeof trace !== 'object' || Array.isArray(trace)
  ) {
    return config.context_data ?? config.context ?? null;
  }
  const steps = withoutEmptyFields(
    Object.fromEntries(JUDGE_TRACE_FIELDS.map(key => [key, trace[key]])),
  );
  const maxChars = maxEvidenceChars(config);
  return new TraceContext(truncateAgentJudgeEvidence(steps, maxChars), trace, maxChars);
}

function formatJudgeValue(v: any): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/**
 * The `provider/model` identifier the LM expects, from a judge's `provider`
 * and `model` config. The managed presets (`correctness`, `goal_success`,
 * `agent_judge`, `faithfulness`) default to `provider: 'openai'` and a bare
 * `model: 'gpt-4o-mini'`, and `LM.generate` rejects a model without a
 * provider prefix — so every preset failed with "Model must include provider
 * prefix" unless the experiment set `config.model` itself. A model that
 * already carries a prefix is kept as given when no provider was configured,
 * matching the Python SDK's `_judge_model`.
 */
export function judgeModelIdentifier(
  provider: string,
  model: string,
  providerExplicit: boolean,
): string {
  const trimmedModel = model.trim();
  const trimmedProvider = provider.trim().toLowerCase();
  if (trimmedModel.includes('/')) {
    if (!providerExplicit || trimmedModel.toLowerCase().startsWith(`${trimmedProvider}/`)) {
      return trimmedModel;
    }
  }
  return `${trimmedProvider}/${trimmedModel}`;
}

async function makeLmForProvider(
  providerName: string,
): Promise<{ generate: (req: any) => Promise<any> }> {
  // Dynamic ESM import keeps the LM bindings out of bundles that never
  // call llm_judge — important for wasm/edge runtimes where the native
  // module isn't loadable. `await import()` is the ESM-correct shape;
  // the previous bare `require()` threw ReferenceError under Node's
  // pure ESM loader since this package is "type": "module".
  const { LM } = await import('./lm.js');
  switch (providerName.toLowerCase()) {
    case 'openai':
      return LM.openai();
    case 'anthropic':
      return LM.anthropic();
    case 'baseten':
      return LM.baseten();
    case 'google':
      return LM.google();
    case 'mistral':
      return LM.mistral();
    case 'fireworks':
      return LM.fireworks();
    case 'groq':
      return LM.groq();
    case 'deepseek':
      return LM.deepseek();
    case 'openrouter':
      return LM.openrouter();
    case 'lepton':
      return LM.lepton();
    case 'together':
      return LM.together();
    case 'ollama':
      return LM.ollama();
    case 'moonshot':
      return LM.moonshot();
    default:
      throw new Error(`provider '${providerName}' is not in the supported set`);
  }
}

function parseLlmJudgeResponse(
  content: string,
  choiceScores?: Record<string, number>,
  rejectOutOfRangeScore = false,
): ScorerResult {
  const jsonStr = extractJudgeJson(content);
  let parsed: any;
  try {
    parsed = JSON.parse(jsonStr);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Judge response must be a JSON object');
    }
    if (parsed.passed != null && typeof parsed.passed !== 'boolean') {
      throw new Error('Judge passed must be a boolean');
    }
    if (parsed.score != null && (typeof parsed.score !== 'number' || !Number.isFinite(parsed.score))) {
      throw new Error('Judge score must be finite');
    }
  } catch (e) {
    if (choiceScores) throw new Error(`Judge response error: ${(e as Error).message}`);
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'parse_error',
      explanation: `Could not parse LLM response: ${content}`,
      metadata: { raw_response: content, error: (e as Error).message },
    });
  }
  const rawScore = typeof parsed.score === 'number' ? parsed.score : 0;
  // With choice_scores the label decides, not this number.
  if (rejectOutOfRangeScore && !choiceScores && (rawScore < 0 || rawScore > 1)) {
    throw new Error(`Judge score must be between 0 and 1, got ${rawScore}`);
  }
  const score = Math.max(0, Math.min(1, rawScore));
  const passed =
    typeof parsed.passed === 'boolean' ? parsed.passed : score >= 0.7;
  const explanation =
    typeof parsed.explanation === 'string' ? parsed.explanation : undefined;
  const label = typeof parsed.label === 'string' ? parsed.label : undefined;
  // Metadata keeps any extra keys the LLM produced, dropping the ones
  // we've already promoted to top-level fields.
  const extras: Record<string, any> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (k !== 'score' && k !== 'passed' && k !== 'explanation' && k !== 'label') {
      extras[k] = v;
    }
  }
  return applyChoiceScores(new ScorerResult({
    score,
    passed,
    label,
    explanation,
    metadata: Object.keys(extras).length > 0 ? extras : undefined,
  }), choiceScores, typeof parsed.score === 'number', typeof parsed.passed === 'boolean');
}

function extractJudgeJson(raw: string): string {
  const s = raw.trim();
  // Markdown-fenced JSON blocks.
  const fenceMatch = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  if (fenceMatch) return fenceMatch[1].trim();
  // First balanced-looking JSON object.
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end >= start) {
    return s.slice(start, end + 1);
  }
  return s;
}

function renderPromptTemplate(
  template: string,
  values: Record<string, any>,
): { text?: string; error?: string } {
  try {
    return {
      text: template.replace(/{{\s*([^{}]+?)\s*}}/g, (_match, selector) =>
        formatJudgeValue(templateSelectedValue(values, String(selector).trim())),
      ),
    };
  } catch (e) {
    return { error: `prompt_template variable not found: ${(e as Error).message}` };
  }
}

function templateReferencesSelector(template: string, root: string): boolean {
  const pattern = /{{\s*([^{}]+?)\s*}}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(template)) !== null) {
    const selector = String(match[1]).trim();
    if (selector === root || selector.startsWith(`${root}.`)) {
      return true;
    }
  }
  return false;
}

function templateSelectedValue(values: Record<string, any>, selector: string): any {
  const [root, ...parts] = selector.split('.');
  if (!(root in values)) throw new Error(selector);
  let value = values[root];
  if (value instanceof TraceContext) {
    if (parts.length === 0) return value.steps;
    return truncateAgentJudgeEvidence(
      templateSelectedValue({ [root]: value.trace }, selector),
      value.maxChars,
    );
  }
  for (const part of parts) {
    if (!part) throw new Error(selector);
    if (value && typeof value === 'object' && !Array.isArray(value) && part in value) {
      value = value[part];
      continue;
    }
    if (Array.isArray(value) && /^\d+$/.test(part)) {
      const index = Number(part);
      if (index < value.length) {
        value = value[index];
        continue;
      }
    }
    throw new Error(selector);
  }
  return value;
}

function parseChoiceScores(raw: any): { scores?: Record<string, number>; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'llm_judge `config.choice_scores` must be an object mapping label to score' };
  }
  const scores: Record<string, number> = {};
  for (const [label, score] of Object.entries(raw)) {
    if (!label.trim()) {
      return { error: 'llm_judge `config.choice_scores` labels must be non-empty' };
    }
    if (typeof score !== 'number' || score < 0 || score > 1) {
      return { error: `llm_judge choice score for label '${label}' must be between 0 and 1` };
    }
    scores[label] = score;
  }
  if (Object.keys(scores).length === 0) {
    return { error: 'llm_judge `config.choice_scores` must include at least one label' };
  }
  return { scores };
}

function applyChoiceScores(
  result: ScorerResult,
  choiceScores?: Record<string, number>,
  hasScore = true,
  hasPassed = true,
): ScorerResult {
  if (!choiceScores || result.label === 'parse_error' || result.label === 'config_error') {
    return result;
  }
  const labels = Object.keys(choiceScores).sort();
  const binary = labels.length === 2 && labels.some(label => choiceScores[label] === 0)
    && labels.some(label => choiceScores[label] === 1);
  const inferredLabel = binary && hasPassed
    ? labels.find(label => choiceScores[label] === Number(result.passed))
    : hasScore ? labelForChoiceScore(result.score, choiceScores) : undefined;
  const selectedLabel = result.label && Object.prototype.hasOwnProperty.call(choiceScores, result.label)
    ? result.label
    : result.label
      ? undefined
      : inferredLabel;
  if (!selectedLabel || !(selectedLabel in choiceScores)) {
    throw new Error(`Judge returned label ${JSON.stringify(result.label)}; expected one of: ${labels.join(', ')}`);
  }
  const score = Math.max(0, Math.min(1, choiceScores[selectedLabel]));
  return new ScorerResult({
    score,
    passed: score >= 0.7,
    label: selectedLabel,
    explanation: result.explanation,
    metadata: {
      ...(result.metadata ?? {}),
      choice_scores: choiceScores,
      selected_label: selectedLabel,
    },
  });
}

function labelForChoiceScore(score: number, choiceScores: Record<string, number>): string | undefined {
  const distance = Math.min(...Object.values(choiceScores).map(choiceScore => Math.abs(choiceScore - score)));
  const matches = Object.entries(choiceScores)
    .filter(([, choiceScore]) => Math.abs(Math.abs(choiceScore - score) - distance) < 1e-9)
    .map(([label]) => label);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function correctness(
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  const cfg = request.config ?? {};
  let output: any;
  let expected: any;
  try {
    output = optionalSelectedValue(request, cfg.answer_field, request.output);
    expected = optionalSelectedValue(request, cfg.reference_field, request.expected);
  } catch (e) {
    return judgeConfigError(`correctness field selector not found: ${(e as Error).message}`);
  }
  // The judge quotes the output's answer, then picks a pass / partial / fail
  // label mapped to 1.0 / 0.5 / 0.0, the same way the Python SDK judges. With a
  // bare 0-1 score and no quoted answer, small judge models marked explained
  // answers partial.
  const result = await llmJudge({
    ...request,
    output,
    expected,
    config: {
      provider: cfg.provider ?? 'openai',
      model: cfg.model ?? 'gpt-4o-mini',
      criteria: CORRECTNESS_JUDGE_CRITERIA,
      system_prompt: CORRECTNESS_JUDGE_SYSTEM_PROMPT,
      choice_scores: { ...CORRECTNESS_JUDGE_CHOICE_SCORES },
      include_input: cfg.include_input ?? true,
      temperature: cfg.temperature ?? 0.0,
    },
  }, ctx);
  return mergeJudgeMetadata(result, {
    judge_preset: 'correctness',
  });
}

export async function faithfulness(
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  const cfg = request.config ?? {};
  const fields = contextFields(cfg);
  if (fields.length === 0) {
    return judgeConfigError('faithfulness requires config.context_fields or config.context_field');
  }
  let output: any;
  const context: Record<string, any> = {};
  try {
    output = optionalSelectedValue(request, cfg.answer_field, request.output);
    for (const field of fields) {
      context[field] = selectedValue(request, field);
    }
  } catch (e) {
    return judgeConfigError(`faithfulness field selector not found: ${(e as Error).message}`);
  }
  const result = await llmJudge({
    ...request,
    output,
    config: {
      provider: cfg.provider ?? 'openai',
      model: cfg.model ?? 'gpt-4o-mini',
      criteria: FAITHFULNESS_JUDGE_CRITERIA,
      include_input: cfg.include_input ?? false,
      temperature: cfg.temperature ?? 0.0,
      context_data: context,
    },
  }, ctx);
  return mergeJudgeMetadata(result, {
    judge_preset: 'faithfulness',
    context_fields: fields,
  });
}

export async function goalSuccess(
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  const cfg = request.config ?? {};
  const { evidence, sources } = goalSuccessEvidence(request, cfg);
  const result = await llmJudge({
    ...request,
    config: {
      provider: cfg.provider ?? 'openai',
      model: cfg.model ?? 'gpt-4o-mini',
      criteria: GOAL_SUCCESS_JUDGE_CRITERIA,
      include_input: cfg.include_input ?? true,
      temperature: cfg.temperature ?? 0.0,
      context_data: sources.length > 0 ? { goal_success_evidence: evidence } : undefined,
    },
  }, ctx);
  return mergeJudgeMetadata(result, {
    judge_preset: 'goal_success',
    evidence_sources: sources,
  });
}

export async function agentJudge(
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  const cfg = request.config ?? {};
  const { evidence, sources } = agentJudgeEvidence(request, cfg);
  const criteria = typeof cfg.criteria === 'string' && cfg.criteria.trim()
    ? cfg.criteria
    : AGENT_JUDGE_DEFAULT_CRITERIA;
  const systemPrompt = cfg.choice_scores == null
    ? AGENT_JUDGE_SYSTEM_PROMPT + AGENT_JUDGE_SCORE_PROMPT
    : AGENT_JUDGE_SYSTEM_PROMPT;
  const result = await runLlmJudge({
    ...request,
    config: {
      ...cfg,
      provider: cfg.provider ?? 'openai',
      model: cfg.model ?? 'gpt-4o-mini',
      criteria,
      system_prompt: cfg.system_prompt ?? systemPrompt,
      include_input: cfg.include_input ?? true,
      temperature: cfg.temperature ?? 0.0,
      context_data: { agent_judge_evidence: evidence },
    },
  }, ctx, true);
  return mergeJudgeMetadata(result, {
    judge_preset: 'agent_judge',
    judge_mode: 'evidence_inspection',
    agent_judge_version: 'evidence_inspection_v1',
    evidence_sources: sources,
  });
}

function judgeConfigError(explanation: string): ScorerResult {
  return new ScorerResult({
    score: 0.0,
    passed: false,
    label: 'config_error',
    explanation,
  });
}

function mergeJudgeMetadata(result: ScorerResult, metadata: Record<string, any>): ScorerResult {
  return new ScorerResult({
    score: result.score,
    passed: result.passed,
    label: result.label,
    explanation: result.explanation,
    metadata: { ...(result.metadata ?? {}), ...metadata },
  });
}

function contextFields(config: Record<string, any>): string[] {
  const fields: string[] = [];
  if (typeof config.context_field === 'string' && config.context_field.trim()) {
    fields.push(config.context_field.trim());
  }
  if (Array.isArray(config.context_fields)) {
    for (const field of config.context_fields) {
      if (typeof field === 'string' && field.trim()) fields.push(field.trim());
    }
  }
  return fields;
}

function agentJudgeEvidence(
  request: ScorerRequest,
  config: Record<string, any>,
): { evidence: Record<string, any>; sources: string[] } {
  const evidence: Record<string, any> = {};
  const providedContext = config.context_data ?? config.context;
  if (providedContext !== undefined && providedContext !== null) {
    evidence.provided_context = providedContext;
  }
  if (config.include_trace_eval_context !== false) {
    const traceEvalContext = request.trace_eval_context ?? config.trace_eval_context;
    if (traceEvalContext !== undefined && traceEvalContext !== null) {
      evidence.trace_eval_context = traceEvalContext;
    }
  }
  if (config.include_trace === true && request.trace?.length) {
    evidence.trace = request.trace;
  }
  if (config.include_tool_calls !== false) {
    // From the trace only: the context above already lists its tool calls.
    const toolCalls = extractToolCallsFromEvents(request.trace || []);
    if (toolCalls.length > 0) {
      evidence.tool_calls = toolCalls;
    }
  }
  if (config.include_peer_scores !== false && request.peer_scores?.length) {
    evidence.peer_scores = request.peer_scores;
  }
  const allowedTools = configStringList(config, 'allowed_tools', 'tools');
  if (allowedTools.length > 0) {
    evidence.allowed_tools = allowedTools;
  }
  const sources = Object.keys(evidence).sort();
  return { evidence: truncateAgentJudgeEvidence(evidence, maxEvidenceChars(config)), sources };
}

function goalSuccessEvidence(
  request: ScorerRequest,
  config: Record<string, any>,
): { evidence: Record<string, any>; sources: string[] } {
  const evidence: Record<string, any> = {};
  const providedContext = config.context_data ?? config.context;
  if (providedContext !== undefined && providedContext !== null) {
    evidence.provided_context = providedContext;
  }
  const traceEvalContext = request.trace_eval_context ?? config.trace_eval_context;
  if (traceEvalContext !== undefined && traceEvalContext !== null) {
    evidence.trace_eval_context = traceEvalContext;
  }
  if (config.include_trace !== false && request.trace?.length) {
    evidence.trace = request.trace;
  }
  if (request.peer_scores?.length) {
    evidence.peer_scores = request.peer_scores;
  }
  const sessionFields = configStringList(config, 'session_fields');
  if (sessionFields.length > 0) {
    evidence.session_fields = sessionFields;
  }
  const journalEventFields = configStringList(config, 'journal_event_fields');
  if (journalEventFields.length > 0) {
    evidence.journal_event_fields = journalEventFields;
  }
  const sources = Object.keys(evidence).sort();
  return { evidence, sources };
}

function configStringList(config: Record<string, any>, ...keys: string[]): string[] {
  const values: string[] = [];
  for (const key of keys) {
    const raw = config[key];
    if (typeof raw === 'string' && raw.trim()) {
      values.push(raw.trim());
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === 'string' && item.trim()) values.push(item.trim());
      }
    }
  }
  return values;
}

function maxEvidenceChars(config: Record<string, any>): number {
  return typeof config.max_evidence_chars === 'number'
    ? Math.max(1000, Math.min(200000, Math.trunc(config.max_evidence_chars)))
    : 20000;
}

function truncateAgentJudgeEvidence(evidence: any, maxChars: number): any {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(evidence);
  } catch {
    return {
      truncated: true,
      max_chars: maxChars,
      evidence_excerpt: String(evidence).slice(0, maxChars),
    };
  }
  // JSON.stringify gives undefined for undefined.
  if (encoded === undefined || encoded.length <= maxChars) return evidence;
  return {
    truncated: true,
    max_chars: maxChars,
    evidence_excerpt: encoded.slice(0, maxChars),
  };
}

function optionalSelectedValue(request: ScorerRequest, selector: any, fallback: any): any {
  if (selector === undefined || selector === null || selector === '') return fallback;
  if (typeof selector !== 'string') throw new Error(String(selector));
  return selectedValue(request, selector);
}

function selectedValue(request: ScorerRequest, selector: string): any {
  const [root, ...parts] = selector.trim().split('.');
  if (!root || parts.length === 0) throw new Error(selector);
  let value: any;
  switch (root) {
    case 'input':
      value = request.input;
      break;
    case 'output':
      value = request.output;
      break;
    case 'expected':
      value = request.expected;
      break;
    default:
      throw new Error(selector);
  }
  for (const part of parts) {
    if (value && typeof value === 'object' && !Array.isArray(value) && part in value) {
      value = value[part];
      continue;
    }
    if (Array.isArray(value) && /^\d+$/.test(part)) {
      const index = Number(part);
      if (index < value.length) {
        value = value[index];
        continue;
      }
    }
    throw new Error(selector);
  }
  return value;
}

// Register built-in scorers
ScorerRegistry.registerBuiltin({ name: 'exact_match', handler: (_ctx, req) => exactMatch(req), description: 'Exact string match', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'contains', handler: (_ctx, req) => contains(req), description: 'Substring containment check', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'json_valid', handler: (_ctx, req) => jsonValid(req), description: 'Valid JSON check', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'json_schema', handler: (_ctx, req) => jsonSchema(req), description: 'Validate against a JSON Schema', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'numeric_range', handler: (_ctx, req) => numericRange(req), description: 'Numeric output is in [min, max]', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'regex_match', handler: (_ctx, req) => regexMatch(req), description: 'Regex pattern match', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'levenshtein', handler: (_ctx, req) => levenshtein(req), description: 'Levenshtein edit distance', scope: 'item', isAsync: false });
ScorerRegistry.registerBuiltin({ name: 'llm_judge', handler: (ctx, req) => llmJudge(req, ctx), description: 'LLM-as-judge: ask an LM to score the output against criteria', scope: 'item', isAsync: true });
ScorerRegistry.registerBuiltin({ name: 'correctness', handler: (ctx, req) => correctness(req, ctx), description: 'Managed LLM judge preset for answer correctness', scope: 'item', isAsync: true });
ScorerRegistry.registerBuiltin({ name: 'faithfulness', handler: (ctx, req) => faithfulness(req, ctx), description: 'Managed LLM judge preset for faithfulness to configured context', scope: 'item', isAsync: true });
ScorerRegistry.registerBuiltin({ name: 'goal_success', handler: (ctx, req) => goalSuccess(req, ctx), description: 'Managed LLM judge preset for session goal success', scope: 'session', isAsync: true });
ScorerRegistry.registerBuiltin({ name: 'agent_judge', handler: (ctx, req) => agentJudge(req, ctx), description: 'Managed agent-as-a-judge scorer over trace and tool evidence', scope: 'item', isAsync: true });

// ─── Runner ──────────────────────────────────────────────────────────

/**
 * Run a scorer by name against a request.
 */
export async function runScorer(
  scorerName: string,
  request: ScorerRequest,
  ctx?: ScorerContext,
): Promise<ScorerResult> {
  const config = ScorerRegistry.get(scorerName);
  if (!config) {
    throw new Error(`Scorer '${scorerName}' not found in registry`);
  }

  const scorerCtx: ScorerContext = ctx || {
    runId: randomUUID(),
    correlationId: randomUUID(),
    attempt: 0,
    log: () => {},
  };

  const bound = applyScorerFieldBindings(request);
  if (bound.error) {
    return new ScorerResult({
      score: 0.0,
      passed: false,
      label: 'config_error',
      explanation: `${scorerName} field binding error: ${bound.error}`,
    });
  }
  const result = await config.handler(scorerCtx, bound.request!);
  return mergeResultMetadata(result, bound.metadata);
}

// ─── Helpers ─────────────────────────────────────────────────────────

function applyScorerFieldBindings(
  request: ScorerRequest,
): { request?: ScorerRequest; metadata?: Record<string, any>; error?: string } {
  const cfg = request.config ?? {};
  const metadata: Record<string, any> = {};
  try {
    const output = bindRequestField(
      cfg,
      'output',
      'output_field',
      'output_type',
      request.output,
      metadata,
    );
    const expected =
      request.expected !== undefined || hasFieldBinding(cfg, 'expected_field', 'expected_type')
        ? bindRequestField(
            cfg,
            'expected',
            'expected_field',
            'expected_type',
            request.expected,
            metadata,
          )
        : request.expected;
    const input =
      request.input !== undefined || hasFieldBinding(cfg, 'input_field', 'input_type')
        ? bindRequestField(cfg, 'input', 'input_field', 'input_type', request.input, metadata)
        : request.input;
    return {
      request: { ...request, output, expected, input },
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

function hasFieldBinding(config: Record<string, any>, fieldKey: string, typeKey: string): boolean {
  return config[fieldKey] !== undefined || config[typeKey] !== undefined;
}

function bindRequestField(
  config: Record<string, any>,
  root: string,
  fieldKey: string,
  typeKey: string,
  value: any,
  metadata: Record<string, any>,
): any {
  let selected = value;
  const selector = config[fieldKey];
  if (typeof selector === 'string' && selector.trim()) {
    selected = boundFieldValue(value, selector.trim(), root);
    metadata[fieldKey] = selector.trim();
  }
  const expectedType = config[typeKey];
  const bindingType = fieldBindingExpectedType(expectedType);
  if (bindingType) {
    if (!valueTypeMatches(selected, bindingType)) {
      throw new Error(
        `${fieldKey} selected ${valueTypeName(selected)}; expected ${bindingType}`,
      );
    }
    metadata[typeKey] = bindingType;
  }
  return selected;
}

function fieldBindingExpectedType(value: any): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'score' || normalized === 'classification' || normalized === 'json') {
    return undefined;
  }
  return normalized;
}

function boundFieldValue(value: any, selector: string, root: string): any {
  const prefix = `${root}.`;
  const path =
    selector === root ? '' : selector.startsWith(prefix) ? selector.slice(prefix.length) : selector;
  if (!path) return value;
  let current = value;
  for (const part of path.split('.')) {
    if (!part) {
      throw new Error(`${root}_field ${JSON.stringify(selector)} contains an empty path segment`);
    }
    if (current && typeof current === 'object' && !Array.isArray(current) && part in current) {
      current = current[part];
      continue;
    }
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      const index = Number(part);
      if (index < current.length) {
        current = current[index];
        continue;
      }
    }
    throw new Error(`${root}_field ${JSON.stringify(selector)} was not found`);
  }
  return current;
}

function valueTypeMatches(value: any, expectedType: string): boolean {
  const normalized = expectedType.toLowerCase();
  if (normalized === 'null') return value === null || value === undefined;
  if (normalized === 'bool' || normalized === 'boolean') return typeof value === 'boolean';
  if (normalized === 'number') return typeof value === 'number';
  if (normalized === 'string') return typeof value === 'string';
  if (normalized === 'array') return Array.isArray(value);
  if (normalized === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  return false;
}

function valueTypeName(value: any): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'object') return 'object';
  return typeof value;
}

function mergeResultMetadata(result: ScorerResult, metadata?: Record<string, any>): ScorerResult {
  if (!metadata) return result;
  return new ScorerResult({
    score: result.score,
    passed: result.passed,
    label: result.label,
    explanation: result.explanation,
    metadata: { ...(result.metadata ?? {}), ...metadata },
  });
}

/** Helper methods for ScorerRequest */
export function getRequestConfig(request: ScorerRequest, key: string, defaultValue?: any): any {
  return request.config?.[key] ?? defaultValue;
}

/** Get trace events by type from a ScorerRequest */
export function getTraceEvents(request: ScorerRequest, eventType: string): TraceEvent[] {
  return (request.trace || []).filter(e => e.eventType === eventType);
}

/** Get total tokens from the trace's model calls, or from `trace_eval_context` */
export function getTotalTokens(request: ScorerRequest): number {
  const lmCalls = getTraceEvents(request, 'lm.completed');
  if (lmCalls.length > 0) {
    return lmCalls.reduce((sum, e) => sum + (e.data.total_tokens || 0), 0);
  }
  const total = request.trace_eval_context?.features?.total_tokens;
  return typeof total === 'number' ? total : 0;
}

/**
 * Extract typed tool calls from the trace, or from `trace_eval_context`.
 *
 * Calls read from `trace_eval_context` have no arguments: the platform leaves
 * them out of what it sends a scorer.
 */
export function getToolCalls(request: ScorerRequest): ToolCall[] {
  const calls = extractToolCallsFromEvents(request.trace || []);
  return calls.length > 0 ? calls : toolCallsFromContext(request.trace_eval_context);
}

/** Step fields kept as metadata on a call read from a trace-eval context. */
const CONTEXT_TOOL_CALL_METADATA = [
  'run_id',
  'arguments_ref',
  'arguments_hash',
  'result_ref',
  'result_hash',
  'duration_ms',
  'error_code',
  'error_class',
  'error_safe',
];

/** Read the tool calls of a trace-eval context, in the order they ran. */
function toolCallsFromContext(context: any): ToolCall[] {
  const steps = context?.execution_steps;
  if (!Array.isArray(steps)) return [];
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  // An unset time is 0, not missing.
  const time = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined);
  const calls: ToolCall[] = [];
  for (const step of steps) {
    const name = text(step?.tool_name);
    if (step?.kind !== 'tool_call' || !name) continue;
    const startedAt = time(step.started_at);
    calls.push({
      name,
      spanId: text(step.span_id),
      timestampNs: startedAt === undefined ? undefined : startedAt * 1_000_000,
      startedAt,
      endedAt: time(step.ended_at),
      status: text(step.status),
      metadata: Object.fromEntries(
        CONTEXT_TOOL_CALL_METADATA.filter(key => step[key] != null && step[key] !== '').map(key => [key, step[key]]),
      ),
    });
  }
  return calls;
}

/** Extract typed tool calls from journal events */
export function extractToolCallsFromEvents(events: TraceEvent[] = []): ToolCall[] {
  const calls: ToolCall[] = [];
  const byKey = new Map<string, number>();

  const add = (call: ToolCall | undefined, fallbackKey: string) => {
    if (!call?.name) return;
    const key = call.callId || call.spanId || fallbackKey;
    const existingIndex = byKey.get(key);
    if (existingIndex !== undefined) {
      calls[existingIndex] = mergeToolCalls(calls[existingIndex], call);
      return;
    }
    byKey.set(key, calls.length);
    calls.push(call);
  };

  for (const event of events) {
    const data = isRecord(event.data) ? event.data : {};
    iterToolCallPayloads(data).forEach((payload, index) => {
      add(toolCallFromMapping(payload, event, index), `${eventIdOf(event)}:payload:${index}`);
    });
    if (eventTypeOf(event).includes('tool')) {
      add(toolCallFromMapping(data, event, 0), eventIdOf(event));
    }
  }
  return calls;
}

/** Return tool names in observed call order */
export function getToolCallNames(request: ScorerRequest): string[] {
  return toolCallNames(getToolCalls(request));
}

/** Return tool-call names from typed tool calls */
export function toolCallNames(calls: ToolCall[]): string[] {
  return calls.map(call => call.name).filter(Boolean);
}

/** Return true when the observed trajectory exactly matches expected */
export function toolTrajectoryExact(actual: string[], expected: string[]): boolean {
  return actual.length === expected.length && actual.every((name, index) => name === expected[index]);
}

/** Return true when expected appears as an ordered subsequence */
export function toolTrajectoryInOrder(actual: string[], expected: string[]): boolean {
  if (expected.length === 0) return true;
  let index = 0;
  for (const name of actual) {
    if (name === expected[index]) {
      index += 1;
      if (index === expected.length) return true;
    }
  }
  return false;
}

/** Return true when actual contains expected names with matching counts */
export function toolTrajectoryAnyOrder(actual: string[], expected: string[]): boolean {
  const remaining = new Map<string, number>();
  for (const name of actual) remaining.set(name, (remaining.get(name) || 0) + 1);
  for (const name of expected) {
    const count = remaining.get(name) || 0;
    if (count <= 0) return false;
    remaining.set(name, count - 1);
  }
  return true;
}

/** Compare a tool trajectory using exact, in_order, or any_order semantics */
export function toolTrajectoryMatches(
  actual: string[],
  expected: string[],
  mode: 'exact' | 'in_order' | 'any_order' = 'exact',
): boolean {
  if (mode === 'exact') return toolTrajectoryExact(actual, expected);
  if (mode === 'in_order') return toolTrajectoryInOrder(actual, expected);
  return toolTrajectoryAnyOrder(actual, expected);
}

function iterToolCallPayloads(data: Record<string, any>): Record<string, any>[] {
  const payloads: Record<string, any>[] = [];
  const extendFrom = (value: any) => {
    if (Array.isArray(value)) {
      payloads.push(...value.filter(isRecord));
    }
  };

  extendFrom(data.tool_calls);
  extendFrom(data.toolCalls);
  for (const key of ['normalized_session', 'session', 'trace_session', 'journal_session']) {
    if (isRecord(data[key])) {
      extendFrom(data[key].tool_calls);
      extendFrom(data[key].toolCalls);
    }
  }
  for (const key of ['response', 'output', 'message']) {
    if (isRecord(data[key])) {
      extendFrom(data[key].tool_calls);
      extendFrom(data[key].toolCalls);
    }
  }
  if (Array.isArray(data.choices)) {
    for (const choice of data.choices) {
      if (isRecord(choice?.message)) {
        extendFrom(choice.message.tool_calls);
        extendFrom(choice.message.toolCalls);
      }
    }
  }
  return payloads;
}

function toolCallFromMapping(
  payload: Record<string, any>,
  event: TraceEvent,
  index: number,
): ToolCall | undefined {
  const fnPayload = isRecord(payload.function) ? payload.function : {};
  const eventType = eventTypeOf(event);
  const name = stringOrUndefined(
    firstPresent(
      payload.name,
      payload.tool_name,
      fnPayload.name,
      eventType.includes('tool') ? event.name : undefined,
    ),
  );
  if (!name) return undefined;
  const callId = stringOrUndefined(
    firstPresent(
      payload.call_id,
      payload.tool_call_id,
      payload.id,
      eventType.includes('tool') ? event.correlationId : undefined,
    ),
  );
  const rawArgs = firstPresent(payload.arguments, payload.args, fnPayload.arguments);
  return {
    name,
    arguments: decodeArguments(rawArgs),
    callId,
    spanId: stringOrUndefined(payload.span_id) || event.correlationId,
    timestampNs: numberOrUndefined(payload.timestamp_ns) || event.timestampNs,
    startedAt: numberOrUndefined(payload.started_at),
    endedAt: numberOrUndefined(payload.ended_at),
    status: stringOrUndefined(payload.status) || statusFromEventType(eventType),
    metadata: toolCallMetadata(payload, event, index),
  };
}

function toolCallMetadata(
  payload: Record<string, any>,
  event: TraceEvent,
  index: number,
): Record<string, any> {
  const metadata: Record<string, any> = {
    source_event_id: eventIdOf(event),
    source_event_type: eventTypeOf(event),
    source_index: index,
  };
  for (const key of [
    'arguments_ref',
    'args_ref',
    'arguments_hash',
    'args_hash',
    'result_ref',
    'result_hash',
    'output_ref',
    'output_hash',
    'duration_ms',
    'error_code',
    'error_message_sanitized',
  ]) {
    if (payload[key] !== undefined && payload[key] !== null) metadata[key] = payload[key];
  }
  if (isRecord(payload.attributes_safe)) metadata.attributes_safe = payload.attributes_safe;
  return metadata;
}

function mergeToolCalls(existing: ToolCall, incoming: ToolCall): ToolCall {
  return {
    name: incoming.name || existing.name,
    arguments: incoming.arguments !== undefined ? incoming.arguments : existing.arguments,
    callId: incoming.callId || existing.callId,
    spanId: incoming.spanId || existing.spanId,
    timestampNs: existing.timestampNs || incoming.timestampNs,
    startedAt: existing.startedAt || incoming.startedAt,
    endedAt: incoming.endedAt || existing.endedAt,
    status: incoming.status || existing.status,
    metadata: { ...existing.metadata, ...incoming.metadata },
  };
}

function decodeArguments(value: any): any {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function firstPresent(...values: any[]): any {
  return values.find(value => value !== undefined && value !== null);
}

function stringOrUndefined(value: any): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text || undefined;
}

function numberOrUndefined(value: any): number | undefined {
  if (value === undefined || value === null || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
  }
  return undefined;
}

function statusFromEventType(eventType: string): string | undefined {
  if (eventType.endsWith('.started')) return 'started';
  if (eventType.endsWith('.completed')) return 'completed';
  if (eventType.endsWith('.failed')) return 'failed';
  return undefined;
}

function isRecord(value: any): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function eventTypeOf(event: TraceEvent): string {
  return event.eventType || (event as any).event_type || '';
}

function eventIdOf(event: TraceEvent): string {
  return event.eventId || (event as any).event_id || '';
}

/** Execute the SDK-core assertion scorer locally (Node/native worker surface). */
export function structuredAssertions(request: ScorerRequest): ScorerResult {
  const native = loadNativeBindings();
  return new ScorerResult(JSON.parse(native.structuredAssertions(JSON.stringify(request))));
}
ScorerRegistry.registerBuiltin({
  name: 'structured_assertions',
  handler: (_ctx, req) => structuredAssertions(req),
  description: 'Bounded assertions over JSON',
  scope: 'item',
  isAsync: false,
});
