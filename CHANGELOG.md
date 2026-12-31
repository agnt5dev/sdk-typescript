# Changelog

All notable changes to the AGNT5 TypeScript SDK are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `client.principal(userId)` (preview) names one of your own users. `connectLink('github', { returnTo })` makes a one-time link where that person connects their account at a provider, and `accounts.list()` lists the accounts they connected, with each one's state and scopes and never a token. Both need an API key with the new `accounts` scope. The link's `url` is a secret for that person, so `console.log` hides it; `JSON.stringify` doesn't.
- `client.principal(userId).accounts.revoke(connectedAccountId)` (preview) disconnects one of a person's accounts. AGNT5 stops using it within 30 seconds, deletes its copy of the token and asks the provider to revoke it. A key the person pasted keeps working at its provider until they delete it there. Revoking twice changes nothing, and an id the person has no account with rejects with `ConnectedAccountNotFoundError`.
- `accounts.list()` (preview) says why an account can't be used: `reason`, such as `'access_removed'` or `'permission_missing'`, `reasonSince` and `missingScopes`. An account that lacks a scope one agent needs stays `'active'`, because it still works for the others.
- `CredentialBrokerError`, with a `code` and `retryable`, for a refused call: `code` is `'scope_required'` for a key without the `accounts` scope. Its subclass `ConnectLinkError` has the `reason` a link can't be made: `'provider_not_supported'`, `'no_oauth_app'` or `'return_to_not_allowed'`.
- `await ctx.now()` returns the run's current time as a `Date` and records it, so a replay reads the same time.
- `maxParallelTools` on `Agent` limits how many tool calls of one model reply run at once. With 1, they run one at a time in the order of the reply, for tools that depend on an earlier call, such as "click" then "type". The default is no limit. It counts the agent's own calls: an agent it calls has a limit of its own. A run under way can go on under another limit.

### Changed

- An agent runs the tool calls of one model reply together instead of one after another. Three lookups that take 2 s each take about 2 s, not 6. The model still gets the results in the order it made the calls, and a resumed run replays the finished calls and runs only the others.
  - **Check tools that rely on an earlier call of the same reply being done**, such as "click" then "type" on one page: the second may now start before the first is done. Give that agent `maxParallelTools: 1`, or do both in one tool call.
  - **Check a `beforeTool` that allows or refuses a call by what earlier calls did**, such as a spending limit: it now runs for every call that runs together before any of them starts, so it can't see what the others are about to do. Count in the callback itself as it allows a call, or give that agent `maxParallelTools: 1`.
  - These keep their place in the reply, with nothing running beside them: a tool that waits for the user, needs confirmation or has `durable: false`; a handoff; the sandbox tools that run code or write files; and `load_skill` when a skill of the agent comes with files.
  - Two calls to agents that work in the same sandbox run one after the other, and so does a call to an agent that works in a sandbox the calling agent uses. `beforeTool` and `afterTool` callbacks run one at a time, in call order.
  - Calls still run one at a time where a resumed run finds the work of its tools by the order it was done in: when the runtime doesn't record each tool call, when an agent inside a hosted run isn't given the run's `ctx`, and with a local context, which includes `ChatBot` and a workflow you call directly. Without a hosted run, `agent.run(input)` with no context runs them together, unless `AGNT5_STORAGE` is `sqlite`.
  - In a hosted run, they also run one at a time for an agent with both a `beforeTool` and an `afterTool` callback, so that a run under way during the upgrade finds what the callbacks recorded.
  - When one call fails, the others finish. An error that stops the run is raised once they have, and the `afterTool` callbacks after it wait for the run's next attempt.
- **Breaking for misconfigured workers:** a worker whose own settings keep it from recording steps in the runtime refuses `ctx.step`, `ctx.sleep` and `ctx.now` with an `ActivationError` (`DURABILITY_UNAVAILABLE`), which names the setting and the fix. That is a worker with `AGNT5_DURABLE_ACTIVATION_MODE=disabled`, or with an `AGNT5_ACTIVATION_ARTIFACT_SHA256` that isn't a SHA-256 or doesn't match its deployment. Before, it logged a warning and kept steps in memory, so a restart ran finished steps again and started pauses over. Runtimes that offer no durable steps, serverless workflows and local contexts work as before. It takes effect once this SDK is built on the sdk-core release after 0.7.5; until then such a worker still only logs the warning.
- A run started with `Client` from inside a run names that run as its parent: `run`, `submit`, `stream`, `events` and `batch`, in a worker and in a serverless handler, as the Python SDK does. The Runs page shows it under the run that started it, and a runtime that keeps a dev session's saved data apart gives it the same data. A per-user agent that calls and waits for its own instance is refused at once instead of waiting forever. `parentRunId` and `rootRunId` you pass still win, and so does a `parent_run_id` in a batch's or an item's `metadata`.
- Update the native worker to SDK Core 0.7.4. A workflow's saved state is read under its run and lease, as it was already written. A finished run's result is kept and sent again while the runtime can't take it, instead of being dropped after about 9 seconds and the run executed again. A run carries on when the worker's session expires, which happens once an hour.
- `agent_judge` tells the model which fields to return and that the score runs from 0 to 1. It did neither, so a model could score on a larger scale, and a failing verdict was then capped to 1 and passed.
- `agent_judge` reports an error when the model's score is outside 0 to 1, instead of capping it. If your own prompt, criteria or `output_schema` asks for a larger scale, such as 1 to 5, change it to 0 to 1 or use `choice_scores`. Other judges still cap the score.
- A child run fails to start when its parent step can't be started, as in the Python and Go SDKs. Under a step write, the parent's start is recorded before the child begins. When both that write and the `BeginActivation` that replaces it failed, the SDK ignored the error and began the child anyway, under a parent the runtime might not have as active. The child call now rejects with the parent's error, and the child's function doesn't run. The next child call in the step tries the parent again.

### Removed

- Tools no longer read simulated failures from the run's metadata. The setting was an unfinished, undocumented part of evals that nothing in AGNT5 ever wrote.

### Fixed

- On Node 20 and 22, a worker no longer gets slower with each run that uses steps or calls a function in a workflow. Every such run left something behind that Node then visited for each promise, until the worker restarted.
- Messages that `ConversationMemory.add` adds at the same time in one process are all kept, and so are keys that `StateManager.set` sets at the same time. One could replace the other, which tool calls that run together make likelier.
- Calls that overlap on a `Sandbox` with a provider share one instance. Each call made before the first instance had started made its own, and `close()` destroyed only the last. `close()` also destroys an instance that is still starting.
- On edge runtimes, a model keeps its reasoning between the steps of an agent's tool loop. Claude's thinking and OpenAI's reasoning now go back to the model with the result of the call they led to. Before, they were dropped, so the model started each step without the reasoning behind its last call. The earlier reasoning counts as input tokens. It is left out when the recorded reply, with the provider's full response, would pass 224 KiB. A run started on an older version resumes as it would have there.
- On edge runtimes, `reasoningEffort` reaches the Claude models that take it. It was dropped before. `none` and `minimal` are sent as `low`, Claude's lowest level.
- **What a finished step changed with `ctx.set` or `ctx.delete` comes back when its run goes on.** A finished step isn't run again on the next worker, and what it had changed in the workflow's state was lost: after every answered `waitForUser`, after an answered `waitForSignal` on a pull worker, and when a worker was lost. `ctx.get` then returned `undefined` or an older value. A step now records its last change to each key with its outcome, and a run that skips the step makes those changes again. That covers deletes, a list or object the step read and edited in place, steps inside steps, tools, and a failed step whose error the workflow catches. When steps side by side change one key, the later change wins. It takes effect once this SDK is built on the sdk-core release after 0.7.5, and only on a runtime that offers `activation_replay_evidence_v1`. On other runtimes state is lost as before, and the worker says so once when it starts. `AGNT5_STEP_STATE_RECOVERY=off` on a worker turns it off.
  - **A value that can't be recorded can stop a run.** A step can record 64 KiB. Past that its largest values are left out, and so are values JSON can't hold: a function, a symbol, a `BigInt` or an object that refers to itself. The step still succeeds. But if the next worker has no saved state with the value, `ctx.get` of that key throws `StateLoadError` with `retryable: false`, and the run isn't tried again. Only `ctx.sleep`, and `waitForSignal` on a push worker, save the state, so this can happen after an answered `waitForUser` too. Before, `ctx.get` returned `undefined` or the default. Set or delete the key to go on without the value, or catch the error.
  - Other values come back as JSON holds them, as after a `ctx.sleep`: a `Date` as text, and a key set to `undefined` as deleted, so `ctx.get(key, fallback)` returns the fallback for it.
- **What a finished step changed with `ctx.set` or `ctx.delete` comes back when its run goes on.** A finished step isn't run again on the next worker, and what it had changed in the workflow's state was lost: after every answered `waitForUser`, after an answered `waitForSignal` on a pull worker, and when a worker was lost. `ctx.get` then returned `undefined` or an older value. A step now records its last change to each key with its outcome, and a run that skips the step makes those changes again. That covers deletes, a list or object the step read and edited in place, steps inside steps, tools, the callback of `lm.stream`, and a failed step whose error the workflow catches. When steps side by side change one key, the later change wins. It takes effect once this SDK is built on the sdk-core release after 0.7.5, and only on a runtime that offers `activation_replay_evidence_v1`. On other runtimes state is lost as before, and the worker says so once when it starts. `AGNT5_STEP_STATE_RECOVERY=off` on a worker turns it off.
  - **A value that can't be recorded can stop a run.** A step can record 64 KiB. Past that its largest values are left out, and so is a value that is one of these, or holds one at any depth, because JSON would refuse or change it: a `Set`, a `Map`, an `Error`, `NaN`, `Infinity`, a function, a symbol, a `BigInt` or an object that refers to itself. The step still succeeds, and the worker logs a warning without the key or the value. But if the next worker has no saved state with the value, `ctx.get` of that key throws `StateLoadError` with `retryable: false`, and the run isn't tried again. Only `ctx.sleep`, and `waitForSignal` on a push worker, save the state, so this can happen after an answered `waitForUser` too. Before, `ctx.get` returned `undefined` or the default. Set or delete the key to go on without the value, or catch the error.
  - Other values come back as JSON holds them, as after a `ctx.sleep`: a `Date` as text, an instance of a class as a plain object, an object without its `undefined` fields, and a key set to `undefined` as deleted, so `ctx.get(key, fallback)` returns the fallback for it.
- **What a finished step changed with `ctx.set` or `ctx.delete` comes back when its run goes on.** A finished step isn't run again on the next worker, and what it had changed in the workflow's state was lost: after every answered `waitForUser`, after an answered `waitForSignal` on a pull worker, and when a worker was lost. `ctx.get` then returned `undefined` or an older value. A step now records its last change to each key with its outcome, and a run that skips the step makes those changes again. That covers deletes, a list or object the step edited in place, steps inside steps, tools, and a failed step whose error the workflow catches. When steps side by side change one key, the later change wins. It takes effect once this SDK is built on the sdk-core release after 0.7.5, and only on a runtime that offers `activation_replay_evidence_v1`. On other runtimes state is lost as before, and the worker says so once when it starts. `AGNT5_STEP_STATE_RECOVERY=off` on a worker turns it off.
  - **Code that holds a list or object keeps it.** When a skipped step had edited it in place, or had set a copy with parts of it, the object your code already got or set is updated, and not replaced. So `report.approved = true` after such a step still counts. An object with an accessor, a read-only key or no room for new keys is replaced.
  - **The callback of `lm.stream` runs again on a replay,** and gets the text as one chunk. What it changes counts then, as for code outside steps, so changes to the state that it makes late or asynchronously aren't lost. Only a stream that failed records what its callback changed, because its callback doesn't run again.
  - **Side by side, keep to one key per step.** When steps side by side edit one list in place, the next worker can miss an entry. When the workflow edits a list while a step runs that read it, or while a single step runs, the edit can count twice on the next worker. `results.push(await ctx.step(...))` for several steps at once is fine: each result counts once.
  - **A value that can't be recorded can stop a run.** A step can record 64 KiB. Past that its largest values are left out, and so is a value that is one of these, or holds one at any depth, because JSON would refuse or change it: a `Set`, a `Map`, an `Error`, a `RegExp`, an `ArrayBuffer`, a typed array or `Buffer`, an invalid `Date`, `NaN`, `Infinity`, a function, a symbol, a `BigInt` or an object that refers to itself. The step still succeeds, and the worker logs a warning without the key or the value. But if the next worker has no saved state with the value, `ctx.get` of that key throws `StateLoadError` with `retryable: false`, and the run isn't tried again. Only `ctx.sleep`, and `waitForSignal` on a push worker, save the state, so this can happen after an answered `waitForUser` too. Before, `ctx.get` returned `undefined` or the default. Set or delete the key to go on without the value, or catch the error.
  - Other values come back as JSON holds them, as after a `ctx.sleep`: a `Date` as text, an instance of a class as a plain object, an object without its `undefined` fields, `undefined` in a list as `null`, and a key set to `undefined` as deleted, so `ctx.get(key, fallback)` returns the fallback for it.
  - When a value was too large to record, the run then slept, and the workflow's own code sets the key again and edits it after the step, that step's change is missing until a later step brings it back. The worker logs a warning.
  - Editing a `Set` or a `Map` in place inside a step isn't noticed. Call `ctx.set` after the edit.
  - The type of `StateLoadError.retryable` is now `boolean`. It was always `true`, and is `false` for a value that can't be brought back.
  - On a push worker, a run that waited for a signal and then slept goes on from the state the sleep saved, not from the older state the signal wait saved. This too needs a runtime that offers the capability.
  - Code outside steps still runs again on top of the state a sleep saved, so `n = n + 1` there counts twice, as before. Put it in a step.
  - **Runs in progress when you upgrade** go on. Steps that finished on an earlier version recorded no changes, so theirs stay lost. A key that an earlier version's step changed after this version's did can come back with this version's value. **If you roll back,** runs go on with 0.14.0, which ignores the recorded changes and loses state as before, and a value that was already lost reads as `undefined` again.
- Two steps, or two pauses, with the same name both run. In a serverless workflow and in a local context, a second `ctx.step` with the same name got the first one's result, and in a serverless workflow a second `ctx.sleep` with the same name, or with no name and the same length, was skipped. On a worker, a second named pause was skipped. Each call is now its own, and so is each explicit `key`. A step called inside another step is counted apart from the workflow's own, so a resumed run can't mix up their results. A run that began on an earlier version keeps the old answers for the names it had already saved, and logs a warning when a later call gets one. A step with a `key` that is tried again after it failed is the same step, so the finished steps inside it don't run again. **One case stays as it was:** a serverless workflow or a local context goes on from a failed step to another call of that name, as in a retry loop, and the error can't be restored. After a resume, that name's calls get the results that finished, in order, and a further call gets the last one again and doesn't run. If the run stopped inside a later call, the next call goes on with that one. A warning names the step; to keep the calls apart, give each its own `key`. An error can be restored when it is one of JavaScript's or the SDK's own classes, a `DOMException` such as a timeout, or a value that isn't an object, and its own fields hold only text up to 1 KB, numbers and booleans, and its message is at most 4 KB. A resumed run then throws it again just as it was. A class of your own, a `cause`, headers or a field whose name suggests a secret, such as `api_key`, can't be restored. Neither can an error whose text shows a common form of a secret: the user info in a URL, a query parameter or an HTTP header whose name suggests a secret, or a token after `Bearer` or `Basic`. Of such an error only the class name is saved, so credentials in it don't get into the run's record. That catches common forms, not every secret, so keep credentials out of error texts.
- An attempt that lost its lease no longer affects the attempt that replaced it on the same worker. When a lease expires while its attempt is still running, the runtime hands the run out again. Both attempts then answered under the run's ID, so the first one's refusal could end the second, and the first one's end left the second impossible to cancel. Each attempt now answers for itself, the earlier one is stopped when the run arrives under a new lease, and an attempt that was replaced or refused sends no more events. The full fix also needs an SDK Core release that keeps the two attempts apart: up to 0.7.5, the end of the first attempt still drops the second one's answer.
- `waitForResult` and `waitForOutput` keep waiting when the server answers 503, as it does while it restarts, until their own timeout. One 503 used to end the wait. If the server still answers 503 at the timeout, the error says so. A workflow that calls a child workflow also keeps waiting for it, instead of failing the call.
- A workflow that uses `ctx.state` completes when the worker replaced its session while the workflow ran. A worker replaces its session every hour, and the workflow's final state was saved under the session it started with, so the runtime refused it and the run failed with `worker session is not active` though its work was done.
- A step, tool, child, function or model call that failed earlier throws its recorded error when the run is retried or replayed, as in the Python SDK, instead of an `ActivationError` that says `activation has an unknown external outcome`. A workflow that catches the error takes the same branch, and a saga runs its compensations. The error has the same `message` and `name` as the first time, such as a step timeout's `TimeoutError`, so an agent's model reads the same text. An error recorded by an earlier SDK version has its class name as its `name`. Its `code` is the code the failure was recorded under, such as `STEP_FAILED`. `instanceof` works for JavaScript's own error classes and the SDK's, but not for yours, so check `name` or `message` for those. A call whose worker was lost still throws the `ActivationError`.
- `ctx.now()` in a child workflow that a function runs with `executeChildWorkflow` returns the function's run time and is recorded in that run. It read the machine's clock, and read it again when a serverless function resumed.

## [0.14.0] - 2026-12-23

### Added

- `usage.webSearchRequests` counts the provider-hosted web searches a model call is billed for, from OpenAI, Anthropic and Google, on the native worker and on edge runtimes. The count also goes with the model call's completion event and its durable record, so a run's cost can include search fees. Google may leave uncited queries out of its response, so its count can be low.
- Step writes. When the runtime offers `activation_writes_v1` and assigns a run with nothing recorded (`activations_recorded=none`), an ordinary durable step (`ctx.step`, string or declared) no longer calls `BeginActivation` before it runs and `CompleteActivation` or `FailActivation` after. The worker runs the step, then sends one `WriteActivations` write with the step's identity, the attempt it ran, its start time and its outcome, and the runtime records the same `started` and settled records in one append. Writes from every run on the worker share sdk-core's write queue, which batches them into calls and resends a write the runtime asks to retry.
  - A step still running after 1 s has its start written on its own, so it shows as running; its outcome follows once that write is answered. A child run started inside such a step first has its parent's start written; if the runtime doesn't record it, the parent step is begun with `BeginActivation` before the child starts. Model calls and tools inside a step don't need this.
  - When the runtime says the step already has a recorded state (`DECIDED`), or doesn't take step writes (`UNSUPPORTED`, or `UNIMPLEMENTED` from the call), the step goes to the classic calls. The output the body already produced is recorded only if `BeginActivation` admits the attempt that ran; a recorded result is returned in its place, and any other attempt runs the body again, as an ordinary retry would. This holds when an earlier send of the write may have landed, too, and then a long step whose start was written is begun again rather than settled under its start: the landed outcome is replayed, not sent a second time. The invocation then uses the classic calls for the rest of its steps. `REFUSED` raises the error the classic call would have.
  - A runtime that doesn't take step writes turns them off for the worker session, with one warning in the log from sdk-core naming what triggered it; a session that registers again uses them if the runtime offers them. sdk-core's queue logs a `DECIDED` fallback at info; the SDK adds no line of its own.
  - sdk-core's queue drops a waiting write once its caller stops waiting for the answer. The TypeScript SDK can't do that: a native call runs to completion once it starts, so a write handed to the queue is always sent, and the runtime decides it.
  - A failed attempt the runtime leaves retry-ready is written again as the next attempt.
  - A run assigned without the mark, such as a retry or a resume, model calls, tools, functions, children and timers always use the classic calls. `AGNT5_ACTIVATION_WRITES=classic` stops advertising the capability and keeps every step on the classic calls.

### Changed

- Update the native worker to SDK Core 0.7.3, which adds `WriteActivations`, the shared step write queue and web search usage.

### Fixed

- An `llm_judge` whose prompt template uses `{{context}}` gets the run's trace: which steps ran, in what order, and their errors. It got `undefined` unless the judge was configured with a context, so a judge made in Studio couldn't see what the agent did. A configured context is still used first. The trace has no tool arguments or results, and is cut at `max_evidence_chars` (20,000 characters by default). `{{context.field}}` picks one value from the full trace, with the same limit.

## [0.13.3] - 2026-12-18

### Changed

- Update the native worker to SDK Core 0.7.1. Empty traces fail glassbox scoring, and Google models also accept the `gemini/` prefix.

### Added

- A pull worker can take more runs at once than `AGNT5_MAX_CONCURRENCY` while it keeps up, which suits agent runs that mostly wait on model and tool calls. The worker measures how late a timer on its event loop fires, four times a second, and reports it to sdk-core. sdk-core then raises the limit a few slots at a time, and only while the worker is using the slots it has, up to `AGNT5_CONCURRENCY_CEILING` (at most 100, and never past `AGNT5_MAX_SLOTS`). When the delay reaches `AGNT5_RUNTIME_LAG_LIMIT_MS` (default 50), or reports stop, the limit falls back to `AGNT5_MAX_CONCURRENCY`. Growth is off unless `AGNT5_CONCURRENCY_CEILING` is set, and a `maxConcurrency` passed to `Worker` stays a hard limit.

### Fixed

- `traceScorer` fails an empty or missing trace with "No trace provided for glassbox scoring". Limits such as `maxTokens`, `maxLmCalls`, `durationUnder` and `noErrors` hold when there are no events, so a scorer that received none passed whatever the agent did. A missing trace threw. A scorer that passed only for that reason now fails.
- On edge runtimes (Cloudflare Workers, Vercel Edge, and Node.js without the native addon), a strict JSON schema is now rewritten into the form OpenAI's strict mode accepts, as the native path already does. A `jsonSchemaFormat()` schema or a strict tool's parameters with an optional property, or an object without `additionalProperties: false`, used to fail on the edge path with a 400 (`Invalid schema for response_format`) before the model ran. Every object that declares `properties` is closed and lists all of them in `required`; an optional scalar with no default, and an optional property that refers back into a recursive definition, may also be `null`; a one-entry `allOf` and a `$ref` with sibling keywords become a one-entry `anyOf`; a root `$ref`, as zod-to-json-schema emits, is replaced by its definition. The rewrite applies to the OpenAI Responses API, Azure OpenAI, and Chat Completions on `api.openai.com`; other OpenAI-compatible backends still get the schema as written. Free-form objects and `oneOf` are still sent as written, so strict mode rejects them on every runtime; send those with `strict: false`.
- A workflow that answers two or more `waitForUser` pauses and then calls `ctx.sleep` no longer asks the last question again when the sleep ends, and a timer that fired after an answer is no longer forgotten when a later timer fires. A timer's resume still carries the answers and completed steps recorded at the run's last pause, which lack that pause's own answer and any timer that fired since, and the worker read those instead of the full set the sleep had saved. It now loads the sleep's saved answers and completed steps first and the resume's on top, as the Go SDK does. One answer before a sleep already worked.
- `getToolCalls`, `getToolCallNames` and `getTotalTokens` work in a deployed scorer. They read only `request.trace`, which the platform doesn't send, so a scorer saw no tool calls and zero tokens. They now fall back to `request.trace_eval_context`, which it does send. Calls read from there have a name, status and timing, but no arguments, which the platform leaves out.

## [0.13.2] - 2026-12-12

### Changed

- The worker's journal flusher, from sdk-core 0.6.2, sleeps until an event is queued instead of waking every 50 ms, so an idle worker no longer drains an empty queue twenty times a second. The first event after a quiet spell goes out at once, and a finished run's completion no longer waits for the next tick. Core-metric observations are built only when `AGNT5_CORE_METRICS_LOGS=1` turns their log line on.

### Fixed

- A run whose attempt no longer owns it is no longer logged as `run.failed`. When a run is cancelled, or another attempt takes over its lease, the runtime refuses the attempt's next durable call with `STALE_AUTHORITY`. The worker now logs that attempt as `run.superseded`, a warning, since the refusal doesn't say whether the run was cancelled or its lease moved, and logs `run.cancelled` when the runtime says the activation was cancelled or the run's `ctx.signal` is aborted. Each line carries a `reason`: `stale_authority`, `activation_cancelled` or `cancel_signal`. A pull attempt, the default, then answers as cancelled, so the worker no longer sends, and retries, a `CompleteJob` that the lease fence refuses (`lease fence mismatch ... run is already terminal`). A cancelled run's line now goes through the run's logger as `run.cancelled | ...` instead of `🛑 Invocation cancelled` on the console. A cancel repeated for the same run changes nothing. A push attempt still reports its failure to the runtime as before; only its log line changes. Any other error fails the run as before.

## [0.13.1] - 2026-12-12

### Fixed

- A workflow can pause after its earlier steps returned more than about 175 KB, on a runtime that offers resume state by reference (`resume_state_by_reference_v1`). `waitForUser`, `waitForSignal` and a durable sleep no longer send step results the runtime already recorded; on resume those steps replay from the runtime without running again. A pause used to carry every earlier step result, so a large enough run failed at the pause with `journal record exceeds the 1048576 byte beta limit`, after its work was done. Earlier answers, signal payloads and workflow state still ride the pause. On a runtime without the capability, a pause is the same as before.

- A step or durable tool that returns nothing (`undefined`) is recorded once and returns `undefined` on replay without running again. A workerless or standalone step used to read as never run, so it ran again, side effects included, on every resume; a step whose result crossed a pause in a managed worker did the same. On a durable activation, the step or tool ran and then failed while recording its result, leaving the activation neither completed nor failed. Every path now records "completed with no value" as `{"$agnt5":"undefined"}`. Other results are recorded as before, and a result that is itself shaped like that marker is wrapped as `{"$agnt5":"value","value":...}`. Steps and tools use their own marker rather than the `{"version":1,"kind":"undefined"}` envelope of functions and child workflows: earlier releases stored step and tool results unwrapped, so a result recorded by an earlier release that happens to look like that envelope still replays as the object it was. **Rollback:** a run paused by this release and resumed by an older SDK receives the marker object instead of `undefined` from a step that returned nothing. Don't roll workers back to an earlier release while runs are paused.
- A step or tool whose result can't be stored as JSON, such as a `BigInt`, fails its activation without a retry instead of leaving it open. Declared steps accept `undefined` and no longer ask you to return `null` instead.
- An agent invoked directly, without gateway-managed history, no longer erases its session's conversation when the history can't be read. A gateway error, a failed request or a malformed response used to be read as an empty history, and the agent answered without it and then saved its one turn over everything stored. So did a stored history the gateway could not parse, which it returns as a `null` state. The run now fails with a `StateLoadError` and the stored history is unchanged. A session with no history yet still starts empty.

### Added

- Export `StateLoadError`, a `StateError` thrown when stored state can't be read. It carries `entityType`, `entityKey`, `scope` and `scopeId`. Its `retryable` property is `true` as a hint to your code: nothing was written, so trying the read again is safe. Neither the SDK nor the platform retries it for you. The Python SDK raises an error of the same name.

### Changed

- Build the native module on `agnt5-sdk-core` 0.6.1, up from 0.5.0. The worker now advertises `resume_state_by_reference_v1`, so the pause change above takes effect on a runtime that offers it.

### Security

These come with `agnt5-sdk-core` 0.6.1 and apply to what runs through the native module.

- Native Gemini model calls send the Google Gemini API key in the `x-goog-api-key` header instead of the request URL. Connection and timeout errors used to print the URL, key included, into error messages, run events, spans and logs. Transport errors from every native model provider also redact credential query parameters such as `key=`. The TypeScript edge providers are unchanged.
- Workers export telemetry only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. Workers without it used to send logs, traces and metrics in plaintext to `grpc.agnt5.com:3418`; now they keep them in the process and log one warning at startup saying export is off. The per-signal `OTEL_EXPORTER_OTLP_*_ENDPOINT` variables don't turn export on. `OTEL_SDK_DISABLED=true` turns export off. An `https://` endpoint now uses TLS. Workers that AGNT5 runs and `agnt5 dev` set the endpoint and are unchanged.
- **Breaking:** MCP stdio servers no longer inherit the worker's environment. They get only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER` (the Windows equivalents on Windows) plus the variables in their config's `env`. Proxy and certificate settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`), `TMPDIR`, `LANG`, `LC_*` and keys a server picked up implicitly, such as `GITHUB_TOKEN`, no longer reach it. Pass what a server needs in `env`, or pass the whole environment on purpose with `env: { ...process.env, ... }`. A server that exits before answering has its last stderr lines logged at warn.
- MCP stdio servers are killed when their transport is dropped, and their stderr is read continuously, so a server that logs heavily no longer stops answering once the pipe fills.

## [0.13.0] - 2026-12-05

### Added

- Images, PDFs and audio in model calls. A message's `content` can be a string or a list of `TextPart` and `FilePart` objects, in the Vercel AI SDK's shapes: `{ type: 'text', text }` and `{ type: 'file', data, mediaType, filename? }`, where `data` is a `Uint8Array` (or `Buffer`), an `ArrayBuffer`, a base64 string or a base64 data URL. The parts reach the provider in the order given. `userMessage` and `assistantMessage` take the same content; `systemMessage` stays text only. `TextPart`, `FilePart`, `ContentPart` and `Content` are exported.
- OpenAI (Responses, and Chat Completions on api.openai.com), Anthropic and Google take files, for the media types each model accepts: images on vision models, PDFs where the provider reads documents, and wav and mp3 audio on Gemini and OpenAI's `-audio` chat models. Media types are normalized before they are sent (lower case, no parameters, `image/jpg` as `image/jpeg`). Model ids match in any case. A model or media type the SDK doesn't know goes to the provider, which decides.
- A list of text parts with no file is sent as plain text, the parts joined with newlines, in every role, including tool results and assistant tool calls, and to providers that take no files.
- A durable model call digests a file by its media type, SHA-256, size and filename, never its bytes, so the same file in any data form gives the same replay key. The journal record shows each file's media type, filename and size, not its data.
- Three errors, raised before any provider call so a file is never dropped silently, and none retryable, even under a durable call's `idempotent_retry` policy: `InvalidDataContentError` for a missing or malformed media type, an empty file, or data that doesn't decode (with the data as `content`); `UnsupportedFunctionalityError` for a file the provider, model or message role can't take (any file on another provider, a file in a system message, audio on Claude), with `functionality`, `provider` (a short id such as `openai`, `anthropic`, `google`, `bedrock`, `azure-openai`, `groq` or `openai-compatible`) and, when the model is the reason, `model`; and `FileTooLargeError` above 20 MiB per file or 50 MiB per call, with `limit`, `limitBytes` and `sizeBytes`. Each extends `AGNT5Error` and keeps the native error as its `cause`. `AGNT5Error` now accepts `{ cause }`.
- The edge providers (workerd, edge-light) send and refuse files exactly as the native path does, checked against sdk-core's shared fixtures in `test-fixtures/lm/`.

### Changed

- `Message.content` is now `Content`, a string or a list of parts. A message with string content sends exactly the request it sent before, and its durable replay key doesn't change. **Upgrade:** narrow with `typeof message.content === 'string'` where you read it as a string.
- The native binding builds on sdk-core 0.5.0.
- URL file data (`https://...` strings and `URL` objects) fails with `UnsupportedFunctionalityError` until downloads arrive in a later release. Download the file in your code and pass the bytes.
- Files in tool results, generated files and `agent.run` with parts come in later releases.
- The native binding is ready for sdk-core 0.4.0. It refuses an activation decision it doesn't handle, such as the tool policy's `APPROVAL_REQUIRED` and `DENIED`, with an `UNSUPPORTED_DECISION` error instead of failing to build, and builds `BeginActivationRequest` so new fields keep their defaults. This SDK doesn't advertise `tool_policy_v1`, so the runtime doesn't send those decisions to it.

### Fixed

- The native binding builds against an sdk-core that adds fields to a trigger declaration. New fields, such as an agent trigger's routing fields, keep their defaults until this SDK declares them.

## [0.12.4] - 2026-12-01

### Fixed

- Gemini answers no longer stop at 2,048 output tokens when `maxOutputTokens` is unset, through sdk-core 0.3.17. Gemini 3.x counts its thinking tokens against the output limit, so in 0.12.3 ordinary answers from the native Google provider often ended with `finishReason: MAX_TOKENS`. With no limit set, Gemini now applies the model's own output limit (65,536 tokens on current models). An explicit `maxOutputTokens` is still sent. The edge Google provider already worked this way.

### Upgrade

- The native binding builds on sdk-core 0.3.17.

## [0.12.3] - 2026-12-01

### Fixed

- Claude web search answers cite their sources, through sdk-core 0.3.16 and in the edge Anthropic provider. `web_search_20260209` defaults to dynamic filtering, where Claude searches from inside code execution and answers without citations, so `citations` stayed empty for Claude in 0.12.2. Web search is now called directly (`allowed_callers: ['direct']`), so the answer cites the pages it used. Search-heavy answers use more input tokens as a result.

### Upgrade

- The native binding builds on sdk-core 0.3.16.

## [0.12.2] - 2026-11-30

### Added

- Responses from `LM` carry `citations`, the sources the provider cited, as `Citation { url, title?, citedText? }`, and an empty list when it cited none. Claude and Gemini fill it when built-in web search grounds an answer, on `generate()` and on the completed chunk of `stream()`, with native bindings and in edge environments such as Cloudflare Workers. Gemini's `url` is a `vertexaisearch.cloud.google.com` redirect, with the source's domain as `title`. A durable model call records its citations with the final, so a replayed run returns them too.
- `AgentResult.citations` lists the sources cited across every model turn of a run, including the turns of an agent it handed off to, in the order they first appeared, each once. `lm.completed` events and a hosted agent's run output record them as `citations: [{ url, title, cited_text }]` when there are any, and leave the payload unchanged otherwise.

### Fixed

- Claude and Gemini answers that use `BuiltInTool.WEB_SEARCH` keep their source URLs, through sdk-core's new `citations`. Before, the URLs never reached `LM` or `Agent`. For a non-streaming call, `raw` is now the provider's response body unchanged.
- Report the worker's CPU and memory use to the runtime, through sdk-core 0.3.15, so the runtime stops adding runs to a worker close to its memory limit.

### Upgrade

- The native binding builds on sdk-core 0.3.15.

## [0.12.1] - 2026-11-21

### Security

- A `ChatBot` on a hosted worker fetches its integration's bot token with the worker's workload identity when it replies, and keeps it only in memory. Chat runs no longer carry the token in their input, which is stored with the run's history. Outside a hosted worker the token configured on the `ChatBot` is used, as before. Upgrade before the platform stops sending the token: an older SDK replies with the token from the run's input and has none once it is gone.

### Fixed

- Self-hosted workers accept their service key in `AGNT5_API_KEY`, through sdk-core 0.3.14, as Go workers already do. Hosts such as Railway and Render set variables from their dashboards but don't mount files, and a worker given only `AGNT5_API_KEY` used to skip discovery and connect without a token. The key turns on discovery only when `AGNT5_API_KEY_FILE` is unset, the worker has no AGNT5 workload identity, and none of `AGNT5_COORDINATOR_ENDPOINT`, `AGNT5_ENGINE_URL`, `AGNT5_PROJECT_ID` or `AGNT5_DEPLOYMENT_ID` is set, so `agnt5 dev` and workers that AGNT5 runs connect as before. `AGNT5_API_KEY_FILE` wins when both are set.
- Stop dropping run spans when trace export falls behind, through sdk-core 0.3.14. Spans from the worker's own gRPC connections filled the batch span processor's queue, so run spans that ended behind them were dropped with the warning `BatchSpanProcessor dropped a Span due to queue full/internal errors`. Only the SDK's own spans are exported now, and component spans are unchanged. Set `AGNT5_OTEL_SPAN_FILTER` to an `EnvFilter` directive to choose the spans yourself.

### Added

- Add `scopes` to the options of `MCPServer.addFunction`, `addWorkflow` and `addAgent`. A hosted server leaves a tool out of `tools/list` for a caller whose token lacks any of its scopes, and refuses their calls with `403 insufficient_scope`; service keys still reach every tool. `scopes` is sent only for tools that set it, and needs a control plane that knows per-tool scopes: an older one refuses the server's registration.

## [0.12.0] - 2026-11-20

### Security

- Build native workers on sdk-core 0.3.13. Workers that AGNT5 runs now send a runtime workload token on every worker call, as self-hosted workers already do: when `AGNT5_WORKLOAD_BROKER_URL` and `AGNT5_WORKLOAD_TOKEN_FILE` are both set and `AGNT5_API_KEY_FILE` is not, the worker trades the pod's identity token at the broker for an `agnt5-runtime` token and refreshes it before it expires. Self-hosted workers and local development are unchanged.

### Fixed

- Structured output and tools marked `strict` work with OpenAI, through sdk-core 0.3.13. Strict mode, the default for JSON schema formats, used to fail with a 400 for most schemas; the schema is now rewritten into the form OpenAI's strict mode accepts. Other OpenAI-compatible providers get the schema as given.
- Self-hosted workers get durable steps and sleeps without `AGNT5_ACTIVATION_ARTIFACT_SHA256`, through sdk-core 0.3.13. The worker derives the identity from the deployment ID instead of falling back to legacy checkpoints, where a sleep restarts after a crash.
- Fail the run when an agent calls a tool that has to pause for a person where the run cannot pause. A `confirmation: true` tool, `AskUserTool` or `RequestApprovalTool` called by an agent inside `ctx.step(...)` or a delegated agent used to hand its configuration error to the model as an ordinary tool result, so the model carried on and the run completed with the approval or question silently skipped. The agent now throws `ToolCannotPauseError`, a `ConfigurationError` that names the tool and says to run the agent from the workflow body. A tool's own errors still go back to the model as before.
- **Behavior change:** the agent throws `ToolCannotPauseError` when it starts, before its first model call, whether or not the model would have called the tool. An agent that holds such a tool but runs inside `ctx.step(...)` or as a delegated agent now fails on every run. Run it from the workflow body, or build it without the tool for that place.
- Do not retry `ToolCannotPauseError`. A step or function with a retry policy, and a delegated agent, used to report it as retryable, so each attempt ran the model and the earlier tools again before failing the same way.
- `AskUserTool` and `RequestApprovalTool` refuse to pause inside a step on every context, as confirmation tools already did. A replayed step skips its pause, so a later pause would read this one's answer.
- `ctx.waitForUser` decodes typed text inside a multiselect answer: an entry `"__custom__:<text>"` in the JSON array becomes its text, so ticked options and typed text arrive together (`'["ai","__custom__:Rust"]'` returns `'["ai","Rust"]'`). Answers without such an entry are returned unchanged. Worker and workerless runs share one decoder.
- Reject a timeout or poll interval that isn't a non-negative number in `client.waitForResult()` and `waitForOutput()`. A JavaScript caller that passed an options object, such as `{ timeoutMs }`, got a `NaN` timeout, so the call polled a paused run forever. It now throws a `RangeError` straight away. `Infinity` is still accepted as a timeout, to wait for as long as the run takes.
- Accept a workflow's `Context` in `AskUserTool` and `RequestApprovalTool`. They required `ContextImpl`, which a workflow handler doesn't receive, so `new AskUserTool(ctx)` needed a cast. They now take any context with `waitForUser`. `ContextImpl.waitForSignal` and `PlatformContext.waitForSignal` also accept the `{ timeoutMs }` options argument that `Context` declares.
- Don't report a pause as a failure. When an agent's tool paused the run, for example `AskUserTool` waiting for an answer, the agent emitted `agent.failed` with `WaitingForUserInputError`, so a healthy paused run showed a failed agent in its timeline. Pauses and other suspensions now unwind without it; real errors still emit `agent.failed`.
- Keep each record's `metadata` in `client.getEvents()`. It was dropped, so a `workflow.paused` event carried its question and pause index but not its input type or options, and a caller couldn't show a `select`, `multiselect` or `approval` pause. `EventRecord` gains `metadata`, as `followEvents()` events already have.

## [0.11.2] - 2026-11-05

### Fixed

- Build native workers on sdk-core 0.3.12 so ordinary SSE-only log delivery cannot delay activation or checkpoint persistence. Explicit streaming requests retain their ordered event prefix, including suffixed invocation IDs, and durable writes still require their acknowledgments.

## [0.11.1] - 2026-11-04

### Fixed

- Preserve the shared workflow state queue and final state persistence inside declared steps while retaining scoped signals and attempts. Allow nested functions to expose their own retry attempt.
- Keep timed-out or cancelled handlers in flight until they settle before recording failure or retrying, and discard late success. Handler timeouts are cooperative.

## [0.11.0] - 2026-11-04 (unpublished)

### Added

- Add workflow-local `step(name, handler, options)` declarations and `ctx.step(declaration, { input, key })`. Declared steps use acknowledged activation admission and completion without extra function checkpoints, support runtime-owned retries and handler timeouts, and require durable activation support. Existing functions and callback steps remain compatible.

## [0.10.20] - 2026-11-03

### Fixed

- Build native workers on sdk-core 0.3.11, which batches compatible checkpoint writes within each run. Concurrent workflow functions wait for fewer persistence round trips while required pull-mode acknowledgments, event ordering, and flush, activation, and completion barriers remain enforced.
- Preserve checkpoint failure details and stop push lease renewal after an uncertain checkpoint failure so the run can recover.

## [0.10.19] - 2026-11-02

### Fixed

- Let in-flight steps finish before a workflow suspends. A workflow that started steps concurrently and then reached a durable `ctx.sleep` suspended straight away, which released the run lease those steps were running under. They failed with `CONTENDED` or ran again after the resume. The timer now runs inside the worker while other steps are in flight, and only the time left once they finish goes back to the runtime. `ctx.waitForUser` and `ctx.waitForSignal` wait for them the same way before they suspend, so a step that never finishes holds the suspension back.
- Don't record a permanent step failure when the worker itself aborted the step because its invocation ended. The resumed run runs that step again.
- Treat a timer that the runtime replays as finished, instead of failing the run. A timer that completed inside the worker before a restart replays this way.
- Close the connection when a caller stops `client.followEvents` early, for example with `break` after the event it wanted. The reader was unlocked but the response wasn't cancelled, so a server relaying runs kept one gateway connection open for each follow it stopped.

## [0.10.18] - 2026-10-30

### Added

- `client.signal(runId, name, payload)` delivers a signal to a run, for example one waiting in `ctx.waitForSignal`, and returns whether it resumed the run. `client.followEvents(runId)` follows an existing run's events: its history, then new events as they're written. It ends after the run's final event, and resumes with `Last-Event-ID` if the connection drops. Previously both meant writing the HTTP calls and stream parsing by hand.

### Changed

- Build on sdk-core 0.3.10, which lowers the default pull lease from 5 minutes to 60 seconds. A live worker renews at half the lease, so only a crashed worker's runs see the difference: another worker takes them after about a minute instead of five. Set `AGNT5_CLAIM_TIMEOUT_MS`, or `claimTimeoutMs` on the worker, to keep the old value.

### Fixed

- Journal `approval.requested` when `waitForUser` pauses, as Python and Go do, on managed and workerless workers. TypeScript pauses were missing from the run's approvals, and Studio showed every approval as Approve/Reject whatever its options said. `ctx.waitForUser({ timeoutMs })` on a standalone context now carries the timeout to the pause instead of throwing.
- Third-party capture no longer logs `OpenTelemetry provider unavailable` on a healthy Vercel AI SDK run: the OpenTelemetry fallback runs only when the AI SDK's telemetry registry didn't attach. With `AGNT5_DEBUG=1`, each integration that attaches now says so (`[agnt5 capture] Vercel AI SDK capture attached`).
- Write `ctx.emit` events when they're emitted. An application event such as `{ eventType: 'crm.progress', data }` was batched with lifecycle events, and on a durable workflow nothing flushed that batch until the run finished. So a page following the run saw no progress until the end, and every such event got the same arrival timestamp. Application events are now written immediately with their own timestamp. Batched lifecycle events, including `workflow.started`, are written before each durable step, so they stay in order with the steps the runtime records.
- Keep answers given before a durable sleep or a signal wait. When a run resumed from a timer or a signal, it kept only the answer delivered with its latest resume, so an approval given before `ctx.sleep` or `ctx.waitForSignal` was asked again and the run blocked until someone answered a second time. Every suspension now carries the answers to earlier pauses, on managed and workerless workers.
- Ask before running a tool marked `confirmation: true`. The flag was sent to the platform but ignored at run time, so the tool ran without approval. The run now pauses with an approval question before the tool runs, and a rejected call returns a message to the agent instead of running. A context that can't pause raises `ConfigurationError`, as does a call inside a delegated agent under durable activation, or inside any `ctx.step`, which can't pause for approval yet. The tool and arguments the person is asked to approve are recorded with the pause, and if the model proposes a different call after resuming, nothing runs. An approved call's result is checkpointed, so resuming a later pause doesn't run it again.
- Fail a pull run with `RESULT_REFUSED` when the runtime refuses its result, for example a pause record over the 1 MB journal record limit. Previously the worker resent the refused completion, gave up, and left the run `assigned`, so Studio kept showing an approval nobody could answer.

## [0.10.17] - 2026-10-27

### Changed

- Releases now stage the SDK and native packages through GitHub OIDC. A maintainer reviews and approves them with 2FA before they become publicly installable. Stored npm publishing tokens are no longer used by the workflow. See `RELEASING.md` for the one-time npm setup and native-first approval order.

### Fixed

- Includes the secure gateway default from 0.10.16, which was tagged but never published to npm.

## [0.10.16] - 2026-10-27

This version was tagged but not published to npm. Its changes are included in 0.10.17.

### Fixed

- Client requests and worker session-history reads and writes now default to `https://gw.agnt5.com` when `AGNT5_GATEWAY_URL` is unset or empty. They previously fell back to `http://localhost:34181`, which could send a separately started app to localhost even when its worker used the managed gateway. Explicit `gatewayUrl` options and environment overrides keep their precedence. For a local runtime, set its gateway URL explicitly.

## [0.10.15] - 2026-10-09

### Fixed

- An agent published as an MCP tool now receives the caller's message. A hosted MCP server forwards the tool's `{ input, session_id }` arguments unchanged, and the worker only read `prompt` or `message`, so the agent got the whole arguments object as a JSON string. It now uses a string `input` when neither is set, an empty one included.

## [0.10.14] - 2026-10-09

### Fixed

- A workflow no longer fails with `durable activation INVALID_ARGUMENT: unsupported canonical activation value type undefined` when it calls a function that has `.retry()`, or a durable tool, with an input field that is `undefined` (an optional field not set yet). Function, tool, model-call and child activations now drop `undefined` properties before hashing, as steps have since 0.10.13, and a retrying function or durable tool runs on that same normalized input. Inputs that worked before keep their digests.

## [0.10.13] - 2026-10-08

### Added

- The step body receives its input: `ctx.step('charge', ({ orderId }) => charge(orderId), { input: { orderId } })`. `StepOptions.input`, available since 0.10.12, was only checked on replay. `input` is required when the body declares a parameter, and its type is inferred from it; it can't be `undefined` there (pass `value ?? null`), because `undefined` and `null` hash the same. Steps without an input are unchanged and still send the digest of `null`.

### Fixed

- A step input with an `undefined` property (`{ note: undefined }`) no longer fails the step with `INVALID_ARGUMENT`. The step takes a copy of the input when it's called, with `undefined` properties dropped, then hashes that copy and runs the body on it, so changing the object or its bytes afterwards affects neither. Inputs that worked before keep their digests. An array with a hole, which hashed a malformed value, is now rejected like any `undefined` array item. A `Date`, `Map`, `Set`, function or other class instance is still rejected; pass dates as strings.

### Changed

- `UInt64` and `Float64` instances are frozen when constructed, so a value shared with a step's input snapshot can't change after it was hashed. Assigning `value` throws, and a subclass can no longer add its own fields.

## [0.10.12] - 2026-10-07

### Fixed

- Use core 0.3.9 so escaped worker handler errors return fenced failure responses instead of waiting for lease expiry.
- Reject unsupported trigger filters, input mappings, batching and delays during workflow registration instead of allowing the runtime to skip them.
- Preserve durable step and child-workflow boundaries, including function retries and checkpointed output references.
- Record worker failures with their exception details and keep detached handler errors associated with the run.
- Propagate cancellation through client and model requests, bound agent iterations and handoff depth, and clean up completed timeout timers.
- Surface classification judge failures instead of returning a zero score, and recover missing classification labels when the response contains a supported label.
- Generate the exported SDK version from package metadata and verify NodeNext imports.

### Security

- **Breaking:** serverless invokes now require a non-empty signing secret. A
  missing secret returns HTTP 503 (`WORKERLESS_SIGNING_SECRET_REQUIRED`) before
  executing user code. For local development, explicitly set `allowUnsigned: true`;
  this logs a startup warning and permits unsigned invokes only when no secret
  resolves. Configured secrets are still verified. The manifest remains public.

## [0.10.11] - 2026-10-06

### Added

- `MCPServer.addView(name, { html } | { path })` (AGNT5-1569): ship your own MCP App view with a hosted server and show it for a tool's results in clients that render MCP Apps (ChatGPT, Claude, Cursor, VS Code). A view is one self-contained HTML file (for example built with Vite and `vite-plugin-singlefile`); `path` takes a path or a file URL and is read when the view is added. `addView` returns an `MCPView` (`name`, `sha256`, `size`); pass it, or its name, as `view` to `addFunction`, `addWorkflow` or `addAgent`. Any mode can show a view, `sync` tools too, and it replaces the run card for that tool. The view gets the tool's `structuredContent` and text; a call that hands off gives it the run handle in `_meta["com.agnt5/run"]`, and it can poll `get_run` through the host. Clients without MCP Apps still read the text. Up to 2 MB per view (`MCP_MAX_VIEW_BYTES`; a larger file is refused before it is read). Views travel in the worker's registration, so the views of all the servers a worker publishes may take up to 3 MB of it (`MCP_MAX_VIEWS_BYTES`), measured JSON-escaped as they travel (`viewRegistrationBytes`); `addView` holds one server to that, and a worker past it refuses to start, naming each view's size. View names follow the server-name rule, and `run` and `none` are reserved. A missing file, an oversized bundle, or a `view` naming a view the server doesn't have throws where it is written. The bundle travels in the server's definition (`views[].html`) with its SHA-256; needs a control plane and runtime with custom views, and older control planes refuse servers that publish one.
- `ctx.progress(progress, { total?, message? })` in functions and workflows (AGNT5-1569). It writes a `progress.update` record to the run's journal: Studio and `get_run` show the latest report, the AGNT5 run card draws a bar when `total` is known, and an MCP client that sent a progress token on the tool call hears each report as `notifications/progress`. It never blocks and is cheap to call in a loop: each run writes at most one report a second, always the latest, appended at once rather than held until the run completes, and the latest report is written before the run finishes. Progress never goes backwards: within an execution a report below the last one is dropped, and one with the same figure goes out only when its message or total changed; across executions of a run (a retry, a resumed workflow) the MCP edge and `get_run` ignore a report below the run's last figure. A `progress` or `total` that isn't a number, or a `message` that isn't a string, throws `TypeError`; a value that isn't finite or a `total` that isn't positive throws `RangeError`. Locally, workerless and in entity methods a report is checked, then dropped. `Context` gains a required `progress` method, so a hand-written `Context` implementation needs one. Reports reach MCP clients on runtimes with the matching MCP edge.

## [0.10.10] - 2026-10-05

### Added

- `view` on the options of `MCPServer.addFunction`, `addWorkflow` and `addAgent` (AGNT5-1571). Hosted `auto` and `background` tools now show an AGNT5 run card in clients that render MCP Apps (ChatGPT, Claude, Cursor, VS Code), with live status, steps, progress, output, **Open in AGNT5** and **Cancel run**. `view: null` turns the card off for a tool and publishes `"view": "none"`; the default (`MCP_RUN_VIEW`) publishes nothing, so definitions are unchanged. Text-only clients still get the run handle as text. Needs a runtime with the run view; older control planes reject `"view": "none"`.

## [0.10.9] - 2026-10-05

### Removed

- **Breaking:** `MCPServer.runHTTP()` is gone (AGNT5-1569). It answered single JSON-RPC POSTs only (no `GET` stream, sessions or SSE), so it wasn't a compliant Streamable HTTP server. Publish tools with `addFunction`, `addWorkflow` or `addAgent` and AGNT5 serves them over Streamable HTTP at `/mcp/{project}/{env}/{server}`; use `runStdio()` to serve a server locally.

### Fixed

- `MCPServer.runStdio()` follows JSON-RPC 2.0 and MCP (AGNT5-1569). It no longer replies to notifications (any message without an `id`, such as `notifications/initialized`) or to responses from the client. An unknown method is `-32601`; an unknown tool or prompt, `params` or `arguments` that aren't an object, or a missing tool name is `-32602`; an unknown resource is `-32002`; a message without `"jsonrpc": "2.0"`, a method or a string/integer `id` is `-32600`; a line that isn't JSON is `-32700` instead of stopping the server. All of these were `-32603`, and a request without `jsonrpc` was served. A tool that throws now returns a result with `isError: true` and the error text, as hosted servers do, so the model can read it; it was a `-32603` protocol error. `ping` returns `{}`. `dispatch()` returns `undefined` for messages that get no reply, and `MCPServerError` takes a JSON-RPC `code`.

### Added

- `ctx.caller` (AGNT5-1569): who called the run through a hosted MCP server, as a frozen `Caller` with `server`, `tool`, `subject` (an AGNT5 user id for OAuth, `service_key:{id}` for an API key), `authMethod` (`oauth` or `api_key`) and `client` (the OAuth client id or the client's User-Agent). It is `undefined` when the run wasn't started by an MCP tool call. Functions and workflows get it on worker and workerless runs. It reads the `trigger_type=mcp` and `mcp.*` keys the runtime stamps on the run; no token reaches the run. `callerFromMetadata(metadata)` is exported for custom contexts.

- Publish an `MCPServer` with the deployment, as the Python SDK does (AGNT5-1569). Tools added with `addFunction`, `addWorkflow` or `addAgent(name, component, { title, description, mode, visibility, annotations })` are served at `/mcp/{project}/{env}/{server}`, each call running as a durable run. The worker registers each server that publishes a tool as an `mcp` component whose definition follows contract v1 (`definition()`); a server name the platform will refuse (it is a URL segment: lowercase letters, digits, `-`, `_`) is logged as an error at startup. Tool names, modes (`sync`, `auto`, `background`), visibility (`model`, `app`) and annotations are checked where they are written, and `get_run`/`cancel_run` are reserved. Tools carry full JSON Schema 2020-12 input and output schemas (defaults, `$defs`, `anyOf` and `additionalProperties` are kept; Zod 4 schemas are converted) and explicit hints (`readOnlyHint` defaults to `false`). A published agent is served without a `registerAgents` call.
- `new MCPServer('support', { title, instructions })`. The options-object form still works, and `name` and `version` now default to the id and `0.1.0`.
- `fn(name).description(text)` and a `description` workflow option, used as the description of an MCP tool that publishes them.
- `toJsonSchemaDocument(schema, io)` converts a Zod, TypeBox or JSON Schema to a JSON Schema 2020-12 document. Function, workflow and tool registration use it for Zod schemas, which were registered as Zod's internals.

## [0.10.8] - 2026-10-04

### Fixed

- The built-in `correctness` judge no longer marks right answers down for explaining them. Its rubric asked whether the output "matches the expected output" and gave partial credit otherwise, so with the default `gpt-4o-mini` judge an answer like "**Augustus** was the first Roman emperor…" scored 0.5 against "Augustus" and failed a 0.8 pass mark. The rubric now judges agreement with the reference answer, not similarity: a right answer that explains itself is a pass, partial is only for a missing required part, and a wrong or contradicting answer fails. The judge now quotes the output's answer before it labels it, so a long, right answer is no longer failed for its length. The built-in scorer asks for a `pass` / `partial` / `fail` label, scored 1.0 / 0.5 / 0.0, so its results carry that label and the quoted `answer` in their metadata. The `Correctness` preset and the built-in share one rubric (`CORRECTNESS_JUDGE_CRITERIA`); it and `CORRECTNESS_JUDGE_SYSTEM_PROMPT` are identical in the Python SDK.

## [0.10.7] - 2026-10-02

### Fixed

- Use core 0.3.7, which exports spans with the worker resource so TypeScript traces appear in trace listing, drops sampling parameters for gpt-6 and Claude models that reject them, raises the Claude `max_tokens` default, and adds the `none`/`low` reasoning efforts.
- TypeScript runs now record trace spans. The worker opened no span on the dispatch path, so a run's trace came back empty even though its logs carried the trace id. Each dispatch now opens a `<type>.<name>` run span parented to the dispatch `traceparent`, with `workflow.step.<name>`, `function.<name>` and `tool.<name>` child spans and LM spans parented to the current span. The run continues the dispatch `traceparent` (or the `trace_id`/`span_id` pair on the OSS path) and keeps its sampling decision. Failures are recorded on the spans; durable sleeps, waits for user input and workerless suspensions are marked `agnt5.suspended` instead. A nested function that returns a stream keeps its span open until the stream is consumed. Log records only take trace ids from spans with real OpenTelemetry ids, so log-only spans no longer displace the dispatch `traceparent`.
- The gpt-6 family is treated as OpenAI reasoning models, like gpt-5 and the o-series: the providers send no `temperature` or `top_p` and use `max_completion_tokens`, and an Agent drops its default temperature for them. gpt-6 rejects both with a 400, so every TypeScript call to `gpt-6-luna` failed. The predicate now lives in one place, `providers/openai-models.ts`.
- An Agent on Claude Opus 4.7 and later, Sonnet 5, Opus 5 or Fable no longer sends its default temperature, and the edge Anthropic provider drops `temperature`/`top_p` for them; these models reject both with a 400. The edge provider's default `max_tokens` is 16384 for them (4096 for older Claude) since thinking counts toward it. Rules live in `providers/model-caps.ts`, mirroring sdk-core.
- An unknown `reasoningEffort` value is rejected instead of silently becoming `medium` on the native path.

### Added

- `reasoningEffort: 'none' | 'low'`. gpt-6 accepts none/low/medium/high and rejects minimal; gpt-5 accepts minimal.

## [0.10.6] - 2026-10-01

### Fixed

- Use core 0.3.5, which parses JSON and JSON-schema output into the structured object for non-streaming OpenAI responses (AGNT5-1371, AGNT5-1416).
- `ctx.logger` calls with number, boolean, array, object or null attributes no longer fail the run. Every logger now JSON-encodes non-string attribute values before handing them to the native bridge, and a record the bridge rejects is dropped with a one-time warning instead of escaping into the handler (AGNT5-1416).
- `LM.generate` with a `json` or `json_schema` `responseFormat` now returns the parsed object in `structuredOutput` when the provider leaves it unset, by parsing the response text (a single surrounding markdown code fence is unwrapped). This also applies to streamed finals and to durable replay of results recorded before this fix. Text that is not JSON leaves `structuredOutput` undefined (AGNT5-1416).

## [0.10.5] - 2026-09-25

- Add SDK-core structured assertions to Node scorer APIs and automatic native worker routing.

## [0.10.4] - 2026-09-22

### Fixed

- A panic in the native core during a durable activation now fails the call with the panic's own message, `native begin_activation panicked: <message>`, instead of napi's generic "Panic in async function", and every native panic is logged with its source location through the SDK logger. The engine connection is dropped after such a panic, so the next activation reconnects instead of reusing a channel the panic may have left broken (AGNT5-1260).

## [0.10.3] - 2026-09-22

### Fixed

- Use core 0.3.3 to preserve the certificate-assigned worker ID through pull execution and lifecycle checkpoints, reconnect pull workers and retained engine clients after certificate rotation, and keep discovery authority scoped to each connection. Fixes opt-in mTLS execution and renewal recovery; bearer authentication remains the default.

## [0.10.2] - 2026-09-22

### Added

- Opt-in external-worker mTLS with persistent authentication selection, certificate-bound tokens and restart-safe certificate renewal after a lost response.
- Independent server certificate trust through system roots or `AGNT5_WORKER_SERVER_CA_FILE`.

### Upgrade

- Existing bearer workers retain their default behavior. Enable `AGNT5_WORKER_MTLS_ENABLED=true` only after commissioning the compatible control plane and dedicated runtime mTLS endpoint, with a private persistent `AGNT5_WORKER_SESSION_DIR`. A worker already pinned to mTLS cannot silently fall back to bearer authentication.

## [0.10.1] - 2026-09-18

### Fixed

- Qualify the default judge model with its provider (`openai/gpt-4o-mini`) so the managed judge presets `correctness`, `goal_success` and `agent_judge` run without an explicit `model`. Previously every item failed with "Model must include provider prefix" (AGNT5-1225).

## [0.10.0] - 2026-09-13

### Fixed

- Build the native binding against SDK core 0.3.1 so pull workers drain accepted jobs during graceful shutdown, while idle polls stop promptly (AGNT5-1129).

### Added

- Configure response waiting for run and stream requests with `waitTimeoutMs` (zero through 24 hours); `waitTimeoutMs: 0` returns after acceptance. Response waits do not change the workflow execution deadline.

### Changed

- `Client.run()` returns HTTP 202 pending receipts directly instead of polling until completion. `RunStatus` now includes `pending`.
- Run and stream response waits default to five minutes. Chunk-only `Client.stream()` raises `RunError` with the accepted run ID when the response wait expires or detaches; `Client.events()` exposes `stream.wait_expired` and `stream.detached` events.

### Upgrade

- Configurable response waits require a gateway that supports `X-AGNT5-Wait-Timeout-Ms`.
- This minor release changes response-wait behavior. Check `RunResponse.isPending` before consuming output, retain `runId`, and use `getStatus()` / `getResult()` to read the eventual outcome when a call returns pending.
- Set `waitTimeoutMs` per call to select the gateway wait, and `timeoutMs` to retain a shorter explicit HTTP deadline. Handle stream wait events or `RunError` without resubmitting accepted work.

## [0.9.2] - 2026-09-11

### Fixed

- Ignore empty platform directories generated by NAPI while verifying public npm availability. Keep registry metadata and tarball checks before main SDK publication.


## [0.9.1] - 2026-09-11

### Fixed

- Republish all native platforms under a fresh patch version after npm left Linux x64 0.9.0 staged and publicly unavailable.
- Require public registry metadata and downloadable native tarballs before publishing the main SDK; verify the main package after publishing.
- Check native platform version alignment in PR CI.


## [0.9.0] - 2026-09-11

### Fixed

- Reject invalid `batchEval` concurrency instead of hanging without starting evaluations (AGNT5-708). Document the existing managed evaluation path.

### Changed

- Workers now default to `pull` when `AGNT5_WORKER_MODE` is unset or empty.
  Explicit `push` remains supported; set it before upgrading if your worker
  relies on coordinator-push dispatch (AGNT5-1100).

### Fixed

- Preserve durable model/tool display ancestry across concurrent agent iterations
  and streaming. The native bridge uses released SDK core 0.3.0. Deploy compatible runtime readers before these writers
  (AGNT5-1118).

## [0.8.2] - 2026-09-08

### Fixed

- Persist pull-workflow state through the runtime-backed state adapter.
- Release the activation adapter lock before RPCs to avoid serializing calls.

### Added

- Measure business execution with the shared core clock without changing
  execution results when telemetry is unavailable.

### Changed

- Build against SDK core 0.2.7 for session refresh, slot scaling, and execution
  timing observations.

## [0.8.1] - 2026-09-03

### Changed

- Build the native binding against `agnt5-sdk-core` 0.2.6.

### Fixed

- Select an edge-safe native-loader stub under `workerd` and `edge-light`
  export conditions so Cloudflare bundles can use the fetch-based LM fallback.
- Exercise the packed SDK with a real Wrangler/workerd provider call in CI.

## [0.8.0] - 2026-09-03

### Added

- Export `FunctionRegistry` from the package root and expose structured model
  output returned by the native binding.

### Changed

- Preserve assistant tool-call turns, provider continuation metadata, and
  correlated tool results across the native binding and the OpenAI Chat,
  OpenAI Responses, Anthropic, Gemini, and Bedrock edge adapters.
- Build the native binding against `agnt5-sdk-core` 0.2.5.

### Fixed

- Avoid duplicate `workflow.step.*` records when a registered function runs
  inside a durable step activation.
- Complete the router iteration before its terminal handoff record and omit an
  unresolved empty assistant transfer turn from delegated conversation history.

## [0.8.0-beta.6] - 2026-09-02

### Fixed

- Preserve the runtime-authored assignment commit offset on lifecycle records
  so append-time lease fencing can bridge projection lag immediately after a
  pull claim.

## [0.8.0-beta.5] - 2026-09-02

### Changed

- Durable activations are now the journal's step boundary records. Under
  `durable_activation_v1` the runtime journals `workflow.step.*`, `lm.*`,
  `tool_call.*`, and `agent.*` from the activation RPCs, so the SDK no longer
  emits its own lifecycle checkpoints or events for durable steps, timers,
  model calls, tools, and delegated child agents. A REPLAY appends nothing.
- `BeginActivationRequest` carries `displayName` and a bounded (64 KiB)
  plaintext `inputData` for the record; failure requests carry the measured
  `latencyMs`; completion usage carries `cachedTokens`. The native binding is
  built against `agnt5-sdk-core` 0.2.4.
- Durable step bodies run with the activation id as the ambient correlation
  id, so nested `function.*` events, logs, and model stream deltas parent to
  the journal record. Delegated child agents use the CHILD activation id as
  their agent correlation id.
- `Tool.invoke` accepts `{ toolCallId, iteration }` record context and exposes
  `usesDurableActivation(ctx)`.
- Eval and scorer helpers read `lm.completed` / `lm.failed` (formerly
  `lm.call.*`); `stepMemoized` also accepts `data.decision === 'replay'`.
- `activation.` was dropped from the immediate-acknowledgement event prefixes
  (never SDK-emitted); the legacy `workflow.step.` path is unchanged.

## [0.8.0-beta.4] - 2026-08-26

### Fixed

- Update the native binding to `agnt5-sdk-core` 0.2.3 so token-auth
  customer-hosted workers configure verified TLS for discovered HTTPS runtime
  endpoints, including coordinator reconnects and engine connections.

## [0.8.0-beta.3] - 2026-08-26

### Added

- Add fetch-based edge-runtime LM providers for OpenAI, Anthropic, Gemini,
  Azure OpenAI, Bedrock, and OpenAI-compatible APIs.

### Changed

- Update the native binding to `agnt5-sdk-core` 0.2.2 so customer-hosted
  workers preserve discovered project authority across reconnects and honor a
  configured `SSL_CERT_FILE` CA bundle without weakening TLS verification.
- Resolve native prerelease packages from the checked-in `npm/` directories
  until publish time, removing the dependency on packages not yet in npm.

### Fixed

- Fall back from unavailable native bindings so Cloudflare Workers can
  construct and invoke module-scope agents, including streaming tool calls.
- Keep optional capture libraries out of the bundle-time dependency graph so
  packed SDK consumers do not need provider libraries they do not use.

## [0.8.0-beta.2] - 2026-08-24

### Fixed

- Preserve `better-sqlite3` alongside the NAPI platform packages in the
  published `optionalDependencies` metadata.
- Fail release packaging before npm publication if a required non-platform
  optional dependency is removed from the generated package manifest.

## [0.8.0-beta.1] - 2026-08-24

### Changed

- Build Linux native packages with NAPI-RS's glibc 2.17 cross-toolchain and
  verify both architectures load on glibc 2.31 before publishing.
- Update the native binding to `agnt5-sdk-core` 0.2.1 so workers prefer the
  Engine checkpoint endpoint when it is available.
- Document Vercel workerless routes as Node.js functions and require Webpack or
  externalized native packages for Next.js 16 builds.

### Fixed

- Restore Vercel Serverless compatibility after the 0.8.0 beta Linux binaries
  accidentally required glibc 2.39.
- Export the concrete `Sandbox` type for `Context.sandbox` so documented
  sandbox calls compile without casts.

## [0.8.0-beta.0] - 2026-08-12

### Added

- Capture installed OpenAI, OpenAI Agents SDK, Vercel AI SDK, and Google ADK
  calls made inside AGNT5 components without application-level instrumentation.
- Emit correlated `agent.*`, `lm.*`, and `tool_call.*` journal events with
  provider, model, token, `source`, and `capture_mode=observed` metadata.
- Export integration controls through the public `@agnt5/sdk/integrations`
  package path.

### Changed

- Auto-enable available capture integrations at worker and workerless startup
  while keeping missing or disabled third-party libraries as no-ops.
- Preserve provider behavior when capture fails and suppress duplicate raw
  OpenAI events inside OpenAI Agents SDK model spans.

## [0.7.0] - 2026-08-08

### Added

- Add the durable activation V1 contract for fenced step, tool, model, and
  delegated-agent execution.
- Add durable workflow sleeps, invocation idempotency keys, replay-safe model
  finals, and required-child recovery.

### Changed

- Build native and WASM bindings against `agnt5-sdk-core` 0.2.0 and enable
  durable activation V1 in default native builds.
- Batch nonterminal lifecycle records while preserving their durable order.

### Fixed

- Fail closed on direct step checkpoints, preserve activation authority and
  stream evidence, avoid eager native loading, and wait for durably detached
  runs to be accepted.

## [0.6.7] - 2026-08-04

### Fixed

- Use the canonical agent session entity key, including the agent name, when
  loading and saving conversation history through the runtime gateway.

## [0.6.6] - 2026-07-31

### Fixed

- Treat explicit workflow, function, tool, and agent lists as authoritative in
  serverless endpoints, including explicit empty lists, while preserving
  registry fallback when lists are omitted.
- Attach function metadata required to resolve explicitly selected handlers.
- Require the workerless signature version header for signed invocations.

## [0.6.5] - 2026-07-30

### Fixed

- Update native and WASM bindings to `agnt5-sdk-core` 0.1.6 so TypeScript
  receives Gemini tool-call parsing and expanded Amazon Bedrock provider
  support.

## [0.6.4] - 2026-07-29

### Fixed

- Stream callback-based `LM` responses, including tool calls, through agent
  message events so Studio renders assistant output immediately.
- Return structured agent terminal output with the final text and tool calls.
- Update native and WASM bindings to `agnt5-sdk-core` 0.1.5.

## [0.6.3] - 2026-07-26

### Added

- Add parallel function execution and deterministic event-emitter coverage.

### Fixed

- Preserve agent model stream ordering, pull completion fencing, and workerless
  lifecycle behavior across concurrent runs.

## [0.6.2] - 2026-07-24

### Fixed

- Current `lm.content_block.*` events use the transient streaming path instead of durable checkpoints.
- N-API and WASM bindings now use `agnt5-sdk-core` 0.1.2 for consistent streaming classification.

## [0.6.1] - 2026-07-20

### Added

- Standalone GitHub-hosted native builds for Linux x64, Linux ARM64, and macOS ARM64.
- npm publishing for the main SDK and its three native platform packages.
- Published `agnt5-sdk-core` crate dependency for the N-API and WASM bindings.

### Fixed

- Native package publishing now ignores unsupported empty platform directories.
- Release builds no longer require their not-yet-published optional platform packages.

[Unreleased]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.1...HEAD
[0.8.1]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.6...v0.8.0
[0.8.0-beta.6]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.5...v0.8.0-beta.6
[0.8.0-beta.5]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.4...v0.8.0-beta.5
[0.8.0-beta.4]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.3...v0.8.0-beta.4
[0.8.0-beta.3]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.2...v0.8.0-beta.3
[0.8.0-beta.2]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.1...v0.8.0-beta.2
[0.8.0-beta.1]: https://github.com/agnt5dev/sdk-typescript/compare/v0.8.0-beta.0...v0.8.0-beta.1
[0.8.0-beta.0]: https://github.com/agnt5dev/sdk-typescript/compare/v0.7.0...v0.8.0-beta.0
[0.7.0]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.7...v0.7.0
[0.6.7]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.6...v0.6.7
[0.6.6]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.5...v0.6.6
[0.6.5]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/agnt5dev/sdk-typescript/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/agnt5dev/sdk-typescript/releases/tag/v0.6.1
